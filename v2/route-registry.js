import { buildRouteEvidenceRegistry } from "../route-evidence.js";
import { isNativeDecisionRoute } from "../decision-routes.js";

const PROTOCOLS = new Set(["openai-chat", "openai-responses", "anthropic-messages", "gemini-generate"]);
const FREE_SUFFIX = /:free$/i;
const EMPTY = Object.freeze([]);
export const publicModelId = model => typeof model === "string" ? model.replace(FREE_SUFFIX, "") : model;
export function aliasStrings(aliases) {
  const result = new Set();
  const values = Array.isArray(aliases) ? aliases : aliases && typeof aliases === "object" ? Object.keys(aliases) : [];
  for (const value of values) {
    if (typeof value !== "string") continue;
    const alias = publicModelId(value.trim());
    if (alias) result.add(alias);
  }
  return [...result];
}
function freezeTree(value) {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    Object.values(value).forEach(freezeTree);
    Object.freeze(value);
  }
  return value;
}
function isFree(route) {
  const cost = route.cost;
  return typeof (route.upstreamModel || route.id) === "string" && FREE_SUFFIX.test(route.upstreamModel || route.id)
    && cost && typeof cost === "object" && !Array.isArray(cost)
    && cost.input === 0 && cost.output === 0 && Object.values(cost).every(rate => rate === 0)
    && route.pricing_schedule === undefined
    && (route.billingMultiplier === undefined || (Number.isFinite(route.billingMultiplier) && route.billingMultiplier >= 0));
}
/** The caller supplies validated operator JSON, never a client override. It
 * remains local to the existing authenticated data plane. A snapshot is
 * immutable across config refresh; exact evidence travels with its routes. */
export function createRouteRegistry(configured, discovered = []) {
  const deduped = new Map();
  for (const raw of [...configured, ...discovered]) {
    if (!raw || typeof raw.id !== "string" || !raw.id || typeof raw.upstreamBaseURL !== "string" || !raw.upstreamBaseURL || !PROTOCOLS.has(raw.protocol)) continue;
    const route = structuredClone(raw);
    if (FREE_SUFFIX.test(route.id)) {
      route.upstreamModel ||= route.id;
      route.id = publicModelId(route.id);
    }
    if (!route.id || isNativeDecisionRoute(route, aliasStrings(route.aliases))) continue;
    // Distinct credentials remain separate candidates. A tuple avoids
    // delimiter collisions when a configured name/URL contains punctuation.
    const key = JSON.stringify([route.id, route.protocol, route.upstreamBaseURL, route.upstreamModel || route.id, route.upstreamApiKeyEnv || ""]);
    deduped.set(key, freezeTree(route));
  }
  const routes = Object.freeze([...deduped.values()]);
  const index = new Map();
  const freeIndex = new Map();
  const keyOf = (id, protocol) => JSON.stringify([id, protocol]);
  for (const route of routes) {
    if (route.enabled === false) continue;
    for (const id of new Set([route.id, ...aliasStrings(route.aliases)])) {
      const key = keyOf(id, route.protocol);
      if (!index.has(key)) index.set(key, []);
      index.get(key).push(route);
    }
  }
  for (const [key, chain] of index) {
    chain.sort((a,b) => (a.priority ?? 100) - (b.priority ?? 100));
    Object.freeze(chain);
    freeIndex.set(key, Object.freeze(chain.filter(isFree)));
  }
  const identities = buildRouteEvidenceRegistry(routes);
  // Do not expose the writable internal Map. Consumers only read the identity
  // attached to a route in this exact snapshot.
  return Object.freeze({ routes, evidence: Object.freeze({ get: route => identities.get(route) ? Object.freeze({...identities.get(route)}) : undefined }),
    select(requested, protocol) {
      const key = keyOf(publicModelId(requested), protocol);
      return ((typeof requested === "string" && FREE_SUFFIX.test(requested)) ? freeIndex : index).get(key) ?? EMPTY;
    },
  });
}
