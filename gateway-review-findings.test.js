import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { EventEmitter } from "node:events";
import { createUpstreamAbort } from "./upstream-abort.js";

const KEY = "review-test-key-0123456789abcdef";
const listen = s => new Promise(resolve => s.listen(0, "127.0.0.1", () => resolve(s.address().port)));
const close = s => { s?.closeAllConnections?.(); s?.close?.(); };
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const frame = val => `data: ${typeof val === "string" ? val : JSON.stringify(val)}\n\n`;
const route = (id, protocol, path, provider, timeoutMs = 3000, priority = 1) => ({
  id, protocol, provider, timeoutMs, priority, upstreamBaseURL: path, upstreamApiKeyEnv: "MOCK_WIRE_KEY",
});
function setup(routes, deadlineMs) {
  Object.assign(process.env, {
    VERCEL: "1", GATEWAY_API_KEYS: KEY, METRICS_BEARER_KEY: "review-metrics-key-0123456789abcdef",
    MODEL_DISCOVERY_JSON: "[]", REQUEST_LOG: "false", MOCK_WIRE_KEY: "fake-local-only",
    MODEL_ROUTES_JSON: JSON.stringify(routes), GATEWAY_REQUEST_TIMEOUT_MS: String(deadlineMs),
  });
  delete process.env.GATEWAY_METRICS_DATABASE_URL;
  delete process.env.MAX_DAILY_SPEND_USD;
}
const post = (port, path, body) => fetch(`http://127.0.0.1:${port}${path}`, {
  method: "POST", headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" }, body: JSON.stringify(body),
});
const modelChat = model => ({ model, messages: [{ role: "user", content: "test" }], stream: true });

test("expired shared deadline aborts synchronously and does not become a provider timeout", () => {
  const req = new EventEmitter(), res = new EventEmitter();
  const h = createUpstreamAbort({ req, res, timeoutMs: 5000, gatewayDeadlineAt: Date.now() - 1 });
  try {
    assert.equal(h.isAborted(), true);
    assert.equal(h.reason(), "deadline");
  } finally { h.cleanup(); }
});

test("only genuine per-attempt timeout penalizes provider; deadline-capped fallback does not", async () => {
  const hits = [];
  const upstream = http.createServer((req, res) => {
    hits.push(req.url);
    // Healthy transport with a deliberately long time to first token.
    const timer = setTimeout(() => { res.writeHead(200, { "content-type": "text/event-stream" }); res.end(frame({ choices: [{ delta: { content: "late" }, finish_reason: "stop" }] })); }, 2000);
    res.on("close", () => clearTimeout(timer));
  });
  const portUp = await listen(upstream);
  const base = `http://127.0.0.1:${portUp}`;
  setup([
    route("deadline-proof", "openai-chat", base + "/per-attempt", "real-provider-timeout", 150, 1),
    route("deadline-proof", "openai-chat", base + "/deadline", "healthy-slow-provider", 3000, 2),
    route("deadline-proof", "openai-chat", base + "/never", "unused-provider", 3000, 3),
  ], 600);
  const { default: app } = await import("./server.js?deadline-attribution");
  const server = http.createServer(app);
  try {
    const port = await listen(server);
    const response = await post(port, "/v1/chat/completions", modelChat("deadline-proof"));
    assert.equal(response.status, 504);
    assert.equal((await response.json()).error.type, "GatewayTimeoutError");
    assert.deepEqual(hits, ["/per-attempt/chat/completions", "/deadline/chat/completions"]);
    await wait(50);
    const { getMetricsSnapshot, getCircuitBreaker } = await import("./metrics-store.js");
    const snap = await getMetricsSnapshot(["real-provider-timeout", "healthy-slow-provider", "unused-provider"], ["deadline-proof"]);
    assert.equal(snap.byProvider["real-provider-timeout"].upstreamErrors, 1);
    assert.equal(snap.byProvider["healthy-slow-provider"].upstreamErrors, 0);
    assert.equal(snap.byProvider["healthy-slow-provider"].requests, 1, "deadline attempt remains observable");
    assert.equal(snap.byProvider["unused-provider"].requests, 0);
    assert.equal((await getCircuitBreaker("model:deadline-proof", "deadline-proof")).failures, 1);
    assert.equal(snap.activeRequests, 0);
    assert.equal(snap.activeStreams, 0);
  } finally { close(server); close(upstream); }
});

