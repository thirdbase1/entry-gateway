import { createHash } from "node:crypto";

// An operator-owned, nonsecret UUID identifies one configured provider route,
// not a public model alias. Its revision is bumped on upstream/account/model,
// credential binding, or request/cache-policy changes. Never hash URLs, API
// key values or environment variable names: those may identify private accounts.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SAFE_PUBLIC_NAME = /^[A-Za-z0-9._:/-]{1,256}$/;
const PROTOCOLS = new Set(["openai-chat", "openai-responses", "anthropic-messages", "gemini-generate"]);
const RATE_KEYS = ["input", "output", "cache_read", "cache_write", "cache_write_30m", "cache_write_12h", "cache_write_5m", "cache_write_1h"];
const CONTEXT_KEY = /^context_over_(\d+)k$/i;
const digest = (kind, value) => `gre1_${kind}_${createHash("sha256").update(JSON.stringify(["gateway-route-evidence-v1", kind, value])).digest("hex")}`;
const validRate = value => Number.isFinite(value) && value >= 0;
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);

export const ROUTE_EVIDENCE_HEADERS = ["x-gateway-route-identity", "x-gateway-route-revision", "x-gateway-tariff-identity"];

/** Snapshot the exact route set before dispatch; duplicate UUIDs (even a
 * disabled route's) are ambiguous and produce no evidence for either route. */
export function buildRouteEvidenceRegistry(routes) {
  const counts = new Map();
  for (const route of routes) {
    if (typeof route.evidenceRouteId === "string" && UUID.test(route.evidenceRouteId)) {
      counts.set(route.evidenceRouteId, (counts.get(route.evidenceRouteId) || 0) + 1);
    }
  }
  const registry = new Map();
  for (const route of routes) {
    const id = route.evidenceRouteId;
    if (route.enabled === false || counts.get(id) !== 1 ||
        !Number.isSafeInteger(route.evidenceRevision) || route.evidenceRevision < 1 ||
        !PROTOCOLS.has(route.protocol) ||
        typeof route.id !== "string" || !SAFE_PUBLIC_NAME.test(route.id) ||
        typeof route.provider !== "string" || !SAFE_PUBLIC_NAME.test(route.provider)) continue;
    const context = route.context_window ?? null;
    if (context !== null && (!Number.isSafeInteger(context) || context <= 0)) continue;
    const routeIdentity = digest("route", [id]);
    registry.set(route, {
      route_identity: routeIdentity,
      revision: digest("rev", [routeIdentity, route.evidenceRevision, route.id, route.provider, route.protocol, context]),
    });
  }
  return registry;
}

function rateFields(cost) {
  if (!object(cost)) return null;
  const rates = {};
  for (const name of RATE_KEYS) {
    if (cost[name] === undefined) continue;
    if (!validRate(cost[name])) return null;
    rates[name] = cost[name];
  }
  return rates;
}

/** Only effective numeric cost fields used by costOf participate in the
 * tariff fingerprint. Context tiers inherit the base; duplicate thresholds
 * with order-dependent semantics intentionally produce no evidence. */
export function routeEvidenceForTariff(identity, effectiveCost, billingMultiplier = 1) {
  if (!identity || !validRate(billingMultiplier)) return null;
  const base = rateFields(effectiveCost);
  if (!base || !["input", "output", "cache_read", "cache_write"].every(k => Object.hasOwn(base, k))) return null;
  const contexts = new Map();
  for (const key of Object.keys(effectiveCost)) {
    const match = CONTEXT_KEY.exec(key);
    if (!match) continue;
    const threshold = Number(match[1]) * 1000;
    const rates = rateFields(effectiveCost[key]);
    if (!Number.isSafeInteger(threshold) || contexts.has(threshold) || !rates) return null;
    contexts.set(threshold, rates);
  }
  const contextRates = [...contexts.entries()].sort(([a], [b]) => a - b);
  return {
    ...identity,
    tariff_identity: digest("tariff", [base, contextRates, billingMultiplier]),
  };
}

export function setRouteEvidenceHeaders(res, evidence) {
  if (!evidence) return;
  res.setHeader(ROUTE_EVIDENCE_HEADERS[0], evidence.route_identity);
  res.setHeader(ROUTE_EVIDENCE_HEADERS[1], evidence.revision);
  res.setHeader(ROUTE_EVIDENCE_HEADERS[2], evidence.tariff_identity);
}
