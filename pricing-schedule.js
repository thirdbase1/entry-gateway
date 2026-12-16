// ─── Time-tiered pricing schedules (peak / off-peak) ─────────────────────────
// WHY THIS EXISTS: some upstreams price the SAME model differently by time of
// day. DeepSeek is the canonical case: off-peak rates run at exactly 50% of
// peak, peak is 01:00-04:00 and 06:00-10:00 UTC Monday-Friday (09:00-12:00 and
// 14:00-18:00 Beijing), weekends and Chinese public holidays are off-peak all
// day. Before this module the gateway had only ONE time-dependent pricing knob
// -- `billingMultiplier`, a static number in route JSON -- so a peak/off-peak
// route could only be priced correctly by an operator manually flipping env
// vars twice a day (and cache_read/cache_write would not follow the flip,
// because the multiplier is applied to the total AFTER the per-bucket rates).
//
// This module is the TIME sibling of the existing CONTEXT tiers
// (`cost.context_over_272k`, resolved in server.js's tieredCost()): a route
// may carry a `pricing_schedule` (on the route object, or nested under `cost`
// as `cost.pricing_schedule`) describing named tiers that match by weekday +
// local time-of-day in a chosen timezone, each tier scaling the base rates by
// `multiplier` or replacing them with absolute `rates`. Resolution order in
// costOf() is: base rates -> time tier -> context tier, so a context band
// (an absolute price for a large prompt) still wins over the time transform
// for the buckets it specifies. Routes without a schedule are completely
// unaffected and pay no per-request cost beyond one property check.
//
// FAIL-SOFT CONTRACT (mirrors config-validation.js's philosophy): validation
// reports every malformed schedule loudly at startup, but a malformed
// schedule at RUNTIME must never break billing -- activeTierFor() skips
// malformed tiers and returns null (base rates) for an unusable schedule or
// timezone. Wrong-but-running beats down.
//
// Zero dependencies, matching the rest of this repo. Timezone handling uses
// Intl.DateTimeFormat (full ICU is default in Node >= 20), so IANA zones
// (with DST) work without a tz database dependency.

export const RATE_KEYS = ["input", "output", "cache_read", "cache_write"];
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const SCHEDULE_KEYS = new Set(["timezone", "tiers"]);
const TIER_KEYS = new Set(["name", "days", "windows", "exclude_dates", "include_dates", "multiplier", "rates"]);

const isPlainObject = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
const isFiniteNumber = (v) => typeof v === "number" && Number.isFinite(v);

/** "HH:MM" (24h, zero-padded) -> minutes since midnight, or null if malformed. */
export function parseTimeToMinutes(value) {
  if (typeof value !== "string") return null;
  const m = TIME_RE.exec(value);
  if (!m) return null;
  return Number(m[1]) * 60 + Number(m[2]);
}

/** Strict "YYYY-MM-DD": format AND a real calendar date (rejects 2026-02-30). */
export function isRealDateString(value) {
  if (typeof value !== "string") return false;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!m) return false;
  const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

/** True iff `tz` is a timezone Intl accepts ("UTC" or any IANA name). */
export function isValidTimeZone(tz) {
  if (typeof tz !== "string" || tz.length === 0) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

// One formatter per timezone, cached for the process lifetime. The set of
// timezones is bounded by operator config (a handful), so this map cannot
// grow unboundedly in practice.
const formatterCache = new Map();
function formatterFor(tz) {
  let fmt = formatterCache.get(tz);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });
    formatterCache.set(tz, fmt);
  }
  return fmt;
}

/**
 * Calendar/clock fields of `nowMs` in `tz`: { date: "YYYY-MM-DD",
 * weekday: 0=Sunday..6=Saturday, minutes: minutes since local midnight }.
 * Weekday is derived from the zoned Y/M/D via Date.UTC so it is correct for
 * the zoned calendar date regardless of locale weekday naming.
 */
function zonedParts(tz, nowMs) {
  const parts = formatterFor(tz).formatToParts(new Date(nowMs));
  let year, month, day, hour, minute;
  for (const p of parts) {
    if (p.type === "year") year = Number(p.value);
    else if (p.type === "month") month = Number(p.value);
    else if (p.type === "day") day = Number(p.value);
    else if (p.type === "hour") hour = Number(p.value) % 24; // h23 quirk guard
    else if (p.type === "minute") minute = Number(p.value);
  }
  const pad = (n) => String(n).padStart(2, "0");
  return {
    date: `${year}-${pad(month)}-${pad(day)}`,
    weekday: new Date(Date.UTC(year, month - 1, day)).getUTCDay(),
    minutes: hour * 60 + minute,
  };
}

