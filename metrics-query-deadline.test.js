import { test } from "node:test";
import assert from "node:assert/strict";
import { neonConfig } from "@neondatabase/serverless";

// The real SDK uses this injectable fetch function, so the test performs no
// network or SQL. A slow endpoint resolves/rejects only after 350ms unless
// the gateway provides a per-query abort signal.
process.env.GATEWAY_METRICS_DATABASE_URL = "postgresql://fake:fake@metrics.invalid/db?sslmode=require";
process.env.GATEWAY_METRICS_QUERY_TIMEOUT_MS = "40";
let sawAbort = false;
neonConfig.fetchFunction = (_url, init) => new Promise((_, reject) => {
  const timer = setTimeout(() => reject(new Error("simulated database stall")), 350);
  init?.signal?.addEventListener("abort", () => { clearTimeout(timer); sawAbort = true; reject(init.signal.reason); }, { once: true });
});
const { isCircuitOpen, usingDb } = await import("./metrics-store.js");

test("slow metrics DB aborts and fails open before blocking first model token", async () => {
  assert.equal(usingDb(), true);
  const start = Date.now();
  assert.equal(await isCircuitOpen("provider", "model"), false);
  assert.equal(sawAbort, true, "a real fresh abort signal must reach the HTTP transport");
  assert.ok(Date.now() - start < 250);
});
