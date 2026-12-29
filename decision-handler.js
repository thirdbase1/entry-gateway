import { randomUUID } from "node:crypto";
import { DECISION_MODEL, DECISION_PROVIDER, DECISION_PROTOCOL, DECISION_UPSTREAM_URL,
  decisionReserveNano, parseDecisionUsdNano, parseDecisionRequest, normalizeDecisionUsage,
  normalizeDecisionAnswers, readLimitedDecisionResponse, decisionCatalogEntry } from "./decision-routes.js";
import { decisionKeyHash, decisionStoreConfigured, decisionStoreReady,
  claimDecisionOperation, settleDecisionOperation } from "./decision-store.js";

function decisionConfig(env = process.env) {
  if (env.GATEWAY_DECISIONS_ENABLED !== "1" || !decisionStoreConfigured()) return null;
  const allowed = new Set((env.UPSTREAM_HOST_ALLOWLIST || "").split(",").map(v=>v.trim().toLowerCase()).filter(Boolean));
  if (allowed.size && !allowed.has(new URL(DECISION_UPSTREAM_URL).hostname.toLowerCase())) return null;
  const name = env.GATEWAY_DECISION_UPSTREAM_KEY_ENV || "SUBQ_API_KEY";
  if (!/^SUBQ[A-Z0-9_]{1,78}$/.test(name)) return null;
  const apiKey = env[name];
  const capString = env.GATEWAY_DECISION_PER_KEY_CAP_USD;
  if (!/^[0-9]{1,7}(?:\.[0-9]{1,9})?$/.test(capString || "")) return null;
  const capNano = parseDecisionUsdNano(Number(capString));
  if (typeof apiKey !== "string" || !apiKey.trim() || !capNano || capNano < decisionReserveNano(false)) return null;
  // Allow only explicitly enrolled decision keys; ordinary language keys do not inherit access.
  const hashes = (env.GATEWAY_DECISION_ALLOWED_KEY_HASHES || "").split(",").map(v=>v.trim()).filter(Boolean);
  if (!hashes.length || hashes.some(v=>!/^([a-f0-9]{64})$/.test(v))) return null;
  return {apiKey, capNano, allowedKeyHashes:new Set(hashes)};
}
function gatewayKey(req) {
  const auth = req.headers.authorization;
  return typeof auth === "string" && auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
}
export async function decisionCatalogHandler(req, res) {
  const cfg = decisionConfig();
  const token = gatewayKey(req);
  const enabled = cfg && token && cfg.allowedKeyHashes.has(decisionKeyHash(token)) && await decisionStoreReady();
  res.json({object:"list",data:enabled ? [decisionCatalogEntry()] : []});
}
export function createDecisionHandler({
  config = decisionConfig,
  fetchImpl = (...args) => fetch(...args),
  claim = claimDecisionOperation,
  settle = settleDecisionOperation,
  keyHash = decisionKeyHash,
  requestId = () => `gwd_${randomUUID()}`,
  deadlineAt = () => Date.now()+10000,
  onAttempt = () => {},
  now = Date.now,
} = {}) {
  let active = 0;
  return async function decisionHandler(req,res) {
    const send = (status, body) => {
      if (!res.destroyed && !res.writableEnded && !res.headersSent) res.status(status).json(body);
    };
    const error = (status, code, extra={}) => send(status,{error:{message:code,type:code,...extra}});
    const cfg = config();
    if (!cfg) return error(503,"decision_service_unavailable");
    const parsed = parseDecisionRequest(req.body,req.headers["idempotency-key"]);
    if (!parsed) return error(400,"invalid_decision_request");
    if (parsed.error) return error(402,parsed.error,{required_max_cost_usd:parsed.reserveNano/1e9});
    if (parsed.reserveNano > cfg.capNano) return error(429,"decision_budget_exhausted");
    const token = gatewayKey(req);
    if (!token) return error(401,"unauthorized");
    const hash = keyHash(token);
    if (!cfg.allowedKeyHashes?.has(hash)) return error(403,"decision_key_not_enrolled");
    if (active >= 2) return error(429,"decision_concurrency_limit");
    const args = {keyHash:hash,
      operationId:parsed.operationId,requestId:requestId()};
    res.setHeader("x-gateway-request-id",args.requestId);
    const endAt = Math.min(now()+10000,deadlineAt(res));
    if (!Number.isFinite(endAt) || endAt <= now()) return error(503,"decision_deadline");
    const controller = new AbortController();
    const cancel = () => controller.abort();
    const timer = setTimeout(cancel,Math.max(1,endAt-now()));
    req.once("aborted",cancel);
    res.once("close",cancel);
    let dispatched = false, admitted = false, usage = null, status = 503;
    const start = now();
    active++;
    try {
      const disposition = await claim({...args,reserveNano:parsed.reserveNano,capNano:cfg.capNano,signal:controller.signal});
      if (disposition === "duplicate") return error(409,"decision_operation_already_claimed");
      if (disposition === "budget") return error(429,"decision_budget_exhausted");
      if (disposition !== "admitted") return error(503,"decision_claim_unconfirmed");
      admitted = true;
      if (controller.signal.aborted || res.destroyed || req.aborted) {
        await settle({...args,actualNano:0,state:"not_dispatched"});
        return;
      }
      dispatched = true;
      const upstream = await fetchImpl(DECISION_UPSTREAM_URL,{
        method:"POST",headers:{Authorization:"Bearer "+cfg.apiKey,"Content-Type":"application/json"},
        body:JSON.stringify(parsed.request),signal:controller.signal,redirect:"manual"
      });
      if (!upstream.ok) {
        if (upstream.body) void upstream.body.cancel().catch(()=>{});
        status = upstream.status === 429 ? 429 : 502;
        return error(status,"decision_provider_unconfirmed");
      }
      const raw = await readLimitedDecisionResponse(upstream,()=>controller.signal.aborted);
      usage = normalizeDecisionUsage(raw,parsed.hasImages);
      if (!usage) { status=502; return error(status,"decision_usage_unconfirmed"); }
      const answers = normalizeDecisionAnswers(raw,parsed);
      await settle({...args,actualNano:usage.costNano,state:answers ? "succeeded" : "failed_known"});
      if (!answers) { status=502;return error(status,"decision_answers_invalid"); }
      status=200;
      send(200,{model:DECISION_MODEL,answers,usage:usage.usage,gateway:{
        request_id:args.requestId,estimated_cost_usd:usage.costNano/1e9,cost_basis:"known_input_tokens"
      }});
    } catch {
      status=controller.signal.aborted ? 504 : 503;
      error(status,dispatched ? "decision_outcome_unconfirmed" :
        admitted ? "decision_settlement_unconfirmed" : "decision_claim_unconfirmed");
    } finally {
      clearTimeout(timer); req.removeListener("aborted",cancel); res.removeListener("close",cancel);
      active--;
      if (dispatched) {
        try { onAttempt({requestId:args.requestId,provider:DECISION_PROVIDER,model:DECISION_MODEL,protocol:DECISION_PROTOCOL,
          status,latency:Math.max(0,now()-start),usage:usage?.usage || null,
          estimatedCost:(usage?.costNano ?? parsed.reserveNano)/1e9,
          costBasis:usage ? "known_input_tokens" : "conservative_reservation"}); } catch {}
      }
    }
  };
}
