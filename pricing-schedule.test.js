// Tests for the time-tiered pricing engine (pricing-schedule.js).
//
// The scenario under test is DeepSeek's published peak/off-peak model
// (verified against api-docs.deepseek.com/quick_start/pricing, 2026-12-16):
// peak rates are 2x off-peak; peak windows are 01:00-04:00 and 06:00-10:00 UTC
// Monday-Friday (09:00-12:00 and 14:00-18:00 Asia/Shanghai), excluding Chinese
// public holidays; everything else (weekends included) is off-peak.
//
// Pure unit tests -- fixed instants, no server, no clock mocking. Instants
// below use 2026-12-14 (Monday) / 2026-12-19 (Saturday) so weekday logic is
// exercised against real calendar dates, never Date.now().
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  parseTimeToMinutes,
  isValidTimeZone,
  activeTierFor,
  applyTimeTier,
  tierNameOf,
  scheduleOfRoute,
  validatePricingSchedule,
} from "./pricing-schedule.js";

// DeepSeek V4 Flash peak rates (USD per 1M tokens), DeepSeek's own list.
const PEAK = { input: 0.3, output: 1.2, cache_read: 0.006 };
const OFF_PEAK = { input: 0.15, output: 0.6, cache_read: 0.003 };

// Base = peak rates; the weekday 01-04 + 06-10 UTC windows scale by 1.0
// (i.e. keep base), everything else scales by 0.5. Named so tests can assert
// WHICH tier matched, not just the resulting number.
const deepseekSchedule = {
  timezone: "UTC",
  tiers: [
    {
      name: "peak",
      days: [1, 2, 3, 4, 5],
      windows: [
        { start: "01:00", end: "04:00" },
        { start: "06:00", end: "10:00" },
      ],
      multiplier: 1,
    },
    { name: "off-peak", multiplier: 0.5, windows: [{ start: "00:00", end: "00:01" }] },
  ],
};
// Note: the off-peak tier above only "matches" at minute 00:00 by window;
// the tests below use the fallback form instead (no tier => base). To model
// DeepSeek faithfully WITHOUT a catch-all window hack, the schedule under
// test in most cases is the single-tier version (see scheduleWith()).
const scheduleWith = (windows, extra = {}) => ({
  timezone: "UTC",
  tiers: [{ name: "peak", days: [1, 2, 3, 4, 5], windows, multiplier: 1 }, { name: "off-peak", multiplier: 0.5, windows: [{ start: "00:00", end: "23:59" }] }],
  ...extra,
});

const at = (iso) => Date.parse(iso);

test("parseTimeToMinutes accepts HH:MM, rejects loose or out-of-range input", () => {
  assert.equal(parseTimeToMinutes("00:00"), 0);
  assert.equal(parseTimeToMinutes("01:00"), 60);
  assert.equal(parseTimeToMinutes("23:59"), 1439);
  assert.equal(parseTimeToMinutes("9:00"), null); // must be zero-padded
  assert.equal(parseTimeToMinutes("24:00"), null);
  assert.equal(parseTimeToMinutes("12:60"), null);
  assert.equal(parseTimeToMinutes(900), null);
  assert.equal(parseTimeToMinutes(undefined), null);
});

test("isValidTimeZone accepts UTC and IANA names, rejects junk", () => {
  assert.ok(isValidTimeZone("UTC"));
  assert.ok(isValidTimeZone("Asia/Shanghai"));
  assert.ok(isValidTimeZone("Africa/Lagos"));
  assert.ok(!isValidTimeZone("Mars/Olympus"));
  assert.ok(!isValidTimeZone(""));
  assert.ok(!isValidTimeZone(undefined));
});

