// Internal-only store. The operator supplies a dedicated SQL executor with
// bounded timeouts. Settlement calls intentionally don't inherit client abort.
export function createAccountingStore(query) {
  async function one(sql, args) {
    const rows = await query(sql,args);
    if (!Array.isArray(rows) || rows.length !== 1 || typeof rows[0].result !== "string")
      throw Error("accounting_unconfirmed");
    return rows[0].result;
  }
  return Object.freeze({
    claim: ({scope,operationHash,attempt,quoteDigest,quote:q}) =>
      one("SELECT public.gw_v2_claim($1,$2,$3::uuid,$4,$5,$6,$7,$8,$9,$10,$11::bigint,$12::bigint,$13) AS result",
        [scope,operationHash,attempt,quoteDigest,q.authority,q.route,q.revision,q.tariff,q.requestDigest,q.mode,q.maxProviderNano,q.maxChargeNano,q.providerAccount]),
    grantDispatch: ({scope,operationHash,attempt,quoteDigest}) =>
      one("SELECT public.gw_v2_grant_dispatch($1,$2,$3::uuid,$4) AS result",[scope,operationHash,attempt,quoteDigest]),
    async lookup({scope,operationHash,quoteDigest}) {
      const rows = await query("SELECT attempt::text, quote_digest AS \"quoteDigest\",state,dispatch_granted AS \"dispatchGranted\" FROM public.gw_v2_operations WHERE scope=$1 AND operation_hash=$2 AND quote_digest=$3",[scope,operationHash,quoteDigest]);
      if (!Array.isArray(rows) || rows.length > 1) throw Error("accounting_unconfirmed");
      return rows[0] ?? null;
    },
    settle: ({scope,operationHash,attempt,quoteDigest,receiptHash,providerNano,chargeNano,state}) =>
      one("SELECT public.gw_v2_settle($1,$2,$3::uuid,$4,$5,$6::bigint,$7::bigint,$8) AS result",
        [scope,operationHash,attempt,quoteDigest,receiptHash,providerNano,chargeNano,state]),
  });
}