test("native protocol terminal contract and reasoning-only completion, through actual gateway HTTP", async () => {
  const cases = [
    ["anthropic", "anthropic-messages", "/v1/messages",
      { type: "content_block_delta", delta: { type: "text_delta", text: "partial" } },
      { type: "message_stop" }],
    ["responses", "openai-responses", "/v1/responses",
      { type: "response.output_text.delta", delta: "partial" },
      { type: "response.completed", response: { status: "completed" } }],
    ["gemini", "gemini-generate", null,
      { candidates: [{ index: 0, content: { parts: [{ text: "partial" }] } }] },
      { candidates: [{ index: 0, finishReason: "STOP" }] }],
  ];
  const responses = new Map();
  const hits = [];
  const routes = [];
  const upstream = http.createServer(async (req, res) => {
    const kind = req.url.split("/")[1];
    hits.push(kind);
    const entry = responses.get(kind);
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(frame(entry[0]));
    await wait(20);
    res.end(entry.slice(1).map(frame).join(""));
  });
  const portUp = await listen(upstream);
  const base = `http://127.0.0.1:${portUp}`;
  for (const [name, protocol, , partial, terminal] of cases) {
    for (const [suffix, frames] of [["complete", [partial, terminal]], ["truncated", [partial]], ["wrong-done", [partial, "[DONE]"]]]) {
      const model = `${name}-${suffix}`;
      responses.set(model, frames);
      routes.push(route(model, protocol, base + "/" + model, model));
    }
  }
  responses.set("reasoning-stop", [{ choices: [{ delta: { reasoning_content: "synthetic thought" } }] }, { choices: [{ delta: {}, finish_reason: "stop" }] }, "[DONE]"]);
  responses.set("gemini-blocked", [{ promptFeedback: { blockReason: "SAFETY" } }]);
  responses.set("responses-incomplete", [{ type: "response.output_text.delta", delta: "partial" }, { type: "response.incomplete", response: { status: "incomplete", incomplete_details: { reason: "max_output_tokens" } } }]);
  routes.push(route("reasoning-stop", "openai-chat", base + "/reasoning-stop", "reasoning-provider"));
  routes.push(route("gemini-blocked", "gemini-generate", base + "/gemini-blocked", "policy-provider"));
  routes.push(route("responses-incomplete", "openai-responses", base + "/responses-incomplete", "incomplete-provider"));
  setup(routes, 5000);
  const { default: app } = await import("./server.js?native-terminals");
  const server = http.createServer(app);
  try {
    const port = await listen(server);
    for (const [name, protocol, path, , terminal] of cases) {
      for (const suffix of ["complete", "truncated", "wrong-done"]) {
        const model = `${name}-${suffix}`;
        const endpoint = path ?? `/v1beta/models/${model}:streamGenerateContent`;
        const request = protocol === "gemini-generate" ? { contents: [{ role: "user", parts: [{ text: "test" }] }] } :
          protocol === "anthropic-messages" ? { model, max_tokens: 20, stream: true, messages: [{ role: "user", content: "test" }] } : { model, input: "test", stream: true };
        const response = await post(port, endpoint, request);
        assert.equal(response.status, 200); // partial first chunk sent before EOF
        if (suffix === "complete") assert.ok((await response.text()).includes(frame(terminal)));
        else await assert.rejects(response.text(), undefined, model + " missing native terminal must fail transport");
      }
    }
    const reasoning = await post(port, "/v1/chat/completions", modelChat("reasoning-stop"));
    assert.equal(reasoning.status, 200);
    assert.match(await reasoning.text(), /synthetic thought/);
    const blocked = await post(port, "/v1beta/models/gemini-blocked:streamGenerateContent", { contents: [] });
    assert.match(await blocked.text(), /SAFETY/);
    const incomplete = await post(port, "/v1/responses", { model: "responses-incomplete", input: "test", stream: true });
    assert.match(await incomplete.text(), /response.incomplete/);
    await wait(50);
    const { getMetricsSnapshot } = await import("./metrics-store.js");
    const snap = await getMetricsSnapshot([], [...responses.keys()]);
    for (const model of responses.keys()) {
      const bad = model.endsWith("-truncated") || model.endsWith("-wrong-done");
      assert.equal(snap.byModel[model].requests, 1, model);
      assert.equal(snap.byModel[model].requests2xx, bad ? 0 : 1, model);
      assert.equal(snap.byModel[model].upstreamErrors, bad ? 1 : 0, model);
    }
    assert.equal(hits.length, responses.size);
    assert.equal(snap.activeRequests, 0);
    assert.equal(snap.activeStreams, 0);
  } finally { close(server); close(upstream); }
});

