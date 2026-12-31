// Staged control-plane proposal only. No secret lookup, I/O, or dispatch.
// Authentication, compare-and-swap and audit persistence are caller duties.
import { createHash } from "node:crypto";
import { PROVIDER_CAPABILITY_FEATURES, validateProviderCapabilityDeclaration } from "./provider-capability-declaration.js";

const READ = "provider-routes:read";
const WRITE = "provider-routes:write";
const PROTOCOLS = new Set(["openai-chat", "openai-responses", "anthropic-messages", "gemini-generate"]);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const routeUuid = v => typeof v === "string" && UUID.test(v);
const ID = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/;
const MAX_ROUTES = 256;
const MAX_COST = 100_000_000_000;
const integer = (v, min, max) => Number.isSafeInteger(v) && v >= min && v <= max;
const identifier = v => typeof v === "string" && ID.test(v);
const hasScope = (principal, scope) => principal?.authenticated === true &&
  identifier(principal.actorId) && Array.isArray(principal.scopes) && principal.scopes.includes(scope);
const denied = () => ({ ok: false, status: 403, code: "forbidden" });
const invalid = () => ({ ok: false, status: 400, code: "invalid_route_configuration" });
const exact = (v, fields) => v !== null && typeof v === "object" && !Array.isArray(v) &&
  (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null) &&
  Reflect.ownKeys(v).length === fields.length && fields.every(f =>
    Object.hasOwn(v, f) && Object.hasOwn(Object.getOwnPropertyDescriptor(v, f), "value"));
const validCost = cost => exact(cost, ["input", "output", "cacheRead", "cacheWrite"]) &&
  Object.values(cost).every(v => integer(v, 0, MAX_COST));
const validCaps = (caps, protocol, contextWindow) =>
  exact(caps, ["version", "adapterId", "maxOutputTokens", "cache", ...PROVIDER_CAPABILITY_FEATURES]) &&
  validateProviderCapabilityDeclaration(caps, protocol, contextWindow);
const copyCaps = cap => ({
  version: cap.version, adapterId: cap.adapterId, maxOutputTokens: cap.maxOutputTokens,
  ...Object.fromEntries(PROVIDER_CAPABILITY_FEATURES.map(k => [k, cap[k]])),
  cache: [...cap.cache].sort(),
});
const canonical = route => ({
  routeId: route.routeId, modelId: route.modelId, bindingId: route.bindingId, protocol: route.protocol,
  enabled: route.enabled, priority: route.priority, weight: route.weight,
  v2Capabilities: copyCaps(route.v2Capabilities),
  configuredRateMicroUsdPerMillion: {
    input: route.configuredRateMicroUsdPerMillion.input, output: route.configuredRateMicroUsdPerMillion.output,
    cacheRead: route.configuredRateMicroUsdPerMillion.cacheRead, cacheWrite: route.configuredRateMicroUsdPerMillion.cacheWrite,
  },
});
const ordered = routes => routes.map(canonical).sort((a,b) => a.routeId < b.routeId ? -1 : a.routeId > b.routeId ? 1 : 0);
const fingerprint = routes => createHash("sha256").update(JSON.stringify(routes)).digest("hex");

function validBinding(bindingId, binding) {
  return identifier(bindingId) && binding !== null && typeof binding === "object" &&
    identifier(binding.providerId) && PROTOCOLS.has(binding.protocol) &&
    Array.isArray(binding.approvedModels) && binding.approvedModels.length <= MAX_ROUTES &&
    binding.approvedModels.every(m => exact(m, ["modelId", "routeId", "revision"]) &&
      identifier(m.modelId) && !routeUuid(m.modelId.toLowerCase()) && !/:free$/i.test(m.modelId) && routeUuid(m.routeId) &&
      integer(m.revision, 1, Number.MAX_SAFE_INTEGER)) &&
    new Set(binding.approvedModels.map(m => m.modelId)).size === binding.approvedModels.length &&
    validCaps(binding.v2Capabilities, binding.protocol, binding.contextWindow) && validCost(binding.configuredRateMicroUsdPerMillion) &&
    typeof binding.ready === "boolean";
}
function validBindings(bindings) {
  if (!(bindings instanceof Map) || bindings.size > MAX_ROUTES ||
    ![...bindings].every(([id, binding]) => validBinding(id, binding))) return false;
  const routeIds = [...bindings.values()].flatMap(b => b.approvedModels.map(m => m.routeId));
  return routeIds.length <= MAX_ROUTES && new Set(routeIds).size === routeIds.length;
}
function bindingOptions(bindings) {
  return [...bindings].map(([bindingId, b]) => ({
    bindingId, providerId: b.providerId, protocol: b.protocol, ready: b.ready,
    approvedModels: b.approvedModels.map(({modelId, routeId, revision}) => ({modelId, routeId, revision})),
    contextWindow: b.contextWindow, v2Capabilities: copyCaps(b.v2Capabilities),
    configuredRateMicroUsdPerMillion: {
      input: b.configuredRateMicroUsdPerMillion.input, output: b.configuredRateMicroUsdPerMillion.output,
      cacheRead: b.configuredRateMicroUsdPerMillion.cacheRead, cacheWrite: b.configuredRateMicroUsdPerMillion.cacheWrite,
    }
  })).sort((a,b) => a.bindingId < b.bindingId ? -1 : a.bindingId > b.bindingId ? 1 : 0);
}

