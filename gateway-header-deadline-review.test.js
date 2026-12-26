import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { EventEmitter } from "node:events";
import { createUpstreamAbort } from "./upstream-abort.js";

const KEY = "synthetic-header-deadline-key-0123456789";
const listen = s => new Promise(resolve => s.listen(0, "127.0.0.1", () => resolve(s.address().port)));
const close = s => { s?.closeAllConnections?.(); s?.close?.(); };
const route = (id, base, priority = 1, timeoutMs = 2000) => ({ id, protocol: "openai-chat", provider: base.split("/").at(-1), upstreamBaseURL: base, upstreamApiKeyEnv: "MOCK_HEADER_DEADLINE_KEY", timeoutMs, priority });
function setup(routes, deadline = 5000) {
  Object.assign(process.env, {
    VERCEL: "1", GATEWAY_API_KEYS: KEY, MODEL_DISCOVERY_JSON: "[]", REQUEST_LOG: "false",
    MOCK_HEADER_DEADLINE_KEY: "fake-local-only", MODEL_ROUTES_JSON: JSON.stringify(routes),
    GATEWAY_REQUEST_TIMEOUT_MS: String(deadline),
  });
  delete process.env.GATEWAY_METRICS_DATABASE_URL;
  delete process.env.MAX_DAILY_SPEND_USD;
}
const body = model => ({ model, messages: [{ role: "user", content: "test" }] });
const post = (port, id, stream = false) => fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
  method: "POST", headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" }, body: JSON.stringify({ ...body(id), stream }),
});
const badHeaders = {
  "content-type": "text/html",
  "x-request-id": "staged-bad-upstream",
  "retry-after": "4321",
  "x-ratelimit-limit-requests": "777",
  "x-ratelimit-limit-tokens": "777",
  "x-ratelimit-remaining-requests": "777",
  "x-ratelimit-remaining-tokens": "777",
  "x-ratelimit-reset-requests": "777",
  "x-ratelimit-reset-tokens": "777",
  "anthropic-ratelimit-requests-limit": "777",
  "anthropic-ratelimit-requests-remaining": "777",
  "anthropic-ratelimit-requests-reset": "777",
  "anthropic-ratelimit-tokens-limit": "777",
  "anthropic-ratelimit-tokens-remaining": "777",
  "anthropic-ratelimit-tokens-reset": "777",
  "anthropic-ratelimit-input-tokens-limit": "777",
  "anthropic-ratelimit-input-tokens-remaining": "777",
  "anthropic-ratelimit-input-tokens-reset": "777",
  "anthropic-ratelimit-output-tokens-limit": "777",
  "anthropic-ratelimit-output-tokens-remaining": "777",
  "anthropic-ratelimit-output-tokens-reset": "777",
  "openai-version": "bad-version",
  "openai-organization": "bad-org",
  "openai-processing-ms": "777",
};
const goodBody = { choices: [{ message: { content: "valid fallback" }, finish_reason: "stop" }] };
function assertNoStagedHeaders(response, { retryAfter, requestId } = {}) {
  for (const key of Object.keys(badHeaders)) {
    if (key === "content-type" || key === "x-request-id" || key === "retry-after") continue;
    assert.equal(response.headers.get(key), null, `staged ${key} leaked into HTTP ${response.status}`);
  }
  assert.equal(response.headers.get("x-upstream-request-id"), requestId ?? null);
  assert.equal(response.headers.get("retry-after"), retryAfter ?? null);
  assert.match(response.headers.get("content-type") ?? "", /^application\/json/);
  assert.match(response.headers.get("x-gateway-request-id") ?? "", /^gw_/);
}

test("failed staged upstream headers do not leak into fallback, 502, circuit-open 503, or deadline 504; native error remains transparent", async () => {
  const hits = [];
  const upstream = http.createServer((req, res) => {
    const path = req.url.split("/")[1];
    hits.push(path);
    if (path === "fallback") { res.writeHead(200, { "content-type": "application/json", "x-request-id": "good-only" }); return res.end(JSON.stringify(goodBody)); }
    if (path === "native-error") { res.writeHead(400, { ...badHeaders, "content-type": "application/json" }); return res.end(JSON.stringify({ error: { message: "native error" } })); }
    if (path === "slow-body") {
      res.writeHead(200, badHeaders);
      res.write("{");
      const timer = setTimeout(() => res.end("}"), 2000);
      res.on("close", () => clearTimeout(timer));
      return;
    }
    res.writeHead(200, badHeaders);
    res.end("not-json");
  });
  const up = await listen(upstream);
  const base = `http://127.0.0.1:${up}`;
  setup([
    route("fallthrough", base + "/bad-primary"), route("fallthrough", base + "/fallback", 2),
    route("bad-json", base + "/bad-json"), route("bad-sse", base + "/bad-sse"),
    route("breaker", base + "/breaker"), route("deadline", base + "/slow-body"),
    route("native", base + "/native-error"),
  ], 500);
  const { default: app } = await import("./server.js?header-deadline-review");
  const server = http.createServer(app);
  try {
    const port = await listen(server);
    const fallback = await post(port, "fallthrough");
    assert.equal(fallback.status, 200);
    assert.deepEqual(await fallback.json(), goodBody);
    assertNoStagedHeaders(fallback, { requestId: "good-only" });
    for (const [id, stream] of [["bad-json", false], ["bad-sse", true]]) {
      const failed = await post(port, id, stream);
      assert.equal(failed.status, 502);
      assert.equal((await failed.json()).error.type, "UpstreamError");
      assertNoStagedHeaders(failed);
    }
    const { CB_THRESHOLD, CB_COOLDOWN_MS } = await import("./metrics-store.js");
    for (let i = 0; i < CB_THRESHOLD; i++) {
      const failed = await post(port, "breaker");
      assert.equal(failed.status, 502);
      assertNoStagedHeaders(failed);
      await failed.text();
    }
    const unavailable = await post(port, "breaker");
    assert.equal(unavailable.status, 503);
    assertNoStagedHeaders(unavailable, { retryAfter: String(Math.ceil(CB_COOLDOWN_MS / 1000)) });
    assert.equal((await unavailable.json()).error.type, "ServiceUnavailableError");
    assert.equal(hits.filter(x => x === "breaker").length, CB_THRESHOLD);
    const deadline = await post(port, "deadline");
    assert.equal(deadline.status, 504);
    assertNoStagedHeaders(deadline);
    assert.equal((await deadline.json()).error.type, "GatewayTimeoutError");
    const native = await post(port, "native");
    assert.equal(native.status, 400);
    assert.equal(native.headers.get("x-upstream-request-id"), badHeaders["x-request-id"]);
    assert.equal(native.headers.get("retry-after"), badHeaders["retry-after"]);
    assert.equal(native.headers.get("x-ratelimit-remaining-requests"), badHeaders["x-ratelimit-remaining-requests"]);
    assert.equal((await native.json()).error.message, "native error");
  } finally { close(server); close(upstream); }
});