test("multi-candidate streams must complete each candidate and support structured reasoning", async () => {
  const { createStreamOutcome } = await import("./stream-outcome.js");
  const observe = (outcome, value) => { for (const line of frame(value).split("\n")) outcome.observeLine(line); };
  const chat = createStreamOutcome("openai-chat", Date.now, 2);
  observe(chat, { choices: [{ index: 0, delta: { content: "one" }, finish_reason: "stop" }] });
  assert.equal(chat.failure(), "upstream_stream_truncated", "requested second candidate is absent");
  observe(chat, { choices: [{ index: 1, delta: { content: "two" } }] });
  observe(chat, "[DONE]");
  assert.equal(chat.failure(), "upstream_stream_truncated");
  observe(chat, { choices: [{ index: 1, finish_reason: "stop" }] });
  assert.equal(chat.failure(), null);
  const gemini = createStreamOutcome("gemini-generate");
  observe(gemini, { candidates: [{ index: 0, finishReason: "STOP" }, { index: 1, content: { parts: [{ text: "two" }] } }] });
  assert.equal(gemini.failure(), "upstream_stream_truncated");
  observe(gemini, { candidates: [{ index: 1, finishReason: "STOP" }] });
  assert.equal(gemini.failure(), null);
  for (const detail of [{ type: "reasoning.text", text: "synthetic" }, { type: "reasoning.summary", summary: "synthetic" }, { type: "reasoning.encrypted", data: "opaque" }]) {
    const thought = createStreamOutcome("openai-chat");
    observe(thought, { choices: [{ delta: { reasoning_details: [detail] }, finish_reason: "stop" }] });
    assert.equal(thought.failure(), null);
    assert.equal(thought.snapshot().firstVisibleAt, null);
  }
  const empty = createStreamOutcome("openai-chat");
  observe(empty, { choices: [{ delta: { reasoning_details: [{ type: "reasoning.text", text: "" }] }, finish_reason: "stop" }] });
  assert.equal(empty.failure(), "upstream_stream_no_output");
});

