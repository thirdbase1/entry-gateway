import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

const GW_KEY = "fake-review-gateway-key-01234567";
const listen = s => new Promise(resolve => s.listen(0, "127.0.0.1", () => resolve(s.address().port)));
const close = s => { s?.closeAllConnections?.(); s?.close?.(); };
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const frame = value => `data: ${typeof value === "string" ? value : JSON.stringify(value)}\n\n`;

test("preserve final provider-reported usage after empty stop; never send reseller key to Google", async () => {
  let googleRequests = 0;
  let resellerRequest;
  const nativeFetch = globalThis.fetch;
  const upstream = http.createServer(async (req, res) => {
    let raw = "";
    for await (const c of req) raw += c;
    if (req.url.includes("/models/")) {
      resellerRequest = JSON.parse(raw);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ candidates: [{ content: { parts: [{ text: "ok" }] }, finishReason: "STOP" }] }));
      return;
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(frame({ choices: [{ delta: { role: "assistant" }, finish_reason: null }] }));
    await wait(20);
    res.write(frame({ choices: [{ delta: {}, finish_reason: "stop" }] }));
    await wait(30);
    if (!res.destroyed) res.end(frame({ choices: [], usage: { prompt_tokens: 23, completion_tokens: 7, completion_tokens_details: { reasoning_tokens: 7 } } }) + frame("[DONE]"));
  });
  const portUp = await listen(upstream);
  Object.assign(process.env, { VERCEL: "1", GATEWAY_API_KEYS: GW_KEY, METRICS_BEARER_KEY: "fake-review-metrics-key-01234567", REVIEW_UP_KEY: "fake-reseller-secret", MODEL_DISCOVERY_JSON: "[]", REQUEST_LOG: "false", MODEL_ROUTES_JSON: JSON.stringify([
    { id: "empty-billed", protocol: "openai-chat", provider: "mock", upstreamBaseURL: `http://127.0.0.1:${portUp}`, upstreamApiKeyEnv: "REVIEW_UP_KEY", cost: { input: 2, output: 3 } },
    { id: "gemini-reseller", protocol: "gemini-generate", provider: "reseller", upstreamBaseURL: `http://127.0.0.1:${portUp}`, upstreamApiKeyEnv: "REVIEW_UP_KEY" },
  ]) });
  delete process.env.GATEWAY_METRICS_DATABASE_URL;
  // Intercept *before* import so the proof cannot send a credential or paid
  // cache request outside this test, even if the old implementation does.
  globalThis.fetch = (url, init) => {
    if (String(url).startsWith("https://generativelanguage.googleapis.com/")) {
      googleRequests++;
      return Promise.resolve(Response.json({ name: "cachedContents/synthetic" }));
    }
    return nativeFetch(url, init);
  };
  const { default: app } = await import("./server.js");
  const server = http.createServer(app);
  try {
    const port = await listen(server);
    const post = (path, body) => nativeFetch(`http://127.0.0.1:${port}${path}`, { method: "POST", headers: { authorization: `Bearer ${GW_KEY}`, "content-type": "application/json" }, body: JSON.stringify(body) });
    const empty = await post("/v1/chat/completions", { model: "empty-billed", stream: true, messages: [{ role: "user", content: "synthetic" }] });
    assert.equal(empty.status, 200);
    await assert.rejects(empty.text());
    const systemInstruction = { parts: [{ text: "x".repeat(18_000) }] };
    const gemini = await post("/v1beta/models/gemini-reseller:generateContent", { contents: [{ role: "user", parts: [{ text: "test" }] }], systemInstruction });
    assert.equal(gemini.status, 200);
    assert.equal(googleRequests, 0, "a reseller credential must never be sent to Google cachedContents");
    assert.deepEqual(resellerRequest.systemInstruction, systemInstruction);
    assert.equal(resellerRequest.cachedContent, undefined);
    const { getMetricsSnapshot } = await import("./metrics-store.js");
    const metrics = await getMetricsSnapshot(["mock"], ["empty-billed"]);
    const billed = metrics.byModel["empty-billed"];
    assert.equal(billed.requests, 1);
    assert.equal(billed.requests2xx, 0);
    assert.equal(billed.tokens.input, 23, "failed response still reported actual billed prompt tokens");
    assert.equal(billed.tokens.output, 7);
    assert.equal(billed.tokens.reasoning, 7);
    assert.ok(billed.estimatedSpend > 0);
  } finally { globalThis.fetch = nativeFetch; close(server); close(upstream); }
});
