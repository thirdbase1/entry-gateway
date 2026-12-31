import { V2_SQL } from "./database-statements.js";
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
      one(V2_SQL.claim,
        [scope,operationHash,attempt,quoteDigest,q.authority,q.route,q.revision,q.tariff,q.requestDigest,q.mode,q.maxProviderNano,q.maxChargeNano,q.providerAccount]),
    grantDispatch: ({scope,operationHash,attempt,quoteDigest}) =>
      one(V2_SQL.grant,[scope,operationHash,attempt,quoteDigest]),
    async lookup({scope,operationHash,quoteDigest}) {
      const rows = await query(V2_SQL.lookup,[scope,operationHash,quoteDigest]);
      if (!Array.isArray(rows) || rows.length > 1) throw Error("accounting_unconfirmed");
      return rows[0] ?? null;
    },
    settle: ({scope,operationHash,attempt,quoteDigest,receiptHash,providerNano,chargeNano,state}) =>
      one(V2_SQL.settle,
        [scope,operationHash,attempt,quoteDigest,receiptHash,providerNano,chargeNano,state]),
  });
}
