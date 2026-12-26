// Credential-free local gateway lifecycle soak. Intentionally separate from
// npm test: default duration 60s, configurable for repeatability.
import assert from "node:assert/strict";
import http from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
const DURATION_MS = Number(process.env.SABI_SOAK_DURATION_MS ?? 60_000);
assert.ok(Number.isFinite(DURATION_MS) && DURATION_MS >= 5_000 && DURATION_MS <= 300_000);
const KEY = "local-gateway-soak-key-0123456789";
const frame = data => `data: ${JSON.stringify(data)}\n\n`;
const protocols = [
  { name: "chat", protocol: "openai-chat", path: model => "/v1/chat/completions", body: model => ({ model, stream: true, messages: [{ role: "user", content: "synthetic" }] }), progress: { choices: [{ delta: { reasoning_content: "synthetic" } }] }, terminal: { choices: [{ delta: {}, finish_reason: "stop" }] } },
  { name: "claude", protocol: "anthropic-messages", path: model => "/v1/messages", body: model => ({ model, stream: true, max_tokens: 20, messages: [{ role: "user", content: "synthetic" }] }), progress: { type: "content_block_delta", delta: { type: "text_delta", text: "synthetic" } }, terminal: { type: "message_stop" } },
  { name: "responses", protocol: "openai-responses", path: model => "/v1/responses", body: model => ({ model, stream: true, input: "synthetic" }), progress: { type: "response.output_text.delta", delta: "synthetic" }, terminal: { type: "response.completed", response: { status: "completed" } } },
  { name: "gemini", protocol: "gemini-generate", path: model => "/v1beta/models/" + model + ":streamGenerateContent", body: () => ({ contents: [{ role: "user", parts: [{ text: "synthetic" }] }] }), progress: { candidates: [{ index: 0, content: { parts: [{ text: "synthetic" }] } }] }, terminal: { candidates: [{ index: 0, finishReason: "STOP" }] } },
];
const listen = server => new Promise(resolve => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
const close = s => { s?.closeAllConnections?.(); s?.close?.(); };
let cancelledUpstreams = 0;
let upstreamHits = 0;
const upstream = http.createServer((req, res) => {
  upstreamHits++;
  const [kind, mode] = req.url.split("/").filter(Boolean);
  const spec = protocols.find(p => p.name === kind);
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.write(frame(spec.progress));
  if (mode === "fast") { res.end(frame(spec.terminal)); return; }
  // Keep a socket active long enough to cross many metrics flush cycles.
  const heartbeat = setInterval(() => res.write(": heartbeat\n\n"), 500);
  const ending = setTimeout(() => res.end(frame(spec.terminal)), DURATION_MS);
  res.on("close", () => {
    clearTimeout(ending); clearInterval(heartbeat);
    if (!res.writableEnded) cancelledUpstreams++;
  });
});
const up = await listen(upstream);
const routes = protocols.flatMap(spec => ["fast", "long"].map(mode => ({
  id: spec.name + "-" + mode, protocol: spec.protocol, provider: "mock-" + spec.name,
  upstreamBaseURL: `http://127.0.0.1:${up}/${spec.name}/${mode}`, upstreamApiKeyEnv: "MOCK_KEY", timeoutMs: DURATION_MS + 10_000,
})));
Object.assign(process.env, {
  VERCEL: "1", GATEWAY_API_KEYS: KEY, METRICS_BEARER_KEY: "local-soak-metrics-key-0123456789",
  MODEL_DISCOVERY_JSON: "[]", REQUEST_LOG: "false", MOCK_KEY: "synthetic-not-a-secret",
  MODEL_ROUTES_JSON: JSON.stringify(routes), GATEWAY_REQUEST_TIMEOUT_MS: String(DURATION_MS + 15_000),
  RATE_LIMIT_RPS: "0",
});
delete process.env.GATEWAY_METRICS_DATABASE_URL;
delete process.env.MAX_DAILY_SPEND_USD;
let gateway;
try {
  const { default: app } = await import("./server.js");
  const { getMetricsSnapshot } = await import("./metrics-store.js");
  gateway = http.createServer(app);
  const port = await listen(gateway);
  const call = (spec, mode, signal) => {
    const model = spec.name + "-" + mode;
    return fetch(`http://127.0.0.1:${port}${spec.path(model)}`, {
      method: "POST", headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" },
      body: JSON.stringify(spec.body(model)), signal,
    });
  };
  const health = async () => (await fetch(`http://127.0.0.1:${port}/health`)).json();
  const controller = new AbortController();
  const start = performance.now();
  const responses = await Promise.all(protocols.map((spec, index) => call(spec, "long", index === 0 ? controller.signal : undefined)));
  assert.ok(responses.every(res => res.status === 200));
  const pending = Promise.all(responses.map(async (res, index) => {
    if (index === 0) {
      await assert.rejects(res.text(), /abort/i);
      return;
    }
    const text = await res.text();
    assert.ok(text.includes(frame(protocols[index].terminal)));
  }));
  // Ensure a rejected reader promise is handled even if a later assertion fails.
  pending.catch(() => {});
  let h = await health();
  assert.equal(h.activeRequests, 4);
  assert.equal(h.activeStreams, 4);
  let shortCalls = 0;
  let cancelled = false;
  while (performance.now() - start < DURATION_MS - 1500) {
    const short = await Promise.all(protocols.map(spec => call(spec, "fast")));
    await Promise.all(short.map(async (res, i) => {
      assert.equal(res.status, 200);
      assert.ok((await res.text()).includes(frame(protocols[i].terminal)));
    }));
    shortCalls += short.length;
    if (!cancelled && performance.now() - start >= DURATION_MS / 3) {
      controller.abort();
      cancelled = true;
      await sleep(200);
      assert.equal(cancelledUpstreams, 1, "only disconnected upstream should be cancelled");
    }
    h = await health();
    const active = cancelled ? 3 : 4;
    // Wait for terminal bookkeeping of the short calls.
    if (h.activeStreams !== active || h.activeRequests !== active) {
      await sleep(50);
      h = await health();
    }
    assert.equal(h.activeStreams, active);
    assert.equal(h.activeRequests, active);
    await sleep(1000);
  }
  assert.ok(cancelled, "abort branch exercised");
  await pending;
  await sleep(100);
  h = await health();
  assert.equal(h.activeRequests, 0);
  assert.equal(h.activeStreams, 0);
  const snap = await getMetricsSnapshot(protocols.map(spec => "mock-" + spec.name), routes.map(r => r.id));
  assert.equal(snap.global.requests, shortCalls + 4);
  assert.equal(snap.global.requests2xx, shortCalls + 3);
  assert.equal(snap.global.upstreamErrors, 0);
  assert.equal(upstreamHits, shortCalls + 4);
  console.log(JSON.stringify({ elapsedMs: Math.round(performance.now() - start), shortCalls, longCalls: 4, completedLong: 3, cancelledUpstreams, upstreamErrors: snap.global.upstreamErrors, activeRequests: h.activeRequests, activeStreams: h.activeStreams }));
} finally { close(gateway); close(upstream); }
