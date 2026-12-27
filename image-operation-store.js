import { createHash } from "crypto";
import { neon } from "@neondatabase/serverless";

// This is NOT the fail-open metrics store. Paid dispatch has a separate,
// durable fail-closed boundary. An uncertain insert never authorizes work
// and a recorded claim is never retried or removed, even after timeouts,
// deployment changes, provider switches, credential rotation or disconnects.
export const imageStoreConfigured = () => Boolean(process.env.GATEWAY_IMAGE_DATABASE_URL || process.env.GATEWAY_METRICS_DATABASE_URL);
export const operationHash = operationId => createHash("sha256").update("entry-image-v1:" + operationId).digest("hex");
function queryFor(signal) {
  const connection = process.env.GATEWAY_IMAGE_DATABASE_URL || process.env.GATEWAY_METRICS_DATABASE_URL;
  if (!connection) throw new Error("image_store_unavailable");
  const timeout = AbortSignal.timeout(4000);
  return neon(connection, { fetchOptions: { signal: signal ? AbortSignal.any([signal, timeout]) : timeout } });
}

export async function claimImageOperation({ operationId, requestId, model, tariffMicros, signal, quote }) {
  const sql = queryFor(signal);
  // Matrix deployments require migration 0002; a missing column fails
  // closed. Legacy fixed-route clients retain the old SQL contract and never
  // invent a version for historical claims.
  const rows = quote?.version ? await sql`
    INSERT INTO gw_image_operations (
      operation_hash, request_id, model_id, tariff_microusd, image_size,
      image_quality, quote_version, provider_budget_microusd, provider_budget_basis
    )
    VALUES (${operationHash(operationId)}, ${requestId}, ${model}, ${tariffMicros},
      ${quote.size}, ${quote.quality}, ${quote.version}, ${quote.providerBudgetMicros}, ${quote.providerBudgetBasis})
    ON CONFLICT (operation_hash) DO NOTHING
    RETURNING request_id
  ` : await sql`
    INSERT INTO gw_image_operations (operation_hash, request_id, model_id, tariff_microusd)
    VALUES (${operationHash(operationId)}, ${requestId}, ${model}, ${tariffMicros})
    ON CONFLICT (operation_hash) DO NOTHING
    RETURNING request_id
  `;
  // Only an exact committed insert acknowledgment permits dispatch.
  if (rows.length === 0) return false;
  if (rows.length !== 1 || rows[0].request_id !== requestId) throw new Error("image_claim_unconfirmed");
  return true;
}

export async function settleImageOperation({ operationId, requestId, success, evidence }) {
  // Intentionally not canceled by a client disconnect: known outcome metadata
  // should survive if we can settle. No image bytes or provider receipt claims.
  const sql = queryFor();
  const rows = await sql`
    UPDATE gw_image_operations
    SET state = ${success ? "succeeded" : "uncertain"}, settled_at = now(),
        provider_request_id = ${evidence?.requestId ?? null},
        provider_cost_nanousd = ${evidence?.costNano ?? null}
    WHERE operation_hash = ${operationHash(operationId)} AND request_id = ${requestId}
      AND state = 'dispatched'
    RETURNING request_id
  `;
  if (rows.length !== 1 || rows[0].request_id !== requestId) throw new Error("image_settlement_unconfirmed");
}