// ─── Built-in provider schedules ─────────────────────────────────────────────
// Official DeepSeek V4.1 Flash peak/off-peak pricing (api-docs.deepseek.com/
// quick_start/pricing, verified 2026-12-16). Peak hours are 01:00-04:00 and
// 06:00-10:00 UTC Mon-Fri (09:00-12:00 / 14:00-18:00 Asia/Shanghai); weekends
// and Chinese public holidays are off-peak all day. Off-peak is exactly 50%
// of peak. Official 2026 China holiday schedule (State Council notice): the
// dates below are weekday holidays; the six make-up working weekends stay at
// peak via exclude_dates on the weekend tier.
//
// The route JSON stays the SAME SHAPE as every other provider (no schedule
// field needed) -- the engine recognises this model and prices it with the
// official peak/off-peak schedule. Base `cost` on the route is the PEAK price
// (the safe/highest regime): any failure falls back to peak, never a silent
// discount.
const CN_HOLIDAYS_2026_WEEKDAYS = [
  "2026-01-01", "2026-01-02",
  "2026-02-16", "2026-02-17", "2026-02-18", "2026-02-19", "2026-02-20",
  "2026-04-06",
  "2026-05-01", "2026-05-04", "2026-05-05",
  "2026-06-19",
  "2026-09-25",
  "2026-10-01", "2026-10-02", "2026-10-05", "2026-10-06", "2026-10-07",
];
const CN_MAKEUP_WEEKENDS_2026 = ["2026-01-04", "2026-02-14", "2026-02-28", "2026-05-09", "2026-09-20", "2026-10-10"];

// Official DeepSeek V4.1 Flash off-peak rates (USD per 1M tokens) -- absolute
// numbers, NOT derived from the peak base by arithmetic.
const OFF_PEAK_RATES = { input: 0.15, output: 0.6, cache_read: 0.003 };

export const DEEPSEEK_PEAK_OFFPEAK_SCHEDULE = {
  timezone: "UTC",
  tiers: [
    {
      name: "off-peak-holiday",
      days: [1, 2, 3, 4, 5],
      include_dates: CN_HOLIDAYS_2026_WEEKDAYS,
      windows: [{ start: "00:00", end: "12:00" }, { start: "12:00", end: "00:00" }],
      rates: OFF_PEAK_RATES,
    },
    {
      name: "off-peak",
      windows: [
        { start: "00:00", end: "01:00" },
        { start: "04:00", end: "06:00" },
        { start: "10:00", end: "00:00" },
      ],
      rates: OFF_PEAK_RATES,
    },
    {
      name: "off-peak-weekend",
      days: [0, 6],
      exclude_dates: CN_MAKEUP_WEEKENDS_2026,
      windows: [{ start: "00:00", end: "12:00" }, { start: "12:00", end: "00:00" }],
      rates: OFF_PEAK_RATES,
    },
  ],
};

/** Model ids that carry the official DeepSeek peak/off-peak schedule. */
function isDeepSeekV41FlashRoute(route) {
  if (!route || typeof route !== "object") return false;
  const model = String(route.upstreamModel || route.id || "").toLowerCase();
  return model === "deepseek-v4.1-flash-1214" || model === "deepseek-v4.1-flash";
}

/** The schedule a route carries: explicit route-level, cost-nested, or built-in. */
export function scheduleOfRoute(route) {
  if (!route || typeof route !== "object") return null;
  if (route.pricing_schedule !== undefined) return route.pricing_schedule;
  if (isPlainObject(route.cost) && route.cost.pricing_schedule !== undefined) return route.cost.pricing_schedule;
  if (isDeepSeekV41FlashRoute(route)) return DEEPSEEK_PEAK_OFFPEAK_SCHEDULE;
  return null;
}

