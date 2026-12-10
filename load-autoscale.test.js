// Load/autoscale optimizations: per-instance concurrency shed (opt-in),
// load-aware readiness, circuit-breaker read cache, and cached /v1/models.
//
// Same discipline as the rest of the repo: node:test + node:http only, mock
// upstreams on ephemeral ports, zero new deps. The critical invariant is
// that every new behavior is OFF by default (MAX_CONCURRENT_REQUESTS unset)
// so existing Rimbra/Vercel deployments see no behavior change on deploy;
// the shed only engages when an operator opts in for autoscaling.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";

const GW_KEY = "load-test-gateway-key-0123456789";

function listen(server) {
  return new Promise((resolve) => server.listen(0, () => resolve(server.address().port)));
}

async function bootGateway(t, { routes, env = {} }) {
  process.env.VERCEL = "1";
  process.env.GATEWAY_API_KEYS = GW_KEY;
  delete process.env.ADMIN_API_KEYS;
  delete process.env.MAX_CONCURRENT_REQUESTS;
  delete process.env.UPSTREAM_POOL_DISABLE;
  Object.assign(process.env, env);
  process.env.MODEL_ROUTES_JSON = JSON.stringify(routes);
  process.env.CONFIG_CACHE_MS = "0";
  const mod = await import(`./server.js?t=${Date.now()}-${Math.random()}`);
  const gateway = http.createServer(mod.default);
  const port = await listen(gateway);
  t.after(() => {
    gateway.closeAllConnections?.();
    gateway.close?.();
    delete process.env.MAX_CONCURRENT_REQUESTS;
  });
  return { base: `http://127.0.0.1:${port}`, mod };
}

// A controllable upstream: holds responses until released, so tests can
// pin requests in flight deterministically without sleeping on wall clock.
function startGateUpstream() {
  let release;
  const gate = new Promise((r) => { release = r; });
  let hits = 0;
  const server = http.createServer(async (req, res) => {
    hits += 1;
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", async () => {
      await gate;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ id: "x", object: "chat.completion", choices: [], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
    });
  });
  return { server, release: () => release(), hits: () => hits };
}

const chat = (base, model = "load-model") => fetch(`${base}/v1/chat/completions`, {
  method: "POST",
  headers: { Authorization: `Bearer ${GW_KEY}`, "Content-Type": "application/json" },
  body: JSON.stringify({ model, messages: [{ role: "user", content: "hi" }] }),
});

test("load 1: concurrency shed is OFF by default (existing behavior preserved)", async (t) => {
  const gate = startGateUpstream();
  const upPort = await listen(gate.server);
  t.after(() => { gate.server.closeAllConnections?.(); gate.server.close?.(); });
  process.env.LOAD_UP_KEY = "dummy";
  const { base, mod } = await bootGateway(t, {
    routes: [{ id: "load-model", protocol: "openai-chat", provider: "loadprov", upstreamBaseURL: `http://127.0.0.1:${upPort}`, upstreamApiKeyEnv: "LOAD_UP_KEY" }],
  });
  assert.equal(mod.gatewayLoadSnapshot().maxConcurrent, null, "unset MAX_CONCURRENT_REQUESTS must mean no cap");
  assert.equal(mod.gatewayLoadSnapshot().saturated, false);
  // Two concurrent requests both reach the upstream (no shedding).
  const p1 = chat(base);
  const p2 = chat(base);
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(mod.gatewayLoadSnapshot().inFlight, 0, "inFlight tracking is inert when cap is unset");
  assert.equal(gate.hits(), 2, "both requests reached upstream");
  gate.release();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1.status, 200);
  assert.equal(r2.status, 200);
});

