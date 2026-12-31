import { createRouteRegistry, publicModelId } from "./route-registry.js";
import { isNativeDecisionRoute } from "../decision-routes.js";
import { validatePricingSchedule } from "../pricing-schedule.js";
import { validateReasoningConfig } from "../reasoning.js";
import { validateProviderCapabilityDeclaration } from "./provider-capability-declaration.js";

const protocols = new Set(["openai-chat", "openai-responses", "anthropic-messages", "gemini-generate"]);
const authStyles = new Set(["bearer", "x-api-key", "x-goog-api-key"]);
const publicName = /^[A-Za-z0-9._:/-]{1,256}$/;
const routeIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const envName = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const rateKeys = new Set(["input", "output", "cache_read", "cache_write", "cache_write_30m", "cache_write_12h", "cache_write_5m", "cache_write_1h"]);
const maxNanoUsd = 9223372036854775807n;
const validNanoUsd = value => typeof value === "string" && /^(0|[1-9][0-9]{0,18})$/.test(value) && value.trim() === value && BigInt(value) <= maxNanoUsd;
const scopeKey = /^[A-Za-z0-9._:-]{1,128}$/;
const isRecord = value => value !== null && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype;
// Rates are USD per million tokens, not an integer ledger quote. Keep all
// components in a bounded nonnegative domain so both time and billing
// multiplication stay finite and positive values cannot underflow to zero.
const boundedAmount = (value, minPositive, max) => typeof value === "number" && Number.isFinite(value) &&
  (value === 0 || (value >= minPositive && value <= max));