function tierIsUsable(tier) {
  if (!isPlainObject(tier)) return false;
  const hasMultiplier = tier.multiplier !== undefined;
  const hasRates = tier.rates !== undefined;
  if (hasMultiplier === hasRates) return false; // exactly one transform
  if (hasMultiplier && !(isFiniteNumber(tier.multiplier) && tier.multiplier > 0)) return false;
  if (hasRates) {
    if (!isPlainObject(tier.rates)) return false;
    if (!RATE_KEYS.some((k) => isFiniteNumber(tier.rates[k]) && tier.rates[k] >= 0)) return false;
  }
  if (tier.days !== undefined) {
    if (!Array.isArray(tier.days) || !tier.days.every((d) => Number.isInteger(d) && d >= 0 && d <= 6)) return false;
  }
  if (!Array.isArray(tier.windows) || tier.windows.length === 0) return false;
  for (const w of tier.windows) {
    if (!isPlainObject(w)) return false;
    const start = parseTimeToMinutes(w.start);
    const end = parseTimeToMinutes(w.end);
    if (start === null || end === null || start === end) return false;
  }
  if (tier.exclude_dates !== undefined) {
    if (!Array.isArray(tier.exclude_dates) || !tier.exclude_dates.every(isRealDateString)) return false;
  }
  if (tier.include_dates !== undefined) {
    if (!Array.isArray(tier.include_dates) || !tier.include_dates.every(isRealDateString)) return false;
  }
  return true;
}

function windowMatches(startMin, endMin, minutes) {
  if (endMin > startMin) return minutes >= startMin && minutes < endMin;
  // Window crosses midnight (e.g. 22:00-02:00): matches on either side.
  return minutes >= startMin || minutes < endMin;
}

/**
 * The first tier matching `nowMs`, or null (=> base rates). Tiers are tried
 * in array order; put the most specific first. A tier matches when: the
 * zoned weekday is in `days` (omitted = every day), the zoned date is not in
 * `exclude_dates`, and zoned minutes fall in one of `windows`. Malformed
 * schedules/tiers/timezones yield null/skip -- never a throw (see header).
 */
export function activeTierFor(schedule, nowMs = Date.now()) {
  if (!isPlainObject(schedule) || !Array.isArray(schedule.tiers) || schedule.tiers.length === 0) return null;
  const tz = schedule.timezone === undefined ? "UTC" : schedule.timezone;
  if (!isValidTimeZone(tz)) return null;
  let zoned;
  try {
    zoned = zonedParts(tz, nowMs);
  } catch {
    return null;
  }
  for (const tier of schedule.tiers) {
    if (!tierIsUsable(tier)) continue;
    // include_dates is an allowlist: when present the tier matches ONLY on
    // those dates; exclude_dates then suspends even an included date.
    if (Array.isArray(tier.include_dates) && !tier.include_dates.includes(zoned.date)) continue;
    if (tier.days !== undefined && !tier.days.includes(zoned.weekday)) continue;
    if (Array.isArray(tier.exclude_dates) && tier.exclude_dates.includes(zoned.date)) continue;
    for (const w of tier.windows) {
      if (windowMatches(parseTimeToMinutes(w.start), parseTimeToMinutes(w.end), zoned.minutes)) return tier;
    }
  }
  return null;
}

/** Display name for a tier: its `name`, or null for base/unnamed. */
export function tierNameOf(tier) {
  return tier && typeof tier.name === "string" && tier.name.length > 0 ? tier.name : null;
}

function applyTierToRates(rateFields, tier) {
  // Returns ONLY the rate fields this tier changes; the caller merges, so a
  // context band keeps its unspecified buckets from the (time-applied) base.
  const changed = {};
  if (tier.multiplier !== undefined) {
    for (const k of RATE_KEYS) {
      if (isFiniteNumber(rateFields[k])) changed[k] = rateFields[k] * tier.multiplier;
    }
  } else {
    for (const k of RATE_KEYS) {
      if (isFiniteNumber(tier.rates[k]) && tier.rates[k] >= 0) changed[k] = tier.rates[k];
    }
  }
  return changed;
}

/**
 * Apply the active tier (at `nowMs`) to a route `cost` object. Returns
 * { cost, tierName }: `cost` is a NEW object with the tier applied to the
 * base rates and to each context_over_Nk band's own specified rates (so
 * tieredCost()'s merge -- {...timeAppliedBase, ...scaledBand} -- prices a
 * large prompt at scaled band rates, and a band that omits cache_read
 * inherits the time-applied base cache_read). With no active tier (or no
 * usable schedule) returns the ORIGINAL cost reference and tierName null --
 * callers may rely on reference equality to skip downstream re-resolution.
 * Never mutates the input.
 */
export function applyTimeTier(cost, schedule, nowMs = Date.now()) {
  if (!isPlainObject(cost)) return { cost, tierName: null };
  const tier = schedule ? activeTierFor(schedule, nowMs) : null;
  if (!tier) return { cost, tierName: null };
  const out = { ...cost, ...applyTierToRates(cost, tier) };
  for (const key of Object.keys(cost)) {
    if (!/^context_over_\d+k$/i.test(key)) continue;
    const band = cost[key];
    if (!isPlainObject(band)) continue;
    out[key] = { ...band, ...applyTierToRates(band, tier) };
  }
  return { cost: out, tierName: tierNameOf(tier) };
}