test("peak windows match Mon-Fri 01:00-04:00 and 06:00-10:00 UTC (start inclusive, end exclusive)", () => {
  const s = scheduleWith([
    { start: "01:00", end: "04:00" },
    { start: "06:00", end: "10:00" },
  ]);
  // Monday 2026-12-14
  assert.equal(tierNameOf(activeTierFor(s, at("2026-12-14T01:00:00Z"))), "peak");
  assert.equal(tierNameOf(activeTierFor(s, at("2026-12-14T03:59:00Z"))), "peak");
  assert.equal(tierNameOf(activeTierFor(s, at("2026-12-14T04:00:00Z"))), "off-peak");
  assert.equal(tierNameOf(activeTierFor(s, at("2026-12-14T05:59:00Z"))), "off-peak");
  assert.equal(tierNameOf(activeTierFor(s, at("2026-12-14T06:00:00Z"))), "peak");
  assert.equal(tierNameOf(activeTierFor(s, at("2026-12-14T09:59:00Z"))), "peak");
  assert.equal(tierNameOf(activeTierFor(s, at("2026-12-14T10:00:00Z"))), "off-peak");
  assert.equal(tierNameOf(activeTierFor(s, at("2026-12-14T00:30:00Z"))), "off-peak");
});

test("weekends never match a Mon-Fri tier", () => {
  const s = scheduleWith([{ start: "01:00", end: "04:00" }]);
  // Saturday 2026-12-19 02:00 UTC would be peak on a weekday.
  assert.equal(tierNameOf(activeTierFor(s, at("2026-12-19T02:00:00Z"))), "off-peak");
  // Sunday 2026-12-20
  assert.equal(tierNameOf(activeTierFor(s, at("2026-12-20T02:00:00Z"))), "off-peak");
});

test("exclude_dates suspends a tier for that calendar date in the schedule timezone", () => {
  const s = {
    timezone: "UTC",
    tiers: [
      { name: "peak", days: [1, 2, 3, 4, 5], windows: [{ start: "01:00", end: "04:00" }], exclude_dates: ["2026-12-25"], multiplier: 1 },
      { name: "off-peak", windows: [{ start: "00:00", end: "23:59" }], multiplier: 0.5 },
    ],
  };
  // Friday 2026-12-25 02:00 UTC is inside the peak window but excluded (holiday).
  assert.equal(tierNameOf(activeTierFor(s, at("2026-12-25T02:00:00Z"))), "off-peak");
  // The Thursday before is unaffected.
  assert.equal(tierNameOf(activeTierFor(s, at("2026-12-24T02:00:00Z"))), "peak");
});

test("Asia/Shanghai schedule matches the same instants as the UTC one (09:00-12:00 / 14:00-18:00 Beijing)", () => {
  const s = {
    timezone: "Asia/Shanghai",
    tiers: [
      { name: "peak", days: [1, 2, 3, 4, 5], windows: [{ start: "09:00", end: "12:00" }, { start: "14:00", end: "18:00" }], multiplier: 1 },
      { name: "off-peak", windows: [{ start: "00:00", end: "23:59" }], multiplier: 0.5 },
    ],
  };
  assert.equal(tierNameOf(activeTierFor(s, at("2026-12-14T01:00:00Z"))), "peak"); // 09:00 Beijing Mon
  assert.equal(tierNameOf(activeTierFor(s, at("2026-12-14T04:00:00Z"))), "off-peak"); // 12:00 Beijing Mon
  assert.equal(tierNameOf(activeTierFor(s, at("2026-12-14T06:00:00Z"))), "peak"); // 14:00 Beijing Mon
  assert.equal(tierNameOf(activeTierFor(s, at("2026-12-14T10:00:00Z"))), "off-peak"); // 18:00 Beijing Mon
  // Beijing date rolls over before UTC: 2026-12-18T17:00Z is already Saturday
  // 2026-12-19 01:00 in Shanghai, so the weekday tier must NOT match even
  // though it is still Friday in UTC.
  assert.equal(tierNameOf(activeTierFor(s, at("2026-12-18T17:00:00Z"))), "off-peak");
});

test("windows crossing midnight match on both sides", () => {
  const s = {
    timezone: "UTC",
    tiers: [
      { name: "night", windows: [{ start: "22:00", end: "02:00" }], multiplier: 2 },
      { name: "day", windows: [{ start: "00:00", end: "23:59" }], multiplier: 1 },
    ],
  };
  assert.equal(tierNameOf(activeTierFor(s, at("2026-12-14T23:00:00Z"))), "night");
  assert.equal(tierNameOf(activeTierFor(s, at("2026-12-14T01:00:00Z"))), "night");
  assert.equal(tierNameOf(activeTierFor(s, at("2026-12-14T12:00:00Z"))), "day");
});

