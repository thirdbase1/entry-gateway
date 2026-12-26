import { test } from "node:test";
import assert from "node:assert/strict";
import { neonConfig } from "@neondatabase/serverless";

process.env.GATEWAY_METRICS_DATABASE_URL = "postgresql://fake:fake@metrics.invalid/db?sslmode=require";
process.env.GATEWAY_METRICS_QUERY_TIMEOUT_MS = "1000";
let writeAborted = false;
let createCalls = 0;
let writes = 0;
neonConfig.fetchFunction = (url, init) => {
  assert.equal(String(url), "https://api.invalid/sql");
  const { query } = JSON.parse(init.body);
  if (/INSERT INTO gw_kv/.test(query)) {
    writes++;
    return new Promise((_, reject) => {
      const timer = setTimeout(() => reject(new Error("simulated cache write stall")), 350);
      const abort = () => {clearTimeout(timer); writeAborted = true; reject(init.signal.reason);};
      if (init.signal.aborted) abort();
      else init.signal.addEventListener("abort", abort, {once: true});
    });
  }
  return Promise.resolve(Response.json({ rows: [], fields: [], rowCount: 0, command: "SELECT" }));
};
globalThis.fetch = async (url, init) => {
  assert.equal(String(url), "https://generativelanguage.googleapis.com/v1beta/cachedContents");
  assert.ok(init.signal instanceof AbortSignal);
  createCalls++;
  return Response.json({name: "cachedContents/synthetic", expireTime: new Date(Date.now() + 3600_000).toISOString()});
};
const { getOrCreateCachedContent } = await import("./gemini-cache.js");

test("slow cache persistence cannot block generation after a successful create", async () => {
  const started = performance.now();
  const result = await getOrCreateCachedContent({
    model: "gemini-3.5-flash",
    systemInstruction: {parts: [{text: "synthetic".repeat(1800)}]},
    apiKey: "synthetic-fake-key",
    signal: AbortSignal.timeout(1000),
    maxWaitMs: 100,
  });
  const elapsed = performance.now() - started;
  console.log("cache write budget ms", elapsed.toFixed(1));
  assert.equal(result, "cachedContents/synthetic");
  assert.equal(createCalls, 1);
  assert.equal(writes, 1);
  assert.equal(writeAborted, true);
  assert.ok(elapsed < 300);
});
