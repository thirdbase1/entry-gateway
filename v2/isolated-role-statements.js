// Fixed mapping for the isolated, Conifer-only canary role; no SQL supplied
// by HTTP, no fallback to underlying public functions, no implicit activation.
// A separate operator-authorized runtime executor must select this mode.
import {V2_SQL} from "./database-statements.js";
const statements=new Map([
 [V2_SQL.runtimeCohort,V2_SQL.runtimeCohort],
 [V2_SQL.logicalClaim,"SELECT gw_v2_api.logical_claim($1,$2,$3) AS result"],
 [V2_SQL.claimReconcilableProviderBound,"SELECT gw_v2_api.claim_conifer($1,$2,$3::uuid,$4,$5,$6,$7,$8,$9,$10,$11::bigint,$12::bigint,$13,$14,$15,$16,$17) AS result"],
 [V2_SQL.grantReconcilableProviderBound,"SELECT gw_v2_api.grant_conifer($1,$2,$3::uuid,$4,$5,$6) AS result"],
 [V2_SQL.bindReconcilableProviderRequest,"SELECT gw_v2_api.bind_conifer($1,$2,$3::uuid,$4,$5,$6,$7,$8,$9,$10) AS result"],
 [V2_SQL.lookup,"SELECT * FROM gw_v2_api.lookup($1,$2,$3)"],
 [V2_SQL.lookupReconcilableProviderRequest,"SELECT * FROM gw_v2_api.lookup_conifer($1,$2,$3::uuid,$4,$5,$6)"],
 [V2_SQL.settle,"SELECT gw_v2_api.settle_refusal($1,$2,$3::uuid,$4,$5,$6::bigint,$7::bigint,$8) AS result"],
 [V2_SQL.settleReconcilableProviderBound,"SELECT gw_v2_api.settle_reconcilable($1,$2,$3::uuid,$4,$5,$6,$7,$8,$9,$10,$11::bigint,$12::bigint,$13,$14,$15,$16,$17,$18,$19) AS result"],
 [V2_SQL.lookupConiferReconciliation,"SELECT * FROM gw_v2_api.lookup_reconciliation($1,$2,$3::uuid,$4)"],
 [V2_SQL.lookupConiferObserverAttempt,V2_SQL.lookupConiferObserverAttempt],
 [V2_SQL.recordConiferNoSpendable,V2_SQL.recordConiferNoSpendable],
 [V2_SQL.publish,"SELECT gw_v2_api.publish($1,$2,$3,$4::bigint,$5::bigint,$6::bigint,$7::bigint,$8,$9::jsonb) AS result"],
 [V2_SQL.restore,"SELECT * FROM gw_v2_api.restore($1)"],
]);
export function isolatedRoleStatement(statement){
 if(typeof statement!=="string"||!statements.has(statement))throw Error("v2_isolated_role_statement_unavailable");
 return statements.get(statement);
}