test("malformed schedules and tiers never throw and never match (fail-soft to base)", () => {
  assert.equal(activeTierFor(null, at("2026-12-14T02:00:00Z")), null);
  assert.equal(activeTierFor(undefined, at("2026-12-14T02:00:00Z")), null);
  assert.equal(activeTierFor({}, at("2026-12-14T02:00:00Z")), null);
  assert.equal(activeTierFor({ tiers: "nope" }, at("2026-12-14T02:00:00Z")), null);
  assert.equal(activeTierFor({ timezone: "Nope/Zone", tiers: [{ windows: [{ start: "00:00", end: "23:59" }], multiplier: 0.5 }] }, at("2026-12-14T02:00:00Z")), null);
  // Both multiplier AND rates => unusable tier, skipped.
  assert.equal(activeTierFor({ tiers: [{ windows: [{ start: "00:00", end: "23:59" }], multiplier: 0.5, rates: { input: 1 } }] }, at("2026-12-14T02:00:00Z")), null);
  // Malformed window bounds => unusable tier.
  assert.equal(activeTierFor({ tiers: [{ windows: [{ start: "9:00", end: "12:00" }], multiplier: 0.5 }] }, at("2026-12-14T10:00:00Z")), null);
  // A usable tier AFTER a malformed one still matches.
  const s = {
    tiers: [
      { name: "broken", windows: [{ start: "99:99", end: "12:00" }], multiplier: 9 },
      { name: "ok", windows: [{ start: "00:00", end: "23:59" }], multiplier: 0.5 },
    ],
  };
  assert.equal(tierNameOf(activeTierFor(s, at("2026-12-14T10:00:00Z"))), "ok");
});

test("applyTimeTier scales base rates and returns the tier name; no tier => original reference", () => {
  const cost = { ...PEAK, context_over_272k: { input: 0.6 } };
  const offPeak = applyTimeTier(cost, deepseekSchedule, at("2026-12-14T12:00:00Z")); // Mon 12:00 UTC = off-peak window? see below
  // deepseekSchedule's off-peak window is only 00:00-00:01, so 12:00 matches
  // NO tier => base rates, same reference. This pins the documented
  // "no schedule match => base" behavior (see the catch-all guidance in the
  // route JSON comments / README).
  assert.equal(offPeak.tierName, null);
  assert.equal(offPeak.cost, cost);

  const s = scheduleWith([{ start: "01:00", end: "04:00" }]);
  const peak = applyTimeTier(cost, s, at("2026-12-14T02:00:00Z"));
  assert.equal(peak.tierName, "peak");
  assert.deepEqual(
    { input: peak.cost.input, output: peak.cost.output, cache_read: peak.cost.cache_read },
    PEAK,
  );
  // Context band specified input only: scaled by the tier (1x here), and
  // gained NO cache_read from the band (tieredCost merge supplies base's).
  assert.equal(peak.cost.context_over_272k.input, 0.6);
  assert.equal(peak.cost.context_over_272k.cache_read, undefined);

  const off = applyTimeTier(cost, s, at("2026-12-14T12:00:00Z"));
  assert.equal(off.tierName, "off-peak");
  assert.deepEqual(
    { input: off.cost.input, output: off.cost.output, cache_read: off.cost.cache_read },
    OFF_PEAK,
  );
  assert.equal(off.cost.context_over_272k.input, 0.3); // 0.6 * 0.5
  // Input object untouched.
  assert.equal(cost.input, 0.3);
  assert.equal(cost.context_over_272k.input, 0.6);
});

test("applyTimeTier with absolute rates overrides only the specified fields", () => {
  const s = { timezone: "UTC", tiers: [{ name: "promo", windows: [{ start: "00:00", end: "23:59" }], rates: { input: 0.1 } }] };
  const { cost, tierName } = applyTimeTier({ ...PEAK }, s, at("2026-12-14T02:00:00Z"));
  assert.equal(tierName, "promo");
  assert.equal(cost.input, 0.1);
  assert.equal(cost.output, PEAK.output);
  assert.equal(cost.cache_read, PEAK.cache_read);
});