/**
 * Next instant (ms) at which the active tier for `schedule` can change,
 * strictly after `nowMs` -- the earliest future window start/end across all
 * tiers, scanning today + tomorrow in the schedule timezone (a boundary
 * further out than tomorrow cannot be the NEXT one). Returns null when the
 * schedule has no usable windows or the timezone is invalid; callers should
 * fall back to a short cap. Tiers are not weekday/date-filtered here: a
 * weekday-gated window still has a boundary on weekends, and expiring at it
 * merely costs one rebuild -- correctness (never serving a stale regime)
 * only needs the minimum over all windows.
 *
 * Offset math: for a target zoned date+time we need the UTC instant that
 * maps to it. Using two formatter probes (offset at now, offset at the
 * naive-UTC guess) converges for all real zones including DST transitions;
 * the result is then verified by converting back, so a pathological zone
 * degrades to the 60s cap instead of a wrong expiry.
 */
export function nextPricingBoundaryMs(schedule, nowMs = Date.now()) {
  if (!isPlainObject(schedule) || !Array.isArray(schedule.tiers) || schedule.tiers.length === 0) return null;
  const tz = schedule.timezone === undefined ? "UTC" : schedule.timezone;
  if (!isValidTimeZone(tz)) return null;
  const boundaries = [];
  for (const tier of schedule.tiers) {
    if (!isPlainObject(tier) || !Array.isArray(tier.windows)) continue;
    for (const w of tier.windows) {
      if (!isPlainObject(w)) continue;
      if (parseTimeToMinutes(w.start) === null || parseTimeToMinutes(w.end) === null) continue;
      boundaries.push(w.start, w.end);
    }
  }
  if (boundaries.length === 0) return null;

  const offsetAt = (utcMs) => {
    const parts = formatterFor(tz).formatToParts(new Date(utcMs));
    const f = {};
    for (const part of parts) f[part.type] = Number(part.value);
    return Date.UTC(f.year, f.month - 1, f.day, f.hour % 24, f.minute, f.second || 0) - Math.floor(utcMs / 1000) * 1000;
  };
  const zonedToUtc = (year, monthIdx, day, minutes) => {
    const naiveUtc = Date.UTC(year, monthIdx, day, Math.floor(minutes / 60), minutes % 60);
    let guess = naiveUtc - offsetAt(nowMs);
    guess = naiveUtc - offsetAt(guess);
    // Verify by converting back; if the guess does not land on the requested
    // local time (nonexistent local time during a DST spring-forward gap),
    // nudge forward in 30-minute steps -- the first valid instant at/after
    // the requested local time is the regime boundary clients care about.
    for (let step = 0; step < 6; step += 1) {
      const back = zonedParts(tz, guess);
      const wantMinutes = minutes;
      if (back.date === `${year}-${String(monthIdx + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}` && back.minutes === wantMinutes) return guess;
      if (back.minutes > wantMinutes && step > 0) return guess;
      guess += 30 * 60_000;
    }
    return guess;
  };

  const today = zonedParts(tz, nowMs);
  const [ty, tm, td] = today.date.split("-").map(Number);
  let best = null;
  for (const dayOffset of [0, 1]) {
    const base = new Date(Date.UTC(ty, tm - 1, td + dayOffset));
    const y = base.getUTCFullYear();
    const mo = base.getUTCMonth();
    const d = base.getUTCDate();
    for (const hhmm of boundaries) {
      const minutes = parseTimeToMinutes(hhmm);
      const candidate = zonedToUtc(y, mo, d, minutes);
      if (candidate > nowMs && (best === null || candidate < best)) best = candidate;
    }
  }
  return best;
}

/**
 * Startup validation for one pricing_schedule value (used by
 * config-validation.js). Returns human-readable problems in the repo's
 * `${where}: ...` style; empty = usable. Runtime safety does NOT depend on
 * this (activeTierFor re-checks defensively) -- this exists so an operator
 * learns about a typo'd timezone or a "9:00" window from their deploy logs
 * instead of from a mispriced invoice.
 */
