import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createStreamOutcome, MAX_SSE_EVENT_CHARS } from "./stream-outcome.js";

const line = data => `data: ${typeof data === "string" ? data : JSON.stringify(data)}\n\n`;
const observe = (outcome, frame) => { for (const field of frame.split("\n")) outcome.observeLine(field); outcome.finish(); };
const stop = line({ choices: [{ delta: {}, finish_reason: "stop" }] });
const text = line({ choices: [{ delta: { content: "hello" }, finish_reason: null }] });
const role = line({ choices: [{ delta: { role: "assistant" }, finish_reason: null }] });

test("TTFT distinguishes first wire byte, thought, visible output and completion", () => {
  let now = 1;
  const result = createStreamOutcome("openai-chat", () => now);
  result.observeBytes(); result.observeLine(": ping"); observe(result, role);
  assert.equal(result.snapshot().firstByteAt, 1);
  assert.equal(result.snapshot().firstProgressAt, null);
  now = 5; observe(result, line({ choices: [{ delta: { reasoning_content: "thinking" } }] }));
  assert.equal(result.snapshot().firstProgressAt, 5);
  assert.equal(result.snapshot().firstVisibleAt, null);
  now = 8; observe(result, text); observe(result, stop);
  assert.equal(result.snapshot().firstVisibleAt, 8);
  assert.equal(result.failure(), null);
  const multiline = createStreamOutcome("openai-chat");
  observe(multiline, 'data: {"choices": [\r\ndata: {"delta": {"content": "x"}, "finish_reason": "stop"}]}\r\n\r\n');
  assert.equal(multiline.failure(), null);
});

test("role-only, empty, premature EOF, in-band errors and tool calls classified", () => {
  for (const frames of [[role, stop], [line("[DONE]")]]) {
    const result = createStreamOutcome("openai-chat");
    for (const frame of frames) observe(result, frame);
    assert.equal(result.failure(), "upstream_stream_no_output");
  }
  const truncation = createStreamOutcome("openai-chat"); observe(truncation, text);
  assert.equal(truncation.failure(), "upstream_stream_truncated");
  const tool = createStreamOutcome("openai-chat");
  observe(tool, line({ choices: [{ delta: { tool_calls: [{ id: "t1", function: { name: "test", arguments: "{}" } }] } }] }));
  observe(tool, line({ choices: [{ delta: {}, finish_reason: "tool_calls" }] }));
  assert.equal(tool.failure(), null);
  const filter = createStreamOutcome("openai-chat");
  observe(filter, line({ choices: [{ finish_reason: "content_filter", delta: {} }] }));
  assert.equal(filter.failure(), null);
  const error = createStreamOutcome("anthropic-messages"); observe(error, line({ type: "error", error: { type: "overloaded_error" } }));
  assert.equal(error.failure(), "upstream_stream_error");
});

test("oversized multiline SSE events fail instead of growing a Worker buffer indefinitely", () => {
  const result = createStreamOutcome("openai-chat");
  result.observeLine("data: " + "x".repeat(MAX_SSE_EVENT_CHARS / 2 - 1));
  assert.throws(() => result.observeLine("data: " + "x".repeat(MAX_SSE_EVENT_CHARS / 2)), /upstream_stream_frame_too_large/);
});

const GW_KEY = "test-stream-gateway-key-0123456789";
const listen = server => new Promise(resolve => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
const close = server => { server?.closeAllConnections?.(); server?.close?.(); };
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const route = (id, base, priority = 1, timeoutMs = 1000) => ({ id, priority, timeoutMs, provider: `provider-${priority}`, protocol: "openai-chat", upstreamBaseURL: base, upstreamApiKeyEnv: "STREAM_TEST_KEY" });
function setup(routes, timeout = 3000) {
  Object.assign(process.env, { VERCEL: "1", GATEWAY_API_KEYS: GW_KEY, METRICS_BEARER_KEY: "test-stream-metrics-key-01234567", STREAM_TEST_KEY: "fake", MODEL_DISCOVERY_JSON: "[]", MODEL_ROUTES_JSON: JSON.stringify(routes), REQUEST_LOG: "false", GATEWAY_REQUEST_TIMEOUT_MS: String(timeout) });
  delete process.env.GATEWAY_METRICS_DATABASE_URL;
}
const request = (port, model) => fetch(`http://127.0.0.1:${port}/v1/chat/completions`, { method: "POST", headers: { authorization: `Bearer ${GW_KEY}`, "content-type": "application/json" }, body: JSON.stringify({ model, stream: true, messages: [{ role: "user", content: "synthetic" }] }) });

test("live request and stream leases stay active until EOF; empty completion fails closed", async () => {
  let release;
  const hold = new Promise(resolve => { release = resolve; });
  let fallbackHits = 0;
  const upstream = http.createServer(async (req, res) => {
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    if (req.url.startsWith("/fallback/")) { fallbackHits++; res.end(text + stop + line("[DONE]")); return; }
    res.write(role);
    if (req.url.startsWith("/empty/")) { await wait(30); res.end(stop + line("[DONE]")); return; }
    res.write(text);
    await hold;
    res.end(stop + line("[DONE]"));
  });
  const up = await listen(upstream);
  setup([route("hold", `http://127.0.0.1:${up}/hold`), route("empty", `http://127.0.0.1:${up}/empty`), route("empty", `http://127.0.0.1:${up}/fallback`, 2)]);
  const { default: app, installCloudflareWaitUntil } = await import("./server.js?stream-health=1");
  const deferred = [];
  installCloudflareWaitUntil(promise => deferred.push(promise));
  const server = http.createServer(app);
  try {
    const port = await listen(server);
    const response = await request(port, "hold");
    assert.equal(response.status, 200);
    const reader = response.body.getReader();
    await reader.read();
    const active = await (await fetch(`http://127.0.0.1:${port}/health`)).json();
    assert.equal(active.activeRequests, 1);
    assert.equal(active.activeStreams, 1);
    release();
    while (!(await reader.read()).done) {}
    await wait(20);
    await Promise.all(deferred);
    assert.ok(deferred.length >= 4, "success registers begin/stream/breaker/end flush tasks with worker lifetime");
    const ended = await (await fetch(`http://127.0.0.1:${port}/health`)).json();
    assert.equal(ended.activeRequests, 0);
    assert.equal(ended.activeStreams, 0);
    const empty = await request(port, "empty");
    assert.equal(empty.status, 200); // role frame already committed headers
    await assert.rejects(empty.text()); // no success terminal / clean EOF
    assert.equal(fallbackHits, 0);
    const successfulDeferred = deferred.length;
    await Promise.all(deferred);
    assert.ok(successfulDeferred >= 8, "failed stream also registers terminal metrics with waitUntil");
  } finally { release(); close(server); close(upstream); }
});

test("total deadline bounds serial fallback chain, returns typed 504", async () => {
  let attempts = 0;
  const upstream = http.createServer(async (_req, res) => { attempts++; await wait(250); if (!res.destroyed) res.end(); });
  const up = await listen(upstream);
  setup([route("deadline", `http://127.0.0.1:${up}/a`, 1, 80), route("deadline", `http://127.0.0.1:${up}/b`, 2, 250)], 170);
  const { default: app } = await import("./server.js?stream-deadline=1");
  const server = http.createServer(app);
  try {
    const port = await listen(server);
    const started = Date.now();
    const response = await request(port, "deadline");
    assert.equal(response.status, 504);
    assert.equal((await response.json()).error.type, "GatewayTimeoutError");
    assert.equal(attempts, 2);
    assert.ok(Date.now() - started < 400);
  } finally { close(server); close(upstream); }
});
