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
    claimProviderBound: ({scope,operationHash,attempt,quoteDigest,quote:q,expectedKeyId,nativeModel}) =>
      one(V2_SQL.claimProviderBound,
        [scope,operationHash,attempt,quoteDigest,q.authority,q.route,q.revision,q.tariff,q.requestDigest,q.mode,q.maxProviderNano,q.maxChargeNano,q.providerAccount,expectedKeyId,nativeModel]),
    grantProviderBound: ({scope,operationHash,attempt,quoteDigest}) =>
      one(V2_SQL.grantProviderBound,[scope,operationHash,attempt,quoteDigest]),
    bindProviderRequest: ({scope,operationHash,attempt,quoteDigest,authority,providerAccount,expectedKeyId,providerRequestId}) =>
      one(V2_SQL.bindProviderRequest,[scope,operationHash,attempt,quoteDigest,authority,providerAccount,expectedKeyId,providerRequestId]),
    async lookupProviderRequest({scope,operationHash,attempt,quoteDigest}) {
      const rows=await query(V2_SQL.lookupProviderRequest,[scope,operationHash,attempt,quoteDigest]);
      if (!Array.isArray(rows) || rows.length>1) throw Error("accounting_unconfirmed");
      return rows[0]??null;
    },
    settleProviderBound: ({scope,operationHash,attempt,quoteDigest,providerAccount,expectedKeyId,providerRequestId,nativeModel,receiptHash,providerNano,chargeNano,state,route,revision,tariff,requestDigest}) =>
      one(V2_SQL.settleProviderBound,[scope,operationHash,attempt,quoteDigest,"conifer",providerAccount,expectedKeyId,providerRequestId,nativeModel,receiptHash,providerNano,chargeNano,state,route,revision,tariff,requestDigest]),

  });
}