test("a streaming request must receive SSE for every native protocol, never arbitrary HTTP 200 JSON", async () => {
  const upstream = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ arbitrary: "not an SSE stream" }));
  });
  const up = await listen(upstream);
  const base = `http://127.0.0.1:${up}`;
  const specs = [
    ["bad-chat", "openai-chat", "/v1/chat/completions", modelChat("bad-chat")],
    ["bad-claude", "anthropic-messages", "/v1/messages", { model: "bad-claude", stream: true, max_tokens: 20, messages: [] }],
    ["bad-responses", "openai-responses", "/v1/responses", { model: "bad-responses", stream: true, input: "test" }],
    ["bad-gemini", "gemini-generate", "/v1beta/models/bad-gemini:streamGenerateContent", { contents: [] }],
  ];
  setup(specs.map(([name, protocol]) => route(name, protocol, base, name)), 5000);
  const { default: app } = await import("./server.js?native-mime-proof");
  const server = http.createServer(app);
  try {
    const port = await listen(server);
    for (const [name, , path, body] of specs) {
      const res = await post(port, path, body);
      assert.equal(res.status, 502, name);
      assert.equal((await res.json()).error.type, "UpstreamError", name);
    }
    await wait(30);
    const { getMetricsSnapshot } = await import("./metrics-store.js");
    const snap = await getMetricsSnapshot([], specs.map(([name]) => name));
    for (const [name] of specs) {
      assert.equal(snap.byModel[name].requests2xx, 0, name);
      assert.equal(snap.byModel[name].upstreamErrors, 1, name);
    }
  } finally { close(server); close(upstream); }
});

test("multiline final usage is counted and undelimited terminal EOF is not completion", async () => {
  const upstream = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(frame({ choices: [{ delta: { content: "synthetic" } }] }));
    setTimeout(() => {
      // One valid JSON event expressed across two SSE data fields.
      const usage = 'data: {"choices": [{"delta": {}, "finish_reason": "stop"}],\ndata: "usage": {"prompt_tokens":23,"completion_tokens":7}}\n';
      if (!res.destroyed) res.end(req.url.includes("/complete/") ? usage + "\n" : usage);
    }, 20);
  });
  const up = await listen(upstream);
  const base = `http://127.0.0.1:${up}`;
  setup([
    route("multiline-complete", "openai-chat", base + "/complete", "multiline-provider"),
    route("multiline-undelimited", "openai-chat", base + "/undelimited", "multiline-provider"),
  ], 5000);
  const { default: app } = await import("./server.js?multiline-usage");
  const server = http.createServer(app);
  try {
    const port = await listen(server);
    const complete = await post(port, "/v1/chat/completions", modelChat("multiline-complete"));
    assert.match(await complete.text(), /finish_reason/);
    const incomplete = await post(port, "/v1/chat/completions", modelChat("multiline-undelimited"));
    await assert.rejects(incomplete.text());
    await wait(30);
    const { getMetricsSnapshot } = await import("./metrics-store.js");
    const snap = await getMetricsSnapshot(["multiline-provider"], ["multiline-complete", "multiline-undelimited"]);
    for (const model of ["multiline-complete", "multiline-undelimited"]) {
      assert.equal(snap.byModel[model].tokens.input, 23);
      assert.equal(snap.byModel[model].tokens.output, 7);
      assert.equal(snap.byModel[model].requests2xx, model === "multiline-complete" ? 1 : 0);
    }
  } finally { close(server); close(upstream); }
});

test("do not forward [DONE] for incomplete multi-choice Chat response", async () => {
  const upstream = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(frame({ choices: [{ index: 0, delta: { content: "one" }, finish_reason: "stop" }, { index: 1, delta: { content: "partial" } }] }));
    setTimeout(() => { if (!res.destroyed) res.end(frame("[DONE]")); }, 50);
  });
  const up = await listen(upstream);
  setup([route("multi-incomplete", "openai-chat", `http://127.0.0.1:${up}`, "multi-provider")], 5000);
  const { default: app } = await import("./server.js?multi-done-proof");
  const server = http.createServer(app);
  try {
    const port = await listen(server);
    const response = await post(port, "/v1/chat/completions", { ...modelChat("multi-incomplete"), n: 2 });
    assert.equal(response.status, 200);
    let result = "";
    const decoder = new TextDecoder();
    const reader = response.body.getReader();
    await assert.rejects(async () => {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        result += decoder.decode(value, { stream: true });
      }
    });
    assert.match(result, /partial/);
    assert.doesNotMatch(result, /\[DONE\]/);
  } finally { close(server); close(upstream); }
});