// A private registry supplied by deployment control plane. The opaque binding
// resolves to a single preapproved provider/endpoint/credential/protocol tuple;
// it is NEVER an environment-variable name from the browser. This module
// reads only declared metadata, not the endpoint or credential itself.
function routeValid(route, bindings, allowUnavailable) {
  if (!exact(route, ["routeId", "modelId", "bindingId", "protocol", "enabled",
    "priority", "weight", "v2Capabilities", "configuredRateMicroUsdPerMillion"]) ||
    !routeUuid(route.routeId) || !identifier(route.modelId) || !identifier(route.bindingId) ||
    /:free$/i.test(route.modelId) ||
    !PROTOCOLS.has(route.protocol) || typeof route.enabled !== "boolean" ||
    !integer(route.priority, 0, 1000) || !integer(route.weight, 1, 1000) ||
    !validCost(route.configuredRateMicroUsdPerMillion)) return false;
  const binding = bindings.get(route.bindingId);
  if (!validBinding(route.bindingId, binding) || binding.protocol !== route.protocol || !binding.approvedModels.some(m => m.modelId === route.modelId && m.routeId === route.routeId) ||
    (route.enabled && !allowUnavailable && binding.ready !== true) ||
    !validCaps(route.v2Capabilities, route.protocol, binding.contextWindow)) return false;
  // Claims must be a subset of the trusted provider profile. Configured rates
  // cannot be fabricated/downrated by a route editor; changing those requires
  // an independently approved pricing profile revision before proposing.
  const declared = route.v2Capabilities, approved = binding.v2Capabilities;
  if (declared.maxOutputTokens > approved.maxOutputTokens ||
    PROVIDER_CAPABILITY_FEATURES.some(k => declared[k] && !approved[k]) ||
    declared.cache.some(mode => !approved.cache.includes(mode))) return false;
  const rate = route.configuredRateMicroUsdPerMillion;
  if (Object.keys(rate).some(k => rate[k] !== binding.configuredRateMicroUsdPerMillion[k])) return false;
  return true;
}

function validRoutes(routes, bindings, allowUnavailable = false) {
  if (!Array.isArray(routes) || routes.length > MAX_ROUTES) return false;
  const ids = new Set();
  const tuples = new Set();
  for (const route of routes) {
    if (!routeValid(route, bindings, allowUnavailable) || ids.has(route.routeId)) return false;
    const tuple = JSON.stringify([route.modelId, route.protocol, route.bindingId]);
    if (tuples.has(tuple)) return false;
    ids.add(route.routeId); tuples.add(tuple);
  }
  return true;
}

/** Read-only redacted projection. principal is an authenticated server
 * object, never HTTP body input. Invalid authority state fails closed. */
export function readProviderRouteDraft({ principal, snapshot, bindings, bindingRevision }) {
  if (!hasScope(principal, READ)) return denied();
  if (!validBindings(bindings) || !integer(snapshot?.revision, 0, Number.MAX_SAFE_INTEGER) ||
    !integer(bindingRevision, 0, Number.MAX_SAFE_INTEGER) ||
    !validRoutes(snapshot.routes, bindings, true)) return { ok: false, status: 503, code: "invalid_authority_state" };
  return { ok: true, status: 200, revision: snapshot.revision, bindingRevision, bindings: bindingOptions(bindings), routes: ordered(snapshot.routes).map(r => ({
    ...r, providerId: bindings.get(r.bindingId).providerId, ready: bindings.get(r.bindingId).ready === true,
    routeRevision: bindings.get(r.bindingId).approvedModels.find(m => m.routeId === r.routeId).revision,
  })) };
}

/** Plan a full replacement, no side effects. A future transaction must
 * verify the same server-owned binding/catalog revision and route revision,
 * persist config + audit atomically, then publish an immutable snapshot. */
export function proposeProviderRouteDraft({ principal, snapshot, bindings, request, bindingRevision }) {
  if (!hasScope(principal, READ) || !hasScope(principal, WRITE)) return denied();
  if (!validBindings(bindings) || !integer(snapshot?.revision, 0, Number.MAX_SAFE_INTEGER - 1) ||
    !integer(bindingRevision, 0, Number.MAX_SAFE_INTEGER) ||
    !validRoutes(snapshot.routes, bindings, true)) return { ok: false, status: 503, code: "invalid_authority_state" };
  if (!exact(request, ["expectedRevision", "expectedBindingRevision", "routes"]) ||
    !integer(request.expectedRevision, 0, Number.MAX_SAFE_INTEGER) ||
    !integer(request.expectedBindingRevision, 0, Number.MAX_SAFE_INTEGER)) return invalid();
  if (request.expectedRevision !== snapshot.revision || request.expectedBindingRevision !== bindingRevision) {
    return { ok: false, status: 409, code: "stale_revision" };
  }
  if (!validRoutes(request.routes, bindings)) return invalid();
  const before = ordered(snapshot.routes);
  const after = ordered(request.routes);
  const beforeHash = fingerprint(before);
  const afterHash = fingerprint(after);
  if (beforeHash === afterHash) return { ok: true, status: 200, changed: false, revision: snapshot.revision };
  const old = new Map(before.map(r => [r.routeId, JSON.stringify(r)]));
  const next = new Map(after.map(r => [r.routeId, JSON.stringify(r)]));
  const changedRouteIds = [...new Set([...old.keys(), ...next.keys()])].filter(id => old.get(id) !== next.get(id)).sort();
  return {
    ok: true, status: 200, changed: true,
    // This is an internal transaction proposal, never the uncontrolled HTTP
    // response. No secrets, arbitrary headers or raw request in audit.
    expectedRevision: snapshot.revision, expectedBindingRevision: bindingRevision,
    snapshot: { revision: snapshot.revision + 1, routes: after },
    audit: { actorId: principal.actorId, action: "provider-routes.replace",
      beforeRevision: snapshot.revision, afterRevision: snapshot.revision + 1,
      bindingRevision, beforeHash, afterHash, changedRouteIds },
  };
}
