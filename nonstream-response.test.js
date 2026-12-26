import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

const KEY = "nonstream-test-key-0123456789abcdef";
const listen = server => new Promise(resolve => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
const close = server => { server?.closeAllConnections?.(); server?.close?.(); };
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const route = (id, protocol, base, provider = id, priority = 1) => ({ id, protocol, provider, timeoutMs: 3000, priority, upstreamBaseURL: base, upstreamApiKeyEnv: "NONSTREAM_MOCK_KEY" });
function setup(routes) {
  Object.assign(process.env, { VERCEL: "1", GATEWAY_API_KEYS: KEY, METRICS_BEARER_KEY: "nonstream-metrics-key-0123456789abcdef", MODEL_DISCOVERY_JSON: "[]", REQUEST_LOG: "false", NONSTREAM_MOCK_KEY: "fake-local-only", MODEL_ROUTES_JSON: JSON.stringify(routes), GATEWAY_REQUEST_TIMEOUT_MS: "5000" });
  delete process.env.GATEWAY_METRICS_DATABASE_URL;
  delete process.env.MAX_DAILY_SPEND_USD;
}
function post(port, model, protocol, extras = {}) {
  const path = protocol === "anthropic-messages" ? "/v1/messages" : protocol === "openai-responses" ? "/v1/responses" : protocol === "gemini-generate" ? `/v1beta/models/${model}:${extras.stream ? "streamGenerateContent" : "generateContent"}` : "/v1/chat/completions";
  const body = protocol === "gemini-generate" ? { contents: [{ role: "user", parts: [{ text: "test" }] }] } : protocol === "openai-responses" ? { model, input: "test", ...extras } : { model, messages: [{ role: "user", content: "test" }], ...(protocol === "anthropic-messages" ? { max_tokens: 10 } : {}), ...extras };
  return fetch(`http://127.0.0.1:${port}${path}`, { method: "POST", headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" }, body: JSON.stringify(body) });
}

const cases = [
  { id: "ns-empty", protocol: "openai-chat", raw: "" },
  { id: "ns-whitespace", protocol: "anthropic-messages", raw: " \r\n\t" },
  { id: "ns-truncated", protocol: "openai-responses", raw: '{"output":[{"type":"message"' },
  { id: "ns-html", protocol: "gemini-generate", raw: "<html>temporarily unavailable</html>", mime: "text/html" },
  { id: "ns-null", protocol: "openai-chat", raw: "null" },
  { id: "ns-string", protocol: "anthropic-messages", raw: '"not a message"' },
  { id: "ns-array", protocol: "gemini-generate", raw: '[{"candidates":[]}]' },
  { id: "ns-error-envelope", protocol: "openai-chat", raw: JSON.stringify({ error: { message: "provider error" }, usage: { prompt_tokens: 23, completion_tokens: 7 } }) },
  { id: "ns-empty-object", protocol: "openai-chat", raw: "{}" },
  { id: "ns-response-failed", protocol: "openai-responses", raw: JSON.stringify({ status: "failed", output: [] }) },
  { id: "ns-response-pending", protocol: "openai-responses", raw: JSON.stringify({ id: "resp_unexpected", status: "in_progress", output: [] }) },
  { id: "ns-chat-error-finish", protocol: "openai-chat", raw: JSON.stringify({ choices: [{ message: { content: "partial" }, finish_reason: "error" }] }) },
  { id: "ns-gemini-unblocked-empty", protocol: "gemini-generate", raw: JSON.stringify({ promptFeedback: { blockReason: "BLOCK_REASON_UNSPECIFIED" } }) },
  { id: "ns-wrong-envelope", protocol: "anthropic-messages", raw: JSON.stringify({ choices: [{ message: { content: "wrong protocol" } }] }) },
  { id: "ns-empty-204", protocol: "openai-responses", status: 204, raw: "" },
  { id: "ns-sse-no-body", protocol: "openai-chat", status: 204, raw: "", mime: "text/event-stream", extras: { stream: true } },
  { id: "ns-multipart", protocol: "openai-chat", raw: "--boundary\r\nContent-Type: text/plain\r\n\r\nnot a chat response\r\n--boundary--\r\n", mime: "multipart/mixed; boundary=boundary" },
];

test("invalid HTTP 2xx no-stream bodies are not forwarded or counted as successful model responses", async () => {
  const upstream = http.createServer((req, res) => {
    const spec = cases.find(c => c.id === req.url.split("/")[1]);
    assert.ok(spec, req.url);
    res.writeHead(spec.status ?? 200, { "content-type": spec.mime ?? "application/json", "x-request-id": "bad-attempt-only" });
    res.end(spec.raw);
  });
  const up = await listen(upstream);
  setup(cases.map(c => route(c.id, c.protocol, `http://127.0.0.1:${up}/${c.id}`)));
  const { default: app } = await import("./server.js?nonstream-malformed");
  const server = http.createServer(app);
  try {
    const port = await listen(server);
    const observed = [];
    for (const spec of cases) {
      const r = await post(port, spec.id, spec.protocol, spec.extras);
      const body = await r.text();
      observed.push([spec.id, r.status]);
      if (r.status === 502) {
        assert.equal(JSON.parse(body).error.type, "UpstreamError");
        assert.equal(r.headers.get("x-upstream-request-id"), null);
      }
    }
    await wait(40);
    assert.deepEqual(observed, cases.map(c => [c.id, 502]));
    const { getMetricsSnapshot, getCircuitBreaker } = await import("./metrics-store.js");
    const snap = await getMetricsSnapshot(cases.map(c => c.id), cases.map(c => c.id));
    for (const c of cases) {
      assert.equal(snap.byModel[c.id].requests, 1, c.id);
      assert.equal(snap.byModel[c.id].requests2xx, 0, c.id);
      assert.equal(snap.byModel[c.id].upstreamErrors, 1, c.id);
      assert.equal((await getCircuitBreaker(`model:${c.id}`, c.id)).failures, 1, c.id);
    }
    assert.equal(snap.byModel["ns-error-envelope"].tokens.input, 23);
    assert.equal(snap.byModel["ns-error-envelope"].tokens.output, 7);
    assert.equal(snap.activeRequests, 0);
    assert.equal(snap.activeStreams, 0);
  } finally { close(server); close(upstream); }
});

test("non-streaming invalid primary falls back before any bytes and legitimate native payloads remain unchanged", async () => {
  const valid = [
    { id: "ns-valid-chat-tool", protocol: "openai-chat", value: { choices: [{ message: { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "demo", arguments: "{}" } }] }, finish_reason: "tool_calls" }] } },
    { id: "ns-valid-chat-audio", protocol: "openai-chat", value: { choices: [{ message: { role: "assistant", audio: { id: "a1", data: "AA==", transcript: "ok" } }, finish_reason: "stop" }] }, mime: "text/plain" },
    { id: "ns-valid-chat-refusal", protocol: "openai-chat", value: { choices: [{ message: { role: "assistant", refusal: "declined" }, finish_reason: "stop" }], provider_extension: { unfamiliar: true } } },
    { id: "ns-valid-claude", protocol: "anthropic-messages", value: { type: "message", content: [{ type: "tool_use", id: "t1", name: "demo", input: {} }], stop_reason: "tool_use" }, mime: "application/vnd.provider+json" },
    { id: "ns-valid-responses", protocol: "openai-responses", value: { object: "response", status: "completed", error: null, output: [{ type: "message", content: [{ type: "output_text", text: "ok" }] }] } },
    { id: "ns-valid-background", protocol: "openai-responses", extras: { background: true }, value: { id: "resp_background", object: "response", status: "queued", background: true, error: null } },
    { id: "ns-valid-background-running", protocol: "openai-responses", value: { id: "resp_running", object: "response", status: "in_progress", background: true, output: [], error: null } },
    { id: "ns-valid-incomplete", protocol: "openai-responses", value: { object: "response", status: "incomplete", output: [], incomplete_details: { reason: "max_output_tokens" } } },
    { id: "ns-valid-gemini-image", protocol: "gemini-generate", value: { candidates: [{ content: { parts: [{ inlineData: { mimeType: "image/png", data: "AA==" } }] }, finishReason: "STOP" }] } },
    { id: "ns-valid-gemini-block", protocol: "gemini-generate", value: { promptFeedback: { blockReason: "SAFETY" } } },
  ];
  const fallbackValue = { choices: [{ message: { role: "assistant", content: "from fallback" }, finish_reason: "stop" }], usage: { prompt_tokens: 3, completion_tokens: 2 } };
  const hits = [];
  const upstream = http.createServer((req, res) => {
    const id = req.url.split("/")[1];
    hits.push(id);
    if (id === "bad-primary") { res.writeHead(200, { "content-type": "application/json", "x-request-id": "primary-only" }); return res.end('{"choices":'); }
    if (id === "good-fallback") { res.writeHead(200, { "content-type": "application/json", "x-request-id": "fallback-id" }); return res.end(JSON.stringify(fallbackValue)); }
    const spec = valid.find(c => c.id === id);
    assert.ok(spec, req.url);
    res.writeHead(200, { "content-type": spec.mime ?? "application/json" });
    res.end(JSON.stringify(spec.value));
  });
  const up = await listen(upstream);
  const base = `http://127.0.0.1:${up}`;
  setup([route("ns-fallback", "openai-chat", base + "/bad-primary", "ns-primary-provider", 1), route("ns-fallback", "openai-chat", base + "/good-fallback", "ns-fallback-provider", 2), ...valid.map(c => route(c.id, c.protocol, `${base}/${c.id}`))]);
  const { default: app } = await import("./server.js?nonstream-valid");
  const server = http.createServer(app);
  try {
    const port = await listen(server);
    const r = await post(port, "ns-fallback", "openai-chat");
    assert.equal(r.status, 200);
    assert.equal(r.headers.get("x-upstream-request-id"), "fallback-id");
    assert.deepEqual(await r.json(), fallbackValue);
    for (const spec of valid) {
      const response = await post(port, spec.id, spec.protocol, spec.extras);
      assert.equal(response.status, 200, spec.id);
      assert.equal(await response.text(), JSON.stringify(spec.value), spec.id);
    }
    assert.deepEqual(hits, ["bad-primary", "good-fallback", ...valid.map(c => c.id)]);
    await wait(40);
    const { getMetricsSnapshot } = await import("./metrics-store.js");
    const snap = await getMetricsSnapshot(["ns-primary-provider", "ns-fallback-provider"], ["ns-fallback", ...valid.map(c => c.id)]);
    assert.equal(snap.byProvider["ns-primary-provider"].requests2xx, 0);
    assert.equal(snap.byProvider["ns-primary-provider"].upstreamErrors, 1);
    assert.equal(snap.byProvider["ns-fallback-provider"].requests2xx, 1);
    assert.equal(snap.byModel["ns-fallback"].requests, 2);
    for (const c of valid) { assert.equal(snap.byModel[c.id].requests2xx, 1, c.id); assert.equal(snap.byModel[c.id].upstreamErrors, 0, c.id); }
  } finally { close(server); close(upstream); }
});


