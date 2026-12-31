// Offline conformance boundary only. No HTTP listener, live provider, or
// production registration. The fixtures supply synthetic provider contracts.
import { createHash } from "node:crypto";
import { createBoundedAccounting } from "./accounting.js";
const digest = v => createHash("sha256").update(JSON.stringify(v)).digest("hex");
const token = v => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
const freeze = v => {
  if (v && typeof v === "object") {
    Object.values(v).forEach(freeze);
    Object.freeze(v);
  }
  return v;
};
const snapshot = v => freeze(JSON.parse(JSON.stringify(v)));

// Deliberately process-local logical-operation fence for the fixture only.
// An actual distributed release must supply a durable compare-and-set fence.
export function createFixtureOperationFence() {
  const records = new Map();
  return Object.freeze({
    claim(scope, operationId, planDigest) {
      const key = JSON.stringify([scope,operationId]);
      if (records.has(key)) return records.get(key) === planDigest ? "duplicate" : "conflict";
      records.set(key, planDigest);
      return "claimed";
    },
  });
}

// Route order and bindings are supplied by trusted synthetic fixtures, not
// request parameters. No secret, provider URL, or real client is accepted.
function createOrchestrator({ contracts, accountingStore, fence, now = Date.now, publicationId = null, nativeIntent = null }) {
  const adapters = new Map();
  for (const contract of contracts) {
    if (!token(contract.route) || !token(contract.providerAccount) || adapters.has(contract.route) || typeof contract.cleanupComplete !== "function" ||
      typeof contract.dispatch !== "function" || typeof contract.verify !== "function" || typeof contract.model !== "string" || typeof contract.protocol !== "string") throw Error("invalid_fixture_contract");
    adapters.set(contract.route,Object.freeze({...contract}));
  }
  async function run({scope,operationId,request,model,protocol,explicitRoutes,fallbackAllowed=false,mode,deadline,signal,sink}) {
    if (!token(scope) || typeof operationId !== "string" || !/^[a-zA-Z0-9_-]{16,128}$/.test(operationId) ||
      !Array.isArray(explicitRoutes) || !explicitRoutes.length || explicitRoutes.length > 8 ||
      new Set(explicitRoutes).size !== explicitRoutes.length || !["free","paid"].includes(mode) ||
      !Number.isSafeInteger(deadline) || typeof fallbackAllowed !== "boolean" || typeof sink?.commit !== "function") return {status:"invalid_plan"};
    const routes = explicitRoutes.map(id=>adapters.get(id));
    if (routes.some(r=>!r || r.model!==model || r.protocol!==protocol)) return {status:"incompatible_route"};
    const boundRequest = snapshot(request);
    const requestDigest = publicationId ? digest([boundRequest,nativeIntent]) : digest(boundRequest);
    const planDigest = digest({publicationId,nativeIntent,model,protocol,mode,requestDigest,fallbackAllowed,routes:routes.map(({authority,route,revision,tariff,providerAccount})=>({authority,route,revision,tariff,providerAccount}))});
    if (signal?.aborted || now() >= deadline) return {status:"unavailable"};
    let claim;
    try { claim = await fence.claim(scope,operationId,planDigest); } catch { return {status:"unknown_claim"}; }
    if (claim !== "claimed") return {status:claim === "duplicate" || claim === "conflict" ? claim : "unknown_claim"};
    let committed=false;
    const attempts=[];
    const status = () => signal?.aborted ? "client_aborted" : now() >= deadline ? "deadline" : null;
    for (const [index,route] of routes.entries()) {
      const unavailable=status();
      if (unavailable) return {status:unavailable,committed,attempts};
      if (index > 0 && !fallbackAllowed) return {status:"fallback_disabled",committed,attempts};
      let active=true, dispatchInvoked=false;
      // Mark committed BEFORE invoking the sink, even if its write throws.
      // An uncertain transport acknowledgement can never authorize fallback.
      const commit = bytes => {
        if (!active || status()) throw Error("inactive_attempt");
        committed=true;
        return sink.commit(bytes);
      };
      const engine=createBoundedAccounting({store:accountingStore,contracts:[{
        ...route,
        async dispatch(body, context) {
          try {
            if (!active || status()) throw Error("inactive_attempt");
            dispatchInvoked=true;
            return await route.dispatch(body,{...context,commit});
          } finally {
            // Provider dispatch can retain a callback. Close the output
            // window before accounting awaits lookup, verification or settle.
            active=false;
          }
        },
        async verify(raw, context) {
          const receipt=await route.verify(raw,context);
          // execute() calls dispatch only after a durable grant. SQL 0007+
          // explicitly refuses before-dispatch zero settlement after grant.
          return receipt?.state === "refused_before_dispatch" ? null : receipt;
        },
      }]});
      let result;
      try {
        const quote=engine.issue({authority:route.authority,route:route.route,revision:route.revision,tariff:route.tariff,requestDigest,mode,request:boundRequest});
        result=await engine.execute({scope,operationId:digest([operationId,index,route.route]),quote,request:boundRequest,signal});
      } catch {
        active=false;
        return {status:"unconfirmed_operation",committed,attempts};
      }
      active=false;
      attempts.push(Object.freeze({route:route.route,status:result.status,outcome:result.outcome??null}));
      let clean;
      try { clean=await route.cleanupComplete() === true; } catch { clean=false; }
      if (!clean) return {status:"cleanup_unconfirmed",committed,attempts};
      const terminalUnavailable=status();
      if (terminalUnavailable) return {status:terminalUnavailable,committed,attempts};
      if (result.status === "settled" && result.outcome === "succeeded") {
        // A nonstream fixture can expose its verified value here. Once a
        // stream is committed no second body is written.
        return {status:"succeeded",committed,attempts,value:committed?undefined:result.value};
      }
      if (committed) return {status:"interrupted_after_commit",committed,attempts};
      // These exact gw_v2_claim results are emitted before an operation row
      // or hold is inserted (after duplicate/conflict checks). They cannot
      // arise from a provider attempt in createBoundedAccounting.execute.
      // Caller budget denial, uncertain grants and all post-grant failures
      // are deliberately NOT retry authority.
      if (dispatchInvoked || !["provider_availability","provider_budget"].includes(result.status))
        return {status:"non_retryable_attempt",committed,attempts};
    }
    return {status:"all_routes_unavailable",committed,attempts};
  }
  return Object.freeze({run});
}

// Runtime callers must supply a durable logical fence and exact publication ID.
// The fixture factory retains an explicitly synthetic in-memory default.
export function createBoundedRouteOrchestrator(input) {
  if(!token(input?.publicationId)||typeof input?.fence?.claim!=="function"||typeof input?.nativeIntent?.model!=="string"||typeof input?.nativeIntent?.protocol!=="string"||!(input.nativeIntent.action===null||["generateContent","streamGenerateContent"].includes(input.nativeIntent.action)))throw Error("unconfirmed_runtime_publication");
  return createOrchestrator({...input,nativeIntent:Object.freeze({model:input.nativeIntent.model,protocol:input.nativeIntent.protocol,action:input.nativeIntent.action})});
}
export function createOrchestrationHarness({fence=createFixtureOperationFence(),...input}) {
  return createOrchestrator({...input,fence});
}
