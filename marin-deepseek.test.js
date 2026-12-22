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
// Pricing is fully ENV-DRIVEN: the route JSON itself carries the schedule
// (pricing_schedule with explicit absolute off-peak rates) over the peak
// `cost` base. The engine does NOT special-case model names -- any route
// without pricing_schedule bills flat at its `cost`; only the route that
// includes the schedule gets peak/off-peak switching. That is what lets
// e.g. deepseek-v4.1-flash-1017 stay flat while 1214 switches.
//
// Same discipline as the rest of this repo: node:test + node:http only, no
// new dependencies.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { readFileSync } from "node:fs";
import { validateRoute } from "./config-validation.js";
import { reasoningMetadata, applyReasoningConfig } from "./reasoning.js";

process.env.VERCEL = "1"; // import server.js without app.listen()
process.env.MARIN_API_KEY = process.env.MARIN_API_KEY || "test-placeholder-not-a-real-key";
process.env.GATEWAY_API_KEYS = process.env.GATEWAY_API_KEYS || "marin-test-gateway-key";

const GW_KEY = process.env.GATEWAY_API_KEYS;
const raw = readFileSync(new URL("./providers/marin-deepseek.json", import.meta.url), "utf8");
const routes = JSON.parse(raw);
const route = routes[0];
const at = (iso) => Date.parse(iso);

// Fixed usage: 1M uncached input, 2M cached input, 0.5M output.
// Peak:     1*0.30 + 2*0.006 + 0.5*1.20 = 0.30 + 0.012 + 0.60 = 0.912
// Off-peak: 1*0.15 + 2*0.003 + 0.5*0.60 = 0.15 + 0.006 + 0.30 = 0.456
const USAGE = { input: 3_000_000, cache_read: 2_000_000, cache_write: 0, output: 500_000 };
const EXPECTED_PEAK = 0.912;
const EXPECTED_OFF_PEAK = 0.456;

test("marin registration: chat-only, peak base cost, explicit env schedule, no literal secret", () => {
  assert.equal(routes.length, 1);
  assert.equal(route.protocol, "openai-chat");
  assert.equal(route.id, "deepseek-v4.1-flash-1214");
  assert.equal(route.upstreamModel, "deepseek-v4.1-flash-1214"); // Marin spelling, NOT Fireworks' deepseek-v4p1-*
  assert.equal(route.provider, "deepseek"); // provider label renamed from "marin" (endpoint unchanged)
  assert.equal(route.upstreamBaseURL, "https://fabric.marin.io/v1");
  assert.equal(route.upstreamApiKeyEnv, "MARIN_API_KEY");
  assert.equal(route.context_window, 1048576);
  // Official DeepSeek V4.1 Flash PEAK rates (base = safest regime).
  assert.deepEqual(route.cost, { input: 0.3, output: 1.2, cache_read: 0.006 });
  // The schedule lives in ENV JSON (route.pricing_schedule), explicit
  // absolute off-peak rates -- not model-name detection.
  assert.ok(route.pricing_schedule, "route must carry its schedule in env JSON");
  assert.equal(route.pricing_schedule.timezone, "UTC");
  assert.deepEqual(route.pricing_schedule.tiers.map((t) => t.name), ["off-peak-holiday", "off-peak", "off-peak-weekend"]);
  for (const tier of route.pricing_schedule.tiers) {
    assert.deepEqual(tier.rates, { input: 0.15, output: 0.6, cache_read: 0.003 });
    assert.equal(tier.multiplier, undefined);
  }
  assert.ok(!/fw_[A-Za-z0-9]{10,}|sk-[A-Za-z0-9]{10,}/.test(raw), "route JSON must reference the key by env-var name only");
  assert.deepEqual(validateRoute(route, 0), []);
});