test("absolute abort limit is enforced synchronously when timer callback has not run", () => {
  const originalNow = Date.now;
  let clock = originalNow();
  Date.now = () => clock;
  const req = new EventEmitter(), res = new EventEmitter();
  const h = createUpstreamAbort({ req, res, timeoutMs: 5000, gatewayDeadlineAt: clock + 25 });
  try {
    assert.equal(h.isAborted(), false);
    clock += 30; // simulate event-loop lag, no timer callback between synchronous checks
    assert.equal(h.isAborted(), true);
    assert.equal(h.reason(), "deadline");
    assert.equal(h.signal.aborted, true);
  } finally { h.cleanup(); Date.now = originalNow; }
});

test("provider timeout retains first-cause attribution even if both absolute deadlines pass before timers run", () => {
  const originalNow = Date.now;
  let clock = originalNow();
  Date.now = () => clock;
  const req = new EventEmitter(), res = new EventEmitter();
  const h = createUpstreamAbort({ req, res, timeoutMs: 20, gatewayDeadlineAt: clock + 25 });
  try {
    clock += 30;
    assert.equal(h.isAborted(), true);
    assert.equal(h.reason(), "timeout");
    assert.match(h.signal.reason.message, /Upstream timeout/);
  } finally { h.cleanup(); Date.now = originalNow; }
});

test("gateway never returns a late HTTP200 after absolute deadline passes during body parsing before timer callback", async () => {
  const upstream = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(goodBody));
  });
  const up = await listen(upstream);
  const upstreamUrl = `http://127.0.0.1:${up}`;
  setup([
    route("late-complete", upstreamUrl + "/first", 1, 5000),
    route("late-complete", upstreamUrl + "/never", 2, 5000),
    route("late-provider-timeout", upstreamUrl + "/earlier-provider", 1, 250),
    route("late-provider-timeout", upstreamUrl + "/never", 2, 5000),
  ], 500);
  const originalFetch = globalThis.fetch, originalNow = Date.now;
  let offset = 0, firstHits = 0, fallbackHits = 0;
  Date.now = () => originalNow() + offset;
  globalThis.fetch = async (url, init) => {
    if (!String(url).startsWith(upstreamUrl)) return originalFetch(url, init);
    if (String(url).includes("/never/")) fallbackHits++;
    else firstHits++;
    const response = await originalFetch(url, init);
    const readText = response.text.bind(response);
    response.text = async () => {
      const data = await readText();
      offset = 1000; // deadline expires in same microtask, before timers can run
      return data;
    };
    return response;
  };
  let server;
  try {
    const { default: app } = await import("./server.js?late-body-clock");
    server = http.createServer(app);
    const port = await listen(server);
    const response = await post(port, "late-complete");
    assert.equal(response.status, 504);
    assert.equal((await response.json()).error.type, "GatewayTimeoutError");
    assert.equal(firstHits, 1);
    assert.equal(fallbackHits, 0);
    const { getMetricsSnapshot } = await import("./metrics-store.js");
    const metrics = await getMetricsSnapshot(["first", "never"], ["late-complete"]);
    assert.equal(metrics.byProvider.first.upstreamErrors, 0);
    assert.equal(metrics.byModel["late-complete"].requests2xx, 0);
    // Earlier per-provider timeout retains genuine provider attribution, but
    // the exhausted chain budget still forbids any new fallback call.
    offset = 0;
    const earlier = await post(port, "late-provider-timeout");
    assert.equal(earlier.status, 504);
    assert.equal((await earlier.json()).error.type, "GatewayTimeoutError");
    assert.equal(firstHits, 2);
    assert.equal(fallbackHits, 0);
    const after = await getMetricsSnapshot(["earlier-provider", "never"], ["late-provider-timeout"]);
    assert.equal(after.byProvider["earlier-provider"].upstreamErrors, 1);
    assert.equal(after.byModel["late-provider-timeout"].requests2xx, 0);
  } finally { globalThis.fetch = originalFetch; Date.now = originalNow; close(server); close(upstream); }
});
