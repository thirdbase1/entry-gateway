// Registration + billing tests for the Marin (Fabric) DeepSeek V4.1 Flash
// 1214 route (providers/marin-deepseek.json).
//
// Source of truth: Marin's own docs, checked 2026-12-16:
//   - https://docs.marin.io/api/models.md  (model card: 1,048,576 context,
//     "Reasoning: optional; can be turned off", tools + structured output)
//   - https://docs.marin.io/api/pricing.md (FLAT prices, no peak/off-peak:
//     $0.0182 input / $0.0018 cache read / $0.0714 output per 1M tokens,
//     since 2026-12-15)
//   - https://docs.marin.io/api/behavior.md (reasoning_effort: "none" turns
//     reasoning off on models that allow it; chat_template_kwargs
//     {enable_thinking:false} is the other off switch)
// An earlier revision of this route used DeepSeek list prices + a peak/off-
// peak schedule; that was wrong for Marin (they bill flat, and at their own
// rates), so the route is now flat-priced with reasoning controls only.
//
// Same discipline as the rest of this repo: node:test + node:http only, no
// new dependencies.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { readFileSync } from "node:fs";
import { validateRoute } from "./config-validation.js";
import { reasoningMetadata, applyReasoningConfig } from "./reasoning.js";

process.env.MARIN_API_KEY = process.env.MARIN_API_KEY || "test-placeholder-not-a-real-key";
process.env.GATEWAY_API_KEYS = process.env.GATEWAY_API_KEYS || "marin-test-gateway-key";

const GW_KEY = process.env.GATEWAY_API_KEYS;
const raw = readFileSync(new URL("./providers/marin-deepseek.json", import.meta.url), "utf8");
const routes = JSON.parse(raw);
const route = routes[0];
const at = (iso) => Date.parse(iso);

// Fixed usage: 1M uncached input, 2M cached input, 0.5M output.
// Flat Marin rates: 1*0.0182 + 2*0.0018 + 0.5*0.0714 = 0.0182 + 0.0036 + 0.0357 = 0.0575
const USAGE = { input: 3_000_000, cache_read: 2_000_000, cache_write: 0, output: 500_000 };
const EXPECTED_USD = 0.0575;

test("marin registration: chat-only, flat Marin prices, flat (no schedule/peak), no literal secret", () => {
  assert.equal(routes.length, 1);
  assert.equal(route.protocol, "openai-chat");
  assert.equal(route.id, "deepseek-v4.1-flash-1214");
  assert.equal(route.upstreamModel, "deepseek-v4.1-flash-1214"); // Marin spelling, NOT Fireworks' deepseek-v4p1-*
  assert.equal(route.provider, "marin");
  assert.equal(route.upstreamBaseURL, "https://fabric.marin.io/v1");
  assert.equal(route.upstreamApiKeyEnv, "MARIN_API_KEY");
  assert.equal(route.context_window, 1048576);
  // Marin-published flat prices (docs.marin.io/api/pricing.md, since 2026-12-15).
  assert.deepEqual(route.cost, { input: 0.0182, output: 0.0714, cache_read: 0.0018 });
  // Marin bills flat: no time-tiered schedule on this route.
  assert.equal(route.pricing_schedule, undefined);
  assert.ok(!/fw_[A-Za-z0-9]{10,}|sk-[A-Za-z0-9]{10,}/.test(raw), "route JSON must reference the key by env-var name only");
  assert.deepEqual(validateRoute(route, 0), []);
});

test("marin reasoning: optional, openai_effort mapping, documented controls", () => {
  // Docs: "Reasoning: optional; can be turned off" and Chat Completions
  // accepts reasoning_effort ("none" turns reasoning off on models that allow
  // it). DeepSeek's model API documents reasoning_effort values low/high/max.
  const config = route.reasoning;
  assert.equal(config.supported, true);
  assert.deepEqual(config.efforts, ["none", "low", "high", "max"]);
  assert.equal(config.default_effort, "high");
  assert.deepEqual(config.mapping, { type: "openai_effort" });

  const meta = reasoningMetadata(route);
  assert.equal(meta.supported, true);
  assert.equal(meta.request_parameter, "reasoning_effort");
  assert.equal(meta.upstream_parameter, "reasoning_effort");

  // Supported efforts pass through; unsupported ones are stripped.
  assert.equal(applyReasoningConfig({ model: route.id, reasoning_effort: "max" }, route, "openai-chat").reasoning_effort, "max");
  assert.equal(applyReasoningConfig({ model: route.id, reasoning_effort: "none" }, route, "openai-chat").reasoning_effort, "none");
  const stripped = applyReasoningConfig({ model: route.id, reasoning_effort: "extreme" }, route, "openai-chat");
  assert.equal("reasoning_effort" in stripped, false);
});

