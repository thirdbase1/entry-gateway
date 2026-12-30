import { createHash, randomUUID } from "node:crypto";

const digest = (domain, value) => createHash("sha256").update(domain).update(JSON.stringify(value)).digest("hex");
const hex = v => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
const label = v => typeof v === "string" && /^[a-zA-Z0-9._:-]{1,128}$/.test(v);
const operation = v => typeof v === "string" && /^[a-zA-Z0-9_-]{16,128}$/.test(v);
const MAX = 9223372036854775807n;
function nano(v) {
  if (typeof v !== "string" || !/^(0|[1-9][0-9]{0,18})$/.test(v) || BigInt(v) > MAX) throw Error("invalid_amount");
  return BigInt(v);
}
function snapshot(value) {
  const encoded = JSON.stringify(value);
  if (typeof encoded !== "string") throw Error("invalid_request");
  const freeze = v => {
    if (v && typeof v === "object") {
      for (const child of Object.values(v)) freeze(child);
      Object.freeze(v);
    }
    return v;
  };
  return freeze(JSON.parse(encoded));
}
function token(v) {
  if (!hex(v)) throw Error("invalid_digest");
  return v;
}

/**
 * Staged internal contract. The trusted adapter must establish an enforceable
 * provider maximum, an immutable billing quote and a verifier for terminal
 * receipts. A model catalog estimate or caller-supplied boolean is NOT proof.
 * No existing language adapter is enrolled by this module.
 */
export function createBoundedAccounting({ contracts, store }) {
  const registry = new Map();
  for (const c of contracts) {
    if (!label(c.authority) || !hex(c.providerAccount) || !hex(c.route) || !hex(c.revision) || !hex(c.tariff) ||
        typeof c.quote !== "function" || typeof c.verify !== "function" || typeof c.dispatch !== "function")
      throw Error("invalid_contract");
    const key = [c.authority,c.route,c.revision,c.tariff].join(":");
    if (registry.has(key)) throw Error("duplicate_contract");
    // Copy only the declared contract identity and callable boundary.
    registry.set(key, Object.freeze({authority:c.authority, providerAccount:c.providerAccount, route:c.route, revision:c.revision, tariff:c.tariff,
      quote:c.quote, verify:c.verify, dispatch:c.dispatch}));
  }
  const issued = new WeakSet();
  function resolve(q) {
    if (!issued.has(q)) throw Error("unissued_quote");
    const c = registry.get([q.authority,q.route,q.revision,q.tariff].join(":"));
    if (!c) throw Error("unsupported_contract");
    return c;
  }
  function issue({ authority, route, revision, tariff, requestDigest, mode, request }) {
    const c = registry.get([authority,route,revision,tariff].join(":"));
    if (!c) throw Error("unbounded_route");
    token(requestDigest);
    if (mode !== "free" && mode !== "paid") throw Error("invalid_mode");
    const raw = c.quote(snapshot(request));
    if (!raw || raw.requestDigest !== requestDigest) throw Error("unbound_quote");
    const provider = nano(raw.maxProviderNano), customer = nano(raw.maxChargeNano);
    if (mode === "free" && (provider !== 0n || customer !== 0n)) throw Error("not_free");
    if (mode === "paid" && provider === 0n && customer === 0n) throw Error("use_free_quote");
    const binding = { authority,providerAccount:c.providerAccount,route,revision,tariff,requestDigest,mode,
      maxProviderNano:provider.toString(),maxChargeNano:customer.toString() };
    const q = Object.freeze({...binding, quoteDigest:digest("entry-v2-quote:",binding)});
    issued.add(q);
    return q;
  }
  // A restarted worker must re-issue the identical quote from its trusted
  // contract and immutable request binding, never reconstruct from a mutable
  // public catalog. Unknown operations cannot be retried or zero-settled.
  function identity(scope, operationId, q) {
    token(scope);
    if (!operation(operationId)) throw Error("invalid_operation");
    return {scope, operationHash:digest("entry-v2-operation:",[scope,operationId]), quoteDigest:q.quoteDigest};
  }
  async function verifiedSettlement({scope,operationId,quote,rawReceipt}) {
    const c = resolve(quote);
    const id = identity(scope,operationId,quote);
    const row = await store.lookup(id);
    if (!row || row.quoteDigest !== quote.quoteDigest) return {status:"unresolved"};
    // Verification is trusted server-side. No caller can send a purported
    // receipt directly into the ledger. Verifier must bind the exact attempt.
    const r = await c.verify(rawReceipt, { ...id, attempt:row.attempt, quote });
    if (!r || r.authority !== quote.authority || r.attempt !== row.attempt ||
        r.quoteDigest !== quote.quoteDigest || r.operationHash !== id.operationHash ||
        !label(r.receiptId) || !["succeeded","failed_known","refused_before_dispatch"].includes(r.state))
      return {status:"unresolved"};
    let provider, customer;
    try { provider = nano(r.providerNano); customer = nano(r.chargeNano); }
    catch { return {status:"unresolved"}; }
    if (provider > nano(quote.maxProviderNano) || customer > nano(quote.maxChargeNano) ||
      (r.state === "refused_before_dispatch" && (provider !== 0n || customer !== 0n))) return {status:"unresolved"};
    const outcome = r.state;
    const status = await store.settle({...id, attempt:row.attempt, receiptHash:digest("entry-v2-receipt:",[r.authority,r.receiptId]),
      providerNano:provider.toString(),chargeNano:customer.toString(),state:outcome});
    return status === "settled" ? {status,outcome} : {status};
  }
  async function settle(input) {
    return (await verifiedSettlement(input)).status;
  }
  async function execute({scope,operationId,quote,request,signal}) {
    const c = resolve(quote);
    const id = identity(scope,operationId,quote);
    // Recheck that what is about to be passed to the adapter is still bound
    // to the same enforced quote (adapter computes canonical request digest).
    const boundRequest = snapshot(request);
    const check = c.quote(boundRequest);
    if (!check || check.requestDigest !== quote.requestDigest ||
        nano(check.maxProviderNano).toString() !== quote.maxProviderNano ||
        nano(check.maxChargeNano).toString() !== quote.maxChargeNano) throw Error("changed_request");
    const attempt = randomUUID();
    let admitted;
    try { admitted = await store.claim({...id, attempt,quote}); }
    catch { return {status:"unknown_claim"}; }
    if (admitted !== attempt) return {status:admitted};
    // Exactly one positively confirmed admission. No retries on provider
    // errors or disconnect. A canceled attempt retains the hold unless there
    // is independent terminal evidence.
    if (signal?.aborted) return {status:"unknown_outcome"};
    // Claim is only a financial reservation. Reconciliation can refuse
    // and release it before this second, independently durable transition.
    // Never infer dispatch permission from an existing grant or retry it.
    let granted;
    try { granted = await store.grantDispatch({...id,attempt}); }
    catch { return {status:"unknown_dispatch_grant"}; }
    if (granted !== attempt) return {status:"dispatch_denied"};
    if (signal?.aborted) return {status:"unknown_outcome"};
    let result;
    try { result = await c.dispatch(boundRequest,{attempt,operationHash:id.operationHash, quote,signal}); }
    catch { return {status:"unknown_outcome"}; }
    try {
      const settled = await verifiedSettlement({scope,operationId,quote,rawReceipt:result?.receipt});
      if (settled.status === "settled") return settled.outcome === "succeeded"
        ? {...settled,value:result.value} : settled;
    } catch { /* uncertain settlement: lookup only, not another dispatch */ }
    return {status:"unknown_outcome"};
  }
  return Object.freeze({issue,execute,settle});
}