test("scheduleOfRoute prefers route-level, falls back to cost-nested", () => {
  const inner = { tiers: [{ windows: [{ start: "00:00", end: "01:00" }], multiplier: 2 }] };
  const outer = { tiers: [{ windows: [{ start: "00:00", end: "02:00" }], multiplier: 3 }] };
  assert.equal(scheduleOfRoute({ cost: { input: 1, pricing_schedule: inner } }), inner);
  assert.equal(scheduleOfRoute({ pricing_schedule: outer, cost: { input: 1, pricing_schedule: inner } }), outer);
  assert.equal(scheduleOfRoute({ cost: { input: 1 } }), null);
  assert.equal(scheduleOfRoute(null), null);
});

test("validatePricingSchedule accepts the DeepSeek-shaped schedule", () => {
  const s = {
    timezone: "Asia/Shanghai",
    tiers: [
      { name: "peak", days: [1, 2, 3, 4, 5], windows: [{ start: "09:00", end: "12:00" }, { start: "14:00", end: "18:00" }], multiplier: 1, exclude_dates: ["2026-10-01"] },
      { name: "off-peak", windows: [{ start: "00:00", end: "23:59" }], multiplier: 0.5 },
    ],
  };
  assert.deepEqual(validatePricingSchedule(s, "route[0].pricing_schedule"), []);
});

test("validatePricingSchedule flags every malformed shape with repo-style messages", () => {
  const bad = (s) => validatePricingSchedule(s, "route[0].pricing_schedule");
  assert.ok(bad(undefined).some((p) => p.includes("must be an object")));
  assert.ok(bad({ timezone: "Nope/Zone", tiers: [{ windows: [{ start: "00:00", end: "01:00" }], multiplier: 1 }] }).some((p) => p.includes('"timezone"')));
  assert.ok(bad({ tiers: [] }).some((p) => p.includes('"tiers" must be a non-empty array')));
  assert.ok(bad({ tiers: [{ windows: [{ start: "00:00", end: "01:00" }] }] }).some((p) => p.includes('one of "multiplier"')));
  assert.ok(bad({ tiers: [{ windows: [{ start: "00:00", end: "01:00" }], multiplier: 1, rates: { input: 1 } }] }).some((p) => p.includes("not both")));
  assert.ok(bad({ tiers: [{ windows: [{ start: "00:00", end: "01:00" }], multiplier: "0.5" }] }).some((p) => p.includes('"multiplier" must be a finite number')));
  assert.ok(bad({ tiers: [{ windows: [{ start: "00:00", end: "01:00" }], multiplier: 0 }] }).some((p) => p.includes('"multiplier" must be a finite number')));
  assert.ok(bad({ tiers: [{ windows: [{ start: "00:00", end: "01:00" }], rates: { bogus: 1 } }] }).some((p) => p.includes("not a known rate field")));
  assert.ok(bad({ tiers: [{ windows: [{ start: "00:00", end: "01:00" }], rates: {} }] }).some((p) => p.includes("at least one")));
  assert.ok(bad({ tiers: [{ windows: [{ start: "00:00", end: "01:00" }], rates: { input: -1 } }] }).some((p) => p.includes("rates.input must be")));
  assert.ok(bad({ tiers: [{ days: [1, 7], windows: [{ start: "00:00", end: "01:00" }], multiplier: 1 }] }).some((p) => p.includes('"days"')));
  assert.ok(bad({ tiers: [{ windows: [{ start: "9:00", end: "12:00" }], multiplier: 1 }] }).some((p) => p.includes('"start" must be "HH:MM"')));
  assert.ok(bad({ tiers: [{ windows: [{ start: "09:00", end: "09:00" }], multiplier: 1 }] }).some((p) => p.includes("must differ")));
  assert.ok(bad({ tiers: [{ windows: [{ start: "00:00", end: "01:00" }], multiplier: 1, exclude_dates: ["25-12-2026"] }] }).some((p) => p.includes("exclude_dates")));
  assert.ok(bad({ tiers: [{ windows: [{ start: "00:00", end: "01:00" }], multiplier: 1, typo_key: 1 }] }).some((p) => p.includes('unknown key "typo_key"')));
});