test("env-driven switching: only routes that include pricing_schedule switch; siblings stay flat", async () => {
  const { costOf } = await import("./server.js");
  const flat1017 = {
    id: "deepseek-v4.1-flash-1017",
    protocol: "openai-chat",
    provider: "marin",
    upstreamModel: "deepseek-v4.1-flash-1017",
    cost: { input: 0.3, output: 1.2, cache_read: 0.006 },
  };
  const U = { input: 1_000_000, cache_read: 0, cache_write: 0, output: 1_000_000 };
  // 1017 has no pricing_schedule => flat at cost in every time window
  for (const iso of ["2026-12-14T02:00:00Z", "2026-12-14T12:00:00Z", "2026-12-19T02:00:00Z"]) {
    assert.ok(Math.abs(costOf(flat1017, U, at(iso)) - (0.3 + 1.2)) < 1e-9);
  }
  // 1214 from the route file DOES switch
  const peak = costOf(route, U, at("2026-12-14T02:00:00Z"));
  const off = costOf(route, U, at("2026-12-14T12:00:00Z"));
  assert.ok(Math.abs(peak - 1.5) < 1e-9, `peak 0.3+1.2 expected 1.5 got ${peak}`);
  assert.ok(Math.abs(off - 0.75) < 1e-9, `off-peak 0.15+0.6 expected 0.75 got ${off}`);
});

test("a route removed of its pricing_schedule goes flat without code change", async () => {
  const { costOf } = await import("./server.js");
  const { pricing_schedule: _drop, ...noScheduleRoute } = route;
  const U = { input: 1_000_000, cache_read: 0, cache_write: 0, output: 1_000_000 };
  for (const iso of ["2026-12-14T02:00:00Z", "2026-12-14T12:00:00Z"]) {
    assert.ok(Math.abs(costOf(noScheduleRoute, U, at(iso)) - 1.5) < 1e-9);
  }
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

test("costOf applies the official DeepSeek peak/off-peak schedule automatically", async () => {
  const { costOf } = await import("./server.js");
  const peak = costOf(route, USAGE, at("2026-12-14T02:00:00Z")); // Mon 02:00 UTC (peak)
  const offPeak = costOf(route, USAGE, at("2026-12-14T12:00:00Z")); // Mon 12:00 UTC (off-peak)
  const weekend = costOf(route, USAGE, at("2026-12-19T02:00:00Z")); // Sat (off-peak all day)
  assert.ok(Math.abs(peak - EXPECTED_PEAK) < 1e-9, `peak expected ${EXPECTED_PEAK}, got ${peak}`);
  assert.ok(Math.abs(offPeak - EXPECTED_OFF_PEAK) < 1e-9, `off-peak expected ${EXPECTED_OFF_PEAK}, got ${offPeak}`);
  assert.ok(Math.abs(peak / offPeak - 2) < 1e-9, "peak must be exactly 2x off-peak");
  assert.ok(Math.abs(weekend - EXPECTED_OFF_PEAK) < 1e-9, "weekend must be off-peak");
});

test("resolvedCostFor exposes the price in force now (peak vs off-peak)", async () => {
  const { resolvedCostFor } = await import("./server.js");
  const peak = resolvedCostFor(route, at("2026-12-14T02:00:00Z"));
  const off = resolvedCostFor(route, at("2026-12-14T12:00:00Z"));
  assert.deepEqual({ input: peak.input, output: peak.output, cache_read: peak.cache_read }, { input: 0.3, output: 1.2, cache_read: 0.006 });
  assert.deepEqual({ input: off.input, output: off.output, cache_read: off.cache_read }, { input: 0.15, output: 0.6, cache_read: 0.003 });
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

test("HTTP: /v1/models keeps the old payload shape (cost follows regime) + reasoning metadata + chat proxies through", async (t) => {
  const port = await bootWithMock(t);
  const base = `http://127.0.0.1:${port}`;

  const modelsRes = await fetch(`${base}/v1/models`, { headers: { Authorization: `Bearer ${GW_KEY}` } });
  assert.equal(modelsRes.status, 200);
  const models = await modelsRes.json();
  const entry = (models.data || []).find((m) => m.id === "deepseek-v4.1-flash-1214");
  assert.ok(entry, "marin model must appear in /v1/models");
  assert.equal(entry.context_window, 1048576);
  // Price in force now: peak base or the official off-peak rates.
  const liveInput = entry.cost.input;
  assert.ok(liveInput === 0.3 || liveInput === 0.15, `unexpected live input price ${liveInput}`);
  if (liveInput === 0.15) assert.deepEqual({ o: entry.cost.output, c: entry.cost.cache_read }, { o: 0.6, c: 0.003 });
  if (liveInput === 0.3) assert.deepEqual({ o: entry.cost.output, c: entry.cost.cache_read }, { o: 1.2, c: 0.006 });
  // Payload shape: no extra pricing_* keys added to /v1/models.
  assert.equal(entry.pricing_tier, undefined);
  assert.equal(entry.pricing_schedule, undefined);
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