test("native non-2xx provider error responses retain their real status and body", async () => {
  const body = JSON.stringify({ error: { type: "invalid_request_error", message: "synthetic invalid input" } });
  let hits = 0;
  const upstream = http.createServer((_req, res) => {
    hits++;
    res.writeHead(400, { "content-type": "application/json", "x-request-id": "invalid-request-id" });
    res.end(body);
  });
  const up = await listen(upstream);
  setup([route("ns-client-error", "anthropic-messages", `http://127.0.0.1:${up}`)]);
  const { default: app } = await import("./server.js?nonstream-client-error");
  const server = http.createServer(app);
  try {
    const port = await listen(server);
    const r = await post(port, "ns-client-error", "anthropic-messages");
    assert.equal(r.status, 400);
    assert.equal(await r.text(), body);
    assert.equal(r.headers.get("x-upstream-request-id"), "invalid-request-id");
    assert.equal(hits, 1);
    await wait(30);
    const { getMetricsSnapshot, getCircuitBreaker } = await import("./metrics-store.js");
    const snap = await getMetricsSnapshot([], ["ns-client-error"]);
    assert.equal(snap.byModel["ns-client-error"].requests, 1);
    assert.equal(snap.byModel["ns-client-error"].requests2xx, 0);
    assert.equal(snap.byModel["ns-client-error"].upstreamErrors, 0);
    assert.equal((await getCircuitBreaker("model:ns-client-error", "ns-client-error")).failures, 0);
  } finally { close(server); close(upstream); }
});
