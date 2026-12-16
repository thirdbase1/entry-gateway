// Registration + billing tests for the Marin (Fabric) DeepSeek V4.1 Flash
// 1214 route (providers/marin-deepseek.json) -- the first route to use
// time-tiered peak/off-peak pricing (pricing-schedule.js).
//
// Rates under test are SERVER-SIDE list rates for this model class (DeepSeek
// publishes off-peak at exactly 50% of peak: $0.15/$0.60/$0.003 off-peak,
// $0.30/$1.20/$0.006 peak per 1M tokens, verified against
// api-docs.deepseek.com/quick_start/pricing on 2026-12-16). Marin's own
// resale rates were not independently verifiable from here; if Marin bills
// differently, ONLY the `cost` block in the route JSON changes -- the
// schedule shape and engine stay the same. (The mock-upstream test below
// proves the gateway-side math; it does not call Marin.)
//
// Same discipline as the rest of this repo: node:test + node:http only, no
// new dependencies. The costOf checks import server.js with VERCEL=1 (no
// listen) against a dummy gateway key; the HTTP check boots the real app
// against a local mock upstream returning fixed usage.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { readFileSync } from "node:fs";
import { validateRoute } from "./config-validation.js";
import { nextPricingBoundaryMs, activeTierFor } from "./pricing-schedule.js";

process.env.MARIN_API_KEY = process.env.MARIN_API_KEY || "test-placeholder-not-a-real-key";
process.env.GATEWAY_API_KEYS = process.env.GATEWAY_API_KEYS || "marin-test-gateway-key";

const GW_KEY = process.env.GATEWAY_API_KEYS;
const raw = readFileSync(new URL("./providers/marin-deepseek.json", import.meta.url), "utf8");
const routes = JSON.parse(raw);
const route = routes[0];
const at = (iso) => Date.parse(iso);

// Fixed usage: 1M uncached input, 2M cached input, 0.5M output.
// Off-peak expected: 1*0.15 + 2*0.003 + 0.5*0.6 = 0.15 + 0.006 + 0.30 = 0.456
// Peak expected:     1*0.30 + 2*0.006 + 0.5*1.2 = 0.30 + 0.012 + 0.60 = 0.912
const USAGE = { input: 3_000_000, cache_read: 2_000_000, cache_write: 0, output: 500_000 };

test("marin registration: chat-only route, dotted upstream id kept verbatim, no literal secret", () => {
  assert.equal(routes.length, 1);
  assert.equal(route.protocol, "openai-chat");
  assert.equal(route.id, "deepseek-v4.1-flash-1214");
  assert.equal(route.upstreamModel, "deepseek-v4.1-flash-1214"); // Marin spelling, NOT Fireworks' deepseek-v4p1-*
  assert.equal(route.provider, "marin");
  assert.equal(route.upstreamBaseURL, "https://fabric.marin.io/v1");
  assert.equal(route.upstreamApiKeyEnv, "MARIN_API_KEY");
  assert.equal(route.context_window, 1048576);
  assert.deepEqual(route.cost, { input: 0.15, output: 0.6, cache_read: 0.003 });
  assert.ok(!/fw_[A-Za-z0-9]{10,}|sk-[A-Za-z0-9]{10,}/.test(raw), "route JSON must reference the key by env-var name only");
  assert.deepEqual(validateRoute(route, 0), []);
});

test("marin schedule: peak multiplier 2 on Mon-Fri 01:00-04:00 + 06:00-10:00 UTC", () => {
  assert.equal(route.pricing_schedule.timezone, "UTC");
  assert.equal(route.pricing_schedule.tiers.length, 1);
  assert.equal(route.pricing_schedule.tiers[0].name, "peak");
  assert.equal(route.pricing_schedule.tiers[0].multiplier, 2);
  assert.deepEqual(route.pricing_schedule.tiers[0].days, [1, 2, 3, 4, 5]);
  assert.deepEqual(route.pricing_schedule.tiers[0].windows, [
    { start: "01:00", end: "04:00" },
    { start: "06:00", end: "10:00" },
  ]);
  // Monday 2026-12-14 02:00 UTC is peak; 12:00 UTC and Saturday are base.
  assert.equal(activeTierFor(route.pricing_schedule, at("2026-12-14T02:00:00Z"))?.name, "peak");
  assert.equal(activeTierFor(route.pricing_schedule, at("2026-12-14T12:00:00Z")), null);
  assert.equal(activeTierFor(route.pricing_schedule, at("2026-12-19T02:00:00Z")), null); // Saturday
});