test("costOf bills flat Marin rates regardless of time of day", async () => {
  process.env.VERCEL = "1"; // import server.js without app.listen()
  const { costOf } = await import("./server.js");
  for (const iso of ["2026-12-14T02:00:00Z", "2026-12-14T12:00:00Z", "2026-12-19T02:00:00Z"]) {
    const cost = costOf(route, USAGE, at(iso));
    assert.ok(Math.abs(cost - EXPECTED_USD) < 1e-9, `${iso}: expected ${EXPECTED_USD}, got ${cost}`);
  }
});

test("resolvedCostFor exposes the flat Marin rates", async () => {
  const { resolvedCostFor } = await import("./server.js");
  const cost = resolvedCostFor(route, at("2026-12-14T02:00:00Z"));
  assert.deepEqual(
    { input: cost.input, output: cost.output, cache_read: cost.cache_read },
    { input: 0.0182, output: 0.0714, cache_read: 0.0018 },
  );
});

function listen(server) {
  return new Promise((resolve) => server.listen(0, () => resolve(server.address().port)));
}

// Boots the real gateway app against a mock upstream that answers with fixed
// usage, so the HTTP path is exercised end to end without touching Marin.
// Uses a cache-busted import: server.js was already loaded by the costOf
// tests above (module cache), so a plain re-import would reuse the app whose
// ttlCache route snapshot still holds the env from first import.
async function bootWithMock(t) {
  const upstream = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        id: "chatcmpl-mock",
        object: "chat.completion",
        model: "deepseek-v4.1-flash-1214",
        choices: [{ index: 0, message: { role: "assistant", content: "Pong" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 37, completion_tokens: 21, total_tokens: 58 },
      }));
    });
  });
  const upstreamPort = await listen(upstream);
  t.after(() => upstream.close());

  process.env.VERCEL = "1";
  process.env.GATEWAY_API_KEYS = GW_KEY;
  process.env.MODEL_ROUTES_JSON = JSON.stringify([
    { ...route, upstreamBaseURL: `http://127.0.0.1:${upstreamPort}`, upstreamApiKeyEnv: "MARIN_API_KEY" },
  ]);
  delete process.env.EXTRA_MODEL_ROUTES_JSON_11;
  delete process.env.EXTRA_MODEL_ROUTES_JSON_12;
  delete process.env.GATEWAY_METRICS_DATABASE_URL; // in-memory metrics fallback
  const { default: app } = await import(`./server.js?marin-http-${Date.now()}`);
  const gw = http.createServer(app);
  const gwPort = await listen(gw);
  t.after(() => gw.close());
  return gwPort;
}

test("HTTP: /v1/models exposes flat cost + reasoning metadata; chat proxies through", async (t) => {
  const port = await bootWithMock(t);
  const base = `http://127.0.0.1:${port}`;

  const modelsRes = await fetch(`${base}/v1/models`, { headers: { Authorization: `Bearer ${GW_KEY}` } });
  assert.equal(modelsRes.status, 200);
  const models = await modelsRes.json();
  const entry = (models.data || []).find((m) => m.id === "deepseek-v4.1-flash-1214");
  assert.ok(entry, "marin model must appear in /v1/models");
  assert.equal(entry.context_window, 1048576);
  assert.deepEqual(
    { input: entry.cost.input, output: entry.cost.output, cache_read: entry.cost.cache_read },
    { input: 0.0182, output: 0.0714, cache_read: 0.0018 },
  );
  assert.equal(entry.pricing_tier, undefined, "flat-priced route exposes no time tier");
  assert.equal(entry.reasoning?.supported, true);
  assert.deepEqual(entry.reasoning?.efforts, ["none", "low", "high", "max"]);
  assert.equal(entry.reasoning_by_protocol?.["openai-chat"]?.supported, true);

  const chatRes = await fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${GW_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({ model: "deepseek-v4.1-flash-1214", messages: [{ role: "user", content: "Say pong" }], max_tokens: 50 }),
  });
  assert.equal(chatRes.status, 200);
  const chat = await chatRes.json();
  assert.equal(chat.choices[0].message.content, "Pong");
});
