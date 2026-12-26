import { test } from "node:test";
import assert from "node:assert/strict";
import { neonConfig } from "@neondatabase/serverless";

process.env.GATEWAY_METRICS_DATABASE_URL = "postgresql://fake:fake@metrics.invalid/db?sslmode=require";
process.env.GATEWAY_METRICS_QUERY_TIMEOUT_MS = "1000";
let sawAbort = false;
let dbAttempts = 0;
let providerAttempts = 0;
neonConfig.fetchFunction = (_url, init) => new Promise((_, reject) => {
  dbAttempts++;
  const timer = setTimeout(() => reject(new Error("simulated optional cache DB stall")), 350);
  const onAbort = () => { clearTimeout(timer); sawAbort = true; reject(init.signal.reason); };
  if (init.signal.aborted) onAbort();
  else init.signal.addEventListener("abort", onAbort, { once: true });
});
globalThis.fetch = async () => {
  providerAttempts++;
  throw new Error("No provider calls are authorized in this test");
};
const { getOrCreateCachedContent } = await import("./gemini-cache.js");

test("caller budget must abort a stalled cache database read before starting Google", async () => {
  const started = performance.now();
  const result = await getOrCreateCachedContent({
    model: "gemini-3.5-flash",
    systemInstruction: {parts: [{text: "synthetic".repeat(1800)}]},
    apiKey: "synthetic-fake-key",
    signal: AbortSignal.timeout(40),
  });
  const elapsed = performance.now() - started;
  console.log("cache DB cancellation ms", elapsed.toFixed(1));
  assert.equal(result, null);
  assert.equal(providerAttempts, 0);
  assert.equal(dbAttempts, 1);
  assert.equal(sawAbort, true, "actual caller signal reaches Neon transport");
  assert.ok(elapsed < 250, `optional cache read held request for ${elapsed.toFixed(1)}ms`);
});