export function validatePricingSchedule(schedule, where) {
  const problems = [];
  if (!isPlainObject(schedule)) {
    return [`${where}: must be an object with "tiers" (and optional "timezone")`];
  }
  for (const key of Object.keys(schedule)) {
    if (!SCHEDULE_KEYS.has(key)) problems.push(`${where}: unknown key "${key}" (expected "timezone" and/or "tiers")`);
  }
  if (schedule.timezone !== undefined && !isValidTimeZone(schedule.timezone)) {
    problems.push(`${where}: "timezone" must be "UTC" or an IANA timezone name, got ${JSON.stringify(schedule.timezone)}`);
  }
  if (!Array.isArray(schedule.tiers) || schedule.tiers.length === 0) {
    problems.push(`${where}: "tiers" must be a non-empty array`);
    return problems;
  }
  schedule.tiers.forEach((tier, i) => {
    const at = `${where}.tiers[${i}]`;
    if (!isPlainObject(tier)) {
      problems.push(`${at}: must be an object`);
      return;
    }
    for (const key of Object.keys(tier)) {
      if (!TIER_KEYS.has(key)) problems.push(`${at}: unknown key "${key}" (expected one of ${[...TIER_KEYS].join(", ")})`);
    }
    if (tier.name !== undefined && !(typeof tier.name === "string" && tier.name.length > 0)) {
      problems.push(`${at}: "name" must be a non-empty string when present`);
    }
    const hasMultiplier = tier.multiplier !== undefined;
    const hasRates = tier.rates !== undefined;
    if (hasMultiplier && hasRates) problems.push(`${at}: set either "multiplier" or "rates", not both`);
    else if (!hasMultiplier && !hasRates) problems.push(`${at}: set one of "multiplier" (scale base rates) or "rates" (absolute per-1M overrides)`);
    if (hasMultiplier && !(isFiniteNumber(tier.multiplier) && tier.multiplier > 0)) {
      problems.push(`${at}: "multiplier" must be a finite number > 0, got ${JSON.stringify(tier.multiplier)}`);
    }
    if (hasRates) {
      if (!isPlainObject(tier.rates)) {
        problems.push(`${at}: "rates" must be an object of per-million-token rate overrides`);
      } else {
        let anyRate = false;
        for (const [k, v] of Object.entries(tier.rates)) {
          if (!RATE_KEYS.includes(k)) problems.push(`${at}: rates.${k} is not a known rate field (expected ${RATE_KEYS.join(", ")})`);
          else if (!isFiniteNumber(v) || v < 0) problems.push(`${at}: rates.${k} must be a finite number >= 0, got ${JSON.stringify(v)}`);
          else anyRate = true;
        }
        if (!anyRate) problems.push(`${at}: "rates" must set at least one of ${RATE_KEYS.join(", ")}`);
      }
    }
    if (tier.days !== undefined) {
      if (!Array.isArray(tier.days) || tier.days.length === 0 || !tier.days.every((d) => Number.isInteger(d) && d >= 0 && d <= 6)) {
        problems.push(`${at}: "days" must be a non-empty array of integers 0-6 (0=Sunday .. 6=Saturday, in the schedule timezone)`);
      }
    }
    if (!Array.isArray(tier.windows) || tier.windows.length === 0) {
      problems.push(`${at}: "windows" must be a non-empty array of {start, end} "HH:MM" windows`);
    } else {
      tier.windows.forEach((w, j) => {
        const wat = `${at}.windows[${j}]`;
        if (!isPlainObject(w)) {
          problems.push(`${wat}: must be an object like {"start":"09:00","end":"12:00"}`);
          return;
        }
        const start = parseTimeToMinutes(w.start);
        const end = parseTimeToMinutes(w.end);
        if (start === null) problems.push(`${wat}: "start" must be "HH:MM" 24h zero-padded, got ${JSON.stringify(w.start)}`);
        if (end === null) problems.push(`${wat}: "end" must be "HH:MM" 24h zero-padded, got ${JSON.stringify(w.end)}`);
        if (start !== null && end !== null && start === end) problems.push(`${wat}: "start" and "end" must differ (end is exclusive; end < start means the window crosses midnight)`);
      });
    }
    for (const field of ["exclude_dates", "include_dates"]) {
      if (tier[field] === undefined) continue;
      if (!Array.isArray(tier[field])) {
        problems.push(`${at}: "${field}" must be an array of "YYYY-MM-DD" dates`);
      } else {
        for (const d of tier[field]) {
          if (!isRealDateString(d)) {
            problems.push(`${at}: ${field} entries must be real "YYYY-MM-DD" calendar dates, got ${JSON.stringify(d)}`);
          }
        }
      }
    }
  });
  return problems;
}