test("costOf bills peak at exactly 2x off-peak for identical usage", async () => {
  process.env.VERCEL = "1"; // import server.js without app.listen()
  const { costOf } = await import("./server.js");
  const peak = costOf(route, USAGE, at("2026-12-14T02:00:00Z")); // Mon 02:00 UTC
  const offPeak = costOf(route, USAGE, at("2026-12-14T12:00:00Z")); // Mon 12:00 UTC
  const weekend = costOf(route, USAGE, at("2026-12-19T02:00:00Z")); // Sat 02:00 UTC
  assert.ok(Math.abs(offPeak - 0.456) < 1e-9, `off-peak expected 0.456, got ${offPeak}`);
  assert.ok(Math.abs(peak - 0.912) < 1e-9, `peak expected 0.912, got ${peak}`);
  assert.ok(Math.abs(peak / offPeak - 2) < 1e-9, "peak/off-peak ratio must be exactly 2");
  assert.ok(Math.abs(weekend - offPeak) < 1e-9, "weekend must bill at off-peak base rates");
});

test("resolvedCostFor (/v1/models price) follows the schedule at the given instant", async () => {
  const { resolvedCostFor } = await import("./server.js");
  const peakCost = resolvedCostFor(route, at("2026-12-14T02:00:00Z"));
  const offCost = resolvedCostFor(route, at("2026-12-14T12:00:00Z"));
  assert.deepEqual(
    { input: peakCost.input, output: peakCost.output, cache_read: peakCost.cache_read },
    { input: 0.3, output: 1.2, cache_read: 0.006 },
  );
  assert.deepEqual(
    { input: offCost.input, output: offCost.output, cache_read: offCost.cache_read },
    { input: 0.15, output: 0.6, cache_read: 0.003 },
  );
});

test("nextPricingBoundaryMs lands on the next window edge", () => {
  const s = route.pricing_schedule;
  assert.equal(nextPricingBoundaryMs(s, at("2026-12-14T00:30:00Z")), at("2026-12-14T01:00:00Z"));
  assert.equal(nextPricingBoundaryMs(s, at("2026-12-14T02:00:00Z")), at("2026-12-14T04:00:00Z"));
  assert.equal(nextPricingBoundaryMs(s, at("2026-12-14T04:30:00Z")), at("2026-12-14T06:00:00Z"));
  assert.equal(nextPricingBoundaryMs(s, at("2026-12-14T12:00:00Z")), at("2026-12-15T01:00:00Z")); // Tue 01:00 UTC
});

function listen(server) {
  return new Promise((resolve) => server.listen(0, () => resolve(server.address().port)));
}

// Boots the real gateway app against a mock upstream that answers with fixed
// usage, so the HTTP path (proxy -> costOf -> log line) is exercised end to
// end without touching Marin.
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
  delete process.env.EXTRA_MODEL_ROUTES_JSON_13;
  delete process.env.GATEWAY_METRICS_DATABASE_URL; // in-memory metrics fallback
  const { default: app } = await import("./server.js");
  const gw = http.createServer(app);
  const gwPort = await listen(gw);
  t.after(() => gw.close());
  return gwPort;
}

test("HTTP: /v1/models exposes live cost + pricing_tier; chat proxies through", async (t) => {
  const port = await bootWithMock(t);
  const base = `http://127.0.0.1:${port}`;

  const modelsRes = await fetch(`${base}/v1/models`, { headers: { Authorization: `Bearer ${GW_KEY}` } });
  assert.equal(modelsRes.status, 200);
  const models = await modelsRes.json();
  const entry = (models.data || []).find((m) => m.id === "deepseek-v4.1-flash-1214");
  assert.ok(entry, "marin model must appear in /v1/models");
  assert.equal(entry.context_window, 1048576);
  assert.ok(entry.pricing_schedule && Array.isArray(entry.pricing_schedule.tiers), "schedule must be exposed");
  // pricing_tier is null (base) or "peak" depending on when the suite runs;
  // the exposed cost must agree with whichever regime is active.
  assert.ok(entry.pricing_tier === null || entry.pricing_tier === "peak");
  const expectedInput = entry.pricing_tier === "peak" ? 0.3 : 0.15;
  assert.equal(entry.cost.input, expectedInput);

  const chatRes = await fetch(`${base}/v1/chat/completions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${GW_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({ model: "deepseek-v4.1-flash-1214", messages: [{ role: "user", content: "Say pong" }], max_tokens: 50 }),
  });
  assert.equal(chatRes.status, 200);
  const chat = await chatRes.json();
  assert.equal(chat.choices[0].message.content, "Pong");
});