test("load 2: MAX_CONCURRENT_REQUESTS sheds excess with 503 + Retry-After and frees slots", async (t) => {
  const gate = startGateUpstream();
  const upPort = await listen(gate.server);
  t.after(() => { gate.server.closeAllConnections?.(); gate.server.close?.(); });
  process.env.LOAD_UP_KEY = "dummy";
  const { base, mod } = await bootGateway(t, {
    routes: [{ id: "load-model", protocol: "openai-chat", provider: "loadprov", upstreamBaseURL: `http://127.0.0.1:${upPort}`, upstreamApiKeyEnv: "LOAD_UP_KEY" }],
    env: { MAX_CONCURRENT_REQUESTS: "1" },
  });
  assert.equal(mod.gatewayLoadSnapshot().maxConcurrent, 1);
  const p1 = chat(base);
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(mod.gatewayLoadSnapshot().inFlight, 1);
  assert.equal(mod.gatewayLoadSnapshot().saturated, true);
  // Readiness reports saturated (autoscaler stops sending new work here).
  const readyRes = await fetch(`${base}/health/ready`);
  assert.equal(readyRes.status, 503, "saturated instance must not report ready");
  const readyBody = await readyRes.json();
  assert.equal(readyBody.status, "saturated");
  assert.equal(readyBody.load.inFlight, 1);
  // Second concurrent request is shed fast, without touching upstream.
  const shed = await chat(base);
  assert.equal(shed.status, 503);
  assert.equal(shed.headers.get("retry-after"), "1");
  const shedBody = await shed.json();
  assert.equal(shedBody.error.type, "ServiceUnavailableError");
  assert.equal(gate.hits(), 1, "shed request never reached upstream");
  // Release: slot frees and the instance accepts work again.
  gate.release();
  assert.equal((await p1).status, 200);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(mod.gatewayLoadSnapshot().inFlight, 0, "slot must be released on finish");
  const after = await chat(base);
  assert.equal(after.status, 200, "instance accepts new work after draining");
});

test("load 3: /v1/models payload is stable across calls (cached, same contract)", async (t) => {
  process.env.LOAD_UP_KEY = "dummy";
  const { base } = await bootGateway(t, {
    routes: [
      { id: "load-model", protocol: "openai-chat", provider: "loadprov", upstreamBaseURL: "http://127.0.0.1:1", upstreamApiKeyEnv: "LOAD_UP_KEY" },
      { id: "load-model:free", protocol: "openai-chat", provider: "loadfree", upstreamBaseURL: "http://127.0.0.1:1", upstreamApiKeyEnv: "LOAD_UP_KEY", priority: 200 },
    ],
  });
  const h = { Authorization: `Bearer ${GW_KEY}` };
  const a = await (await fetch(`${base}/v1/models`, { headers: h })).json();
  const b = await (await fetch(`${base}/v1/models`, { headers: h })).json();
  assert.deepEqual(a, b, "cached payload must be identical");
  const ids = a.data.map((m) => m.id);
  assert.ok(ids.includes("load-model"), ":free suffix still stripped publicly");
  assert.ok(!ids.some((id) => id.endsWith(":free")), "no :free id leaks into the catalog");
});

test("load 4: upstream pool installs (or fails soft) without breaking fetch", async (t) => {
  const { mod } = await bootGateway(t, { routes: [] });
  assert.equal(typeof mod.UPSTREAM_POOL.installed, "boolean", "pool status is always reported");
  if (mod.UPSTREAM_POOL.installed) {
    assert.equal(mod.UPSTREAM_POOL.connections, 128);
  } else {
    // Fail-soft is acceptable (e.g. undici unavailable) — boot must not break.
    assert.ok(["disabled", "undici-shape", "undici-unavailable"].includes(mod.UPSTREAM_POOL.reason));
  }
});

test("cb 1: circuit-breaker read cache returns consistent state and sees local transitions", async () => {
  delete process.env.GATEWAY_METRICS_DATABASE_URL;
  const {
    getCircuitBreaker, isCircuitOpen, recordBreakerFailure, recordBreakerSuccess,
  } = await import(`./metrics-store.js?cb-cache=${Date.now()}`);
  const provider = "cache-provider";
  const model = "cache-model";
  // Cold read: closed. Second read hits the cache and must agree.
  assert.equal((await getCircuitBreaker(provider, model)).state, "closed");
  assert.equal((await getCircuitBreaker(provider, model)).state, "closed");
  assert.equal(await isCircuitOpen(provider, model), false);
  // Five failures open it; reads must immediately reflect the transition
  // (local overlay + cache are updated synchronously on write).
  for (let i = 0; i < 5; i += 1) await recordBreakerFailure(provider, model);
  assert.equal((await getCircuitBreaker(provider, model)).state, "open");
  assert.equal(await isCircuitOpen(provider, model), true);
  // Success closes it again, visible immediately.
  await recordBreakerSuccess(provider, model);
  assert.equal((await getCircuitBreaker(provider, model)).state, "closed");
  assert.equal((await getCircuitBreaker(provider, model)).failures, 0);
});
