import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { neonConfig } from "@neondatabase/serverless";

const gatewayKey = "fake-cache-gateway-key-01234567";
const metricsKey = "fake-cache-metrics-key-01234567";
const nativeFetch = globalThis.fetch;
const deferred = [];
const contextKey = Symbol.for("@vercel/request-context");
const originalContext = globalThis[contextKey];
Object.assign(process.env, {
  VERCEL: "1",
  GATEWAY_REQUEST_TIMEOUT_MS: "999999",
  GATEWAY_API_KEYS: gatewayKey,
  METRICS_BEARER_KEY: metricsKey,
  GATEWAY_METRICS_DATABASE_URL: "postgresql://fake:fake@metrics.invalid/db?sslmode=require",
  GATEWAY_METRICS_QUERY_TIMEOUT_MS: "80",
  MODEL_DISCOVERY_JSON: "[]",
  CACHE_GEMINI_KEY: "fake-native-key",
  MODEL_ROUTES_JSON: JSON.stringify([{id: "gemini-3.5-flash", protocol: "gemini-generate", provider: "google", upstreamBaseURL: "https://generativelanguage.googleapis.com", upstreamApiKeyEnv: "CACHE_GEMINI_KEY", timeoutMs: 400}]),
});
let dbQueries = 0;
let stallAfterGeneration = false;
let stallCleanupWrites = false;
let cleanupAborts = 0;
neonConfig.fetchFunction = async (_url, init) => {
  dbQueries++;
  const {query} = JSON.parse(init.body);
  if (stallCleanupWrites && /INSERT INTO gw_metrics|DELETE FROM gw_active_leases/.test(query)) {
    await new Promise((_, reject) => {
      const timer = setTimeout(() => reject(new Error("simulated cleanup DB stall")), 350);
      const abort = () => {clearTimeout(timer); cleanupAborts++; reject(init.signal.reason);};
      if (init.signal.aborted) abort();
      else init.signal.addEventListener("abort", abort, {once: true});
    });
  }
  await new Promise(resolve => setTimeout(resolve, 5)); // fake DB round trip only
  init.signal?.throwIfAborted();
  return Response.json({ rows: [], fields: [], rowCount: 0, command: "SELECT" });
};
globalThis[contextKey] = {get: () => ({waitUntil: promise => deferred.push(promise)})};
let cacheAborts = 0;
let generationCalls = 0;
let generationBody;
let onCacheStart;
let onCacheAbort;
globalThis.fetch = (url, init) => {
  const path = String(url);
  if (path === "https://generativelanguage.googleapis.com/v1beta/cachedContents") {
    onCacheStart?.();
    return new Promise((_, reject) => {
      const timer = setTimeout(() => reject(new Error("simulated cache create stall")), 350);
      const abort = () => {clearTimeout(timer); cacheAborts++; onCacheAbort?.(); reject(init.signal.reason);};
      if (init.signal.aborted) abort();
      else init.signal.addEventListener("abort", abort, {once: true});
    });
  }
  if (path.startsWith("https://generativelanguage.googleapis.com/")) {
    generationCalls++;
    if (stallAfterGeneration) stallCleanupWrites = true;
    generationBody = JSON.parse(init.body);
    assert.equal(init.signal.aborted, false, "must never call generation with an already-aborted parent signal");
    return Promise.resolve(Response.json({candidates: [{content: {parts: [{text: "ok"}]}, finishReason: "STOP"}]}));
  }
  throw new Error("Unexpected outgoing request: " + path);
};
const {default: app} = await import("./server.js");
const server = http.createServer(app);
const listen = () => new Promise(resolve => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
const port = await listen();
const local = (path, options) => nativeFetch(`http://127.0.0.1:${port}${path}`, options);
const post = (text, signal) => local("/v1beta/models/gemini-3.5-flash:generateContent", {
  method: "POST", headers: {authorization: `Bearer ${gatewayKey}`, "content-type": "application/json"},
  body: JSON.stringify({systemInstruction: {parts: [{text: text.repeat(1800)}]}, contents: [{role: "user", parts: [{text: "test"}]}]}),
  signal,
});
async function drainDeferred() {
  // Tasks can register further flushes while settling.
  let processed = 0;
  while (processed < deferred.length) {
    const pending = deferred.slice(processed);
    processed += pending.length;
    await Promise.all(pending);
  }
}
test("optional cache timeout preserves generation budget and measured local cleanup", async () => {
  const started = performance.now();
  const response = await post("synthetic");
  assert.equal(response.status, 200);
  await response.json();
  const responseAt = performance.now();
  assert.equal(cacheAborts, 1);
  assert.equal(generationCalls, 1);
  assert.equal(generationBody.cachedContent, undefined);
  assert.equal(generationBody.systemInstruction.parts[0].text, "synthetic".repeat(1800));
  await drainDeferred();
  console.log("fake cache timeout response ms", (responseAt-started).toFixed(1), "fake local deferred cleanup ms", (performance.now()-responseAt).toFixed(1), "fake DB queries", dbQueries);
  assert.ok(deferred.length >= 3);
  const metrics = await local("/metrics", {headers: {authorization: `Bearer ${metricsKey}`}});
  assert.equal(metrics.status, 200);
  assert.equal((await metrics.json()).definitions.gatewayRequestTimeoutMs, 285000);
});
test("client disconnect during native cache create never attempts generation", async () => {
  const controller = new AbortController();
  const cacheStarted = new Promise(resolve => {onCacheStart = resolve;});
  const cacheAborted = new Promise(resolve => {onCacheAbort = resolve;});
  const result = post("different-cache", controller.signal);
  await cacheStarted;
  controller.abort();
  await assert.rejects(result);
  await cacheAborted;
  await new Promise(resolve => setTimeout(resolve, 20));
  await drainDeferred();
  assert.equal(generationCalls, 1);
});
test("simulated stalled cleanup query is bounded and fails open after sending response", async () => {
  stallAfterGeneration = true;
  const response = await post("cleanup-stall");
  assert.equal(response.status, 200);
  await response.json();
  const endedAt = performance.now();
  await drainDeferred();
  const cleanupMs = performance.now() - endedAt;
  console.log("stalled fake DB deferred cleanup ms", cleanupMs.toFixed(1), "abort count", cleanupAborts);
  assert.ok(cleanupAborts > 0);
  assert.ok(cleanupMs < 350, `cleanup exceeded local test bound: ${cleanupMs.toFixed(1)}ms`);
});
test.after(async () => {
  await drainDeferred();
  server.closeAllConnections?.();
  server.close();
  globalThis.fetch = nativeFetch;
  if (originalContext === undefined) delete globalThis[contextKey];
  else globalThis[contextKey] = originalContext;
});
