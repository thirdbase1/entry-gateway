import test from "node:test";
import assert from "node:assert/strict";
import {V2_SQL} from "./database-statements.js";
import {isolatedRoleStatement} from "./isolated-role-statements.js";
test("isolated deployment accepts only the exact reviewed Conifer reconciliation and publication vocabulary",()=>{
 for(const key of ["runtimeCohort","logicalClaim","claimReconcilableProviderBound","grantReconcilableProviderBound","bindReconcilableProviderRequest","lookup","lookupReconcilableProviderRequest","settle","settleReconcilableProviderBound","lookupConiferReconciliation","lookupConiferObserverAttempt","recordConiferNoSpendable","publish","restore"])assert.match(isolatedRoleStatement(V2_SQL[key]),/^SELECT (\* FROM )?gw_v2_api\./);
 for(const key of ["claim","grant","claimProviderBound","grantProviderBound","bindProviderRequest","lookupProviderRequest","settleProviderBound"])assert.throws(()=>isolatedRoleStatement(V2_SQL[key]),/unavailable/);
 for(const input of ["SELECT now()",undefined,V2_SQL.restore+"; SELECT 1"])assert.throws(()=>isolatedRoleStatement(input),/unavailable/);
});
