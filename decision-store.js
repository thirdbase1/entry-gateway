import { createHash } from "node:crypto";
import { neon } from "@neondatabase/serverless";
import { DECISION_MODEL } from "./decision-routes.js";

const dbUrl = () => process.env.GATEWAY_DECISION_DATABASE_URL;
export const decisionStoreConfigured = () => Boolean(dbUrl());
const hashed = (kind, value) => createHash("sha256").update("entry-decision-v1:"+kind+":"+value).digest("hex");
export const decisionKeyHash = suppliedGatewayKey => hashed("key", suppliedGatewayKey);
export const decisionOperationHash = operationId => hashed("operation", operationId);
function queryFor(signal) {
  const connection = dbUrl();
  if (!connection) throw new Error("decision_store_unavailable");
  const deadline = AbortSignal.timeout(4000);
  return neon(connection, { fetchOptions: { signal: signal ? AbortSignal.any([signal,deadline]) : deadline } });
}
export async function decisionStoreReady() {
  try {
    const sql = queryFor();
    const rows = await sql.query("SELECT to_regclass('public.gw_decision_budgets') IS NOT NULL AND to_regclass('public.gw_decision_operations') IS NOT NULL AND to_regprocedure('public.gw_claim_decision_v1(text,text,text,text,bigint,bigint)') IS NOT NULL AND to_regprocedure('public.gw_settle_decision_v1(text,text,text,text,bigint,text)') IS NOT NULL AS ready");
    return rows.length === 1 && rows[0].ready === true;
  } catch { return false; }
}
export async function claimDecisionOperation({keyHash,operationId,requestId,reserveNano,capNano,signal}) {
  const sql = queryFor(signal);
  const rows = await sql.query("SELECT public.gw_claim_decision_v1($1,$2,$3,$4,$5::bigint,$6::bigint) AS result",
    [keyHash,decisionOperationHash(operationId),requestId,DECISION_MODEL,String(reserveNano),String(capNano)]);
  if (rows.length !== 1) throw new Error("decision_claim_unconfirmed");
  const result = rows[0].result;
  if (result === requestId) return "admitted";
  if (result === "duplicate" || result === "budget") return result;
  throw new Error("decision_claim_unconfirmed");
}
export async function settleDecisionOperation({keyHash,operationId,requestId,actualNano,state}) {
  // No client abort signal: preserve known receipt even if delivery failed.
  const sql = queryFor();
  const rows = await sql.query("SELECT public.gw_settle_decision_v1($1,$2,$3,$4,$5::bigint,$6) AS result",
    [keyHash,decisionOperationHash(operationId),requestId,DECISION_MODEL,String(actualNano),state]);
  if (rows.length !== 1 || rows[0].result !== requestId) throw new Error("decision_settlement_unconfirmed");
}