const validRate = value => boundedAmount(value, 1e-9, 1_000_000);
const validMultiplier = value => boundedAmount(value, 1e-6, 1_000);
const integer = (value, min, max = Number.MAX_SAFE_INTEGER) => Number.isSafeInteger(value) && value >= min && value <= max;
const matches = (pattern, value) => typeof value === "string" && value.trim() === value && pattern.test(value);
const canonical = value => matches(publicName, value) && publicModelId(value) === value && !routeIdPattern.test(value.toLowerCase());
const exactString = value => typeof value === "string" && value.length > 0 && value.length <= 512 && value.trim() === value && !/[\u0000-\u001f\u007f]/.test(value);
const freeze = value => {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.values(value).forEach(freeze);
    Object.freeze(value);
  }
  return value;
};
function refuse(at, reason) {
  // Do not include actual misconfigured values, provider URLs, credential
  // references or arbitrary operator keys in exceptions or logs.
  throw new TypeError(`logical model catalog ${at}: ${reason}`);
}
function shape(value, fields, at) {
  if (!isRecord(value) || Object.keys(value).some(key => !fields.includes(key))) refuse(at, "invalid object or unknown field");
}
function distinctStrings(value, check, at) {
  if (!Array.isArray(value) || value.length > 256 || value.some(v => !check(v)) || new Set(value).size !== value.length) refuse(at, "invalid or duplicate names");
  return value;
}
function validateBoundedSchedule(schedule, at) {
  if (validatePricingSchedule(schedule, at).length) refuse(at, "invalid pricing schedule");
  for (const tier of schedule.tiers) {
    if (tier.multiplier !== undefined && (!validMultiplier(tier.multiplier) || tier.multiplier === 0)) refuse(at, "time multiplier outside supported bounds");
    if (tier.rates !== undefined && Object.values(tier.rates).some(rate => !validRate(rate))) refuse(at, "time-tier rate outside supported bounds");
  }
}
function validateRates(cost, at) {
  if (!isRecord(cost) || !validRate(cost.input) || !validRate(cost.output)) refuse(at, "input and output rates must be explicit nonnegative numbers");
  const thresholds = new Set();
  for (const [key, rate] of Object.entries(cost)) {
    if (rateKeys.has(key)) {
      if (!validRate(rate)) refuse(at, "invalid rate");
    } else if (key === "pricing_schedule") {
      validateBoundedSchedule(rate, at);
    } else {
      const match = /^context_over_(\d+)k$/i.exec(key);
      const threshold = Number(match?.[1]) * 1000;
      if (!match || !integer(threshold, 1) || thresholds.has(threshold) || !isRecord(rate) || !Object.keys(rate).length || Object.entries(rate).some(([k, v]) => !rateKeys.has(k) || !validRate(v))) refuse(at, "invalid or duplicate context tier");
      thresholds.add(threshold);
    }
  }
}
function routingMetadata(raw, at) {
  const weight = raw.weight === undefined ? 1 : raw.weight;
  if (!integer(weight, 1, 1_000_000)) refuse(at, "invalid weight");
  const health = raw.health ?? null;
  if (raw.health !== undefined) {
    shape(health, ["circuitScope", "maxFailureCount", "cooldownMs"], `${at}.health`);
    if (!matches(scopeKey, health.circuitScope) ||
        (health.maxFailureCount !== undefined && !integer(health.maxFailureCount, 1, 1_000_000)) ||
        (health.cooldownMs !== undefined && !integer(health.cooldownMs, 1))) refuse(at, "invalid health policy");
  }
  const budget = raw.budget ?? null;
  if (raw.budget !== undefined) {
    shape(budget, ["scope", "maxAttemptCostNanoUsd", "maxConcurrent"], `${at}.budget`);
    if (!matches(scopeKey, budget.scope) ||
        (budget.maxAttemptCostNanoUsd !== undefined && !validNanoUsd(budget.maxAttemptCostNanoUsd)) ||
        (budget.maxConcurrent !== undefined && !integer(budget.maxConcurrent, 1))) refuse(at, "invalid budget policy");
  }
  return freeze(structuredClone({ weight, health, budget }));
}
function validateNativeRoute(raw, model, at) {
  shape(raw, ["routeId", "revision", "provider", "protocol", "upstreamBaseURL", "upstreamModel", "upstreamApiKeyEnv", "upstreamPath", "priority", "weight", "enabled", "health", "budget", "v2Capabilities", "context_window", "cost", "pricing_schedule", "reasoning", "timeoutMs", "maxBodyBytes", "billingMultiplier", "authStyle", "anthropicVersion"], at);
  if (!matches(routeIdPattern, raw.routeId) || !integer(raw.revision, 1)) refuse(at, "explicit route UUID and positive revision required");
  if (!matches(publicName, raw.provider) || !protocols.has(raw.protocol) || !exactString(raw.upstreamModel) || !matches(envName, raw.upstreamApiKeyEnv)) refuse(at, "invalid provider, native protocol, native model or credential reference");
  let url;
  try { if (!exactString(raw.upstreamBaseURL) || raw.upstreamBaseURL.includes("\\")) throw new Error(); url = new URL(raw.upstreamBaseURL); }
  catch { refuse(at, "invalid upstream URL"); }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) refuse(at, "expected HTTPS URL without credentials, query or fragment");
  if (raw.upstreamPath !== undefined && (!exactString(raw.upstreamPath) || !raw.upstreamPath.startsWith("/") || raw.upstreamPath.startsWith("//") || /[?#\\]/.test(raw.upstreamPath))) refuse(at, "invalid upstream path");
  if (raw.priority !== undefined && !integer(raw.priority, 0, 1_000_000)) refuse(at, "invalid priority");
  if (raw.enabled !== undefined && typeof raw.enabled !== "boolean") refuse(at, "enabled must be boolean");
  for (const field of ["context_window", "timeoutMs", "maxBodyBytes"]) if (raw[field] !== undefined && !integer(raw[field], 1)) refuse(at, `invalid ${field}`);
  if (raw.billingMultiplier !== undefined && !validMultiplier(raw.billingMultiplier)) refuse(at, "invalid billing multiplier");
  if (raw.authStyle !== undefined && !authStyles.has(raw.authStyle)) refuse(at, "invalid auth style");
  if (raw.anthropicVersion !== undefined && (!exactString(raw.anthropicVersion) || raw.protocol !== "anthropic-messages")) refuse(at, "invalid Anthropic version");
  validateRates(raw.cost, `${at}.cost`);
  if (raw.pricing_schedule !== undefined) validateBoundedSchedule(raw.pricing_schedule, at);
  if (raw.pricing_schedule !== undefined && Object.hasOwn(raw.cost, "pricing_schedule")) refuse(at, "ambiguous pricing schedule");
  let reasoningValid;
  try { reasoningValid = validateReasoningConfig(raw.reasoning, raw.protocol).length === 0; } catch { reasoningValid = false; }
  if (!reasoningValid) refuse(at, "invalid reasoning configuration");
  if (raw.v2Capabilities !== undefined && !validateProviderCapabilityDeclaration(raw.v2Capabilities, raw.protocol, raw.context_window)) refuse(at, "invalid native capability declaration");
  const metadata = routingMetadata(raw, at);
  const { routeId, revision, weight, health, budget, ...native } = structuredClone(raw);
  const route = { ...native, id: model.id, aliases: [...model.aliases], priority: raw.priority ?? 100, enabled: raw.enabled ?? true, evidenceRouteId: routeId, evidenceRevision: revision };
  if (isNativeDecisionRoute(route, route.aliases)) refuse(at, "decision routes are excluded from the language catalog");
  const defaultPath = {"openai-chat":"/chat/completions", "openai-responses":"/responses", "anthropic-messages":"/messages", "gemini-generate":"/models/{model}:{action}"}[route.protocol];
  return { route, metadata, nativeIdentity: JSON.stringify([route.protocol, url.href.replace(/\/$/, ""), route.upstreamPath ?? defaultPath, route.upstreamModel, route.upstreamApiKeyEnv]) };
}

/**
 * Dormant strict operator catalog (already parsed JSON). Model aliases are
 * public; route UUIDs refer to exact private provider bindings, never public
 * model ids. Static metadata is NOT evidence of health or available money.
 * No provider calls, credential lookup, route dispatch, or activation.
 */
export function parseLogicalModelCatalog(config) {
  shape(config, ["version", "models"], "root");
  if (config.version !== 1 || !Array.isArray(config.models) || config.models.length > 10_000) refuse("root", "expected version 1 and bounded models array");
  const models = new Set(), publicNames = new Map(), routeIds = new Set(), nativeIds = new Set(), metadataById = new Map(), routes = [];
  for (const [i, raw] of config.models.entries()) {
    const at = `models[${i}]`;
    shape(raw, ["id", "aliases", "routes"], at);
    if (!canonical(raw.id) || models.has(raw.id)) refuse(at, "invalid or duplicate logical model id");
    models.add(raw.id);
    const aliases = distinctStrings(raw.aliases === undefined ? [] : raw.aliases, canonical, `${at}.aliases`);
    if (aliases.includes(raw.id)) refuse(at, "alias duplicates canonical id");
    if (!Array.isArray(raw.routes) || raw.routes.length === 0 || raw.routes.length > 256) refuse(at, "expected nonempty bounded routes array");
    for (const [j, rawRoute] of raw.routes.entries()) {
      const routeAt = `${at}.routes[${j}]`;
      const { route, metadata, nativeIdentity } = validateNativeRoute(rawRoute, {id: raw.id, aliases}, routeAt);
      if (routeIds.has(route.evidenceRouteId) || nativeIds.has(nativeIdentity)) refuse(routeAt, "duplicate exact route identity");
      routeIds.add(route.evidenceRouteId); nativeIds.add(nativeIdentity);
      for (const name of [raw.id, ...aliases]) {
        const key = JSON.stringify([name, route.protocol]);
        if (publicNames.has(key) && publicNames.get(key) !== raw.id) refuse(routeAt, "ambiguous public alias within native protocol");
        publicNames.set(key, raw.id);
      }
      if (routes.length >= 10_000) refuse("root", "too many configured routes");
      metadataById.set(route.evidenceRouteId, metadata); routes.push(route);
    }
  }
  const registry = createRouteRegistry(routes);
  if (registry.routes.length !== routes.length) refuse("root", "registry dropped a configured route");
  const exact = new Map(registry.routes.map(r => [r.evidenceRouteId, r]));
  return Object.freeze({
    routes: registry.routes,
    select: registry.select,
    evidence: registry.evidence,
    // Internal exact inspection: disabled routes retain metadata but are not selected.
    getExactRoute: id => exact.get(id),
    getMetadata: route => exact.get(route?.evidenceRouteId) === route ? metadataById.get(route.evidenceRouteId) : undefined,
  });
}

/** Existing flat operator catalogs retain existing selection semantics. No
 * inferred health/budget/capability/weight, no migration of legacy identities.
 * This compatibility adapter is also dormant and reads no environment. */
export function catalogFromLegacyRoutes(configured, discovered = []) {
  if (!Array.isArray(configured) || !Array.isArray(discovered)) refuse("legacy", "expected route arrays");
  const normalize = route => route && typeof route === "object" ? { protocol: "openai-chat", priority: 100, enabled: true, ...route } : route;
  const registry = createRouteRegistry(configured.map(normalize), discovered.map(normalize));
  return Object.freeze({ routes: registry.routes, select: registry.select, evidence: registry.evidence, getExactRoute: () => undefined, getMetadata: () => undefined });
}
