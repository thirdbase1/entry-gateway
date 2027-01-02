// Dormant policy. No I/O, provider dispatch, charging, or live circuit writes.
const PROTOCOLS = new Set(["openai-chat", "openai-responses", "anthropic-messages", "gemini-generate"]);
const FAILURE_CLASSES = new Set(["provider_credit", "provider_auth", "rate_limit", "transient", "request_error", "cancelled", "unknown"]);
const LOCAL_EXCLUSIONS = new Set(["provider_availability", "provider_budget"]);
const HEALTH_FAILURES = new Set(["provider_credit", "provider_auth", "rate_limit", "transient"]);
const DEFAULTS = Object.freeze({
  transientThreshold: 3, transientCooldownMs: 30_000, rateCooldownMs: 15_000,
  creditCooldownMs: 300_000, authCooldownMs: 300_000, maxCooldownMs: 3_600_000,
  maxInFlight: 128,
});
const validId = value => typeof value === "string" && value.length > 0 && value.length <= 256;
const integer = (value, min = 0, max = Number.MAX_SAFE_INTEGER) => Number.isSafeInteger(value) && value >= min && value <= max;
const freeze = Object.freeze;

// Provider disposition is supplied by a trusted, protocol-specific adapter
// using verified structured error evidence. Never parse message strings or
// client-supplied classification. 401/403/402 can be request-specific.
export function classifyProviderOutcome({ origin, disposition, status, transport, retryAfterMs } = {}) {
  let kind = "unknown";
  if (origin === "client" || origin === "gateway_deadline") kind = "cancelled";
  else if (origin === "request_validation") kind = "request_error";
  else if (origin === "local_admission" && LOCAL_EXCLUSIONS.has(disposition)) kind = "local_excluded";
  else if (origin === "provider" && (status === undefined || integer(status, 200, 599))) {
    if (status !== undefined && status < 400) return freeze({ kind: "unknown" });
    if (disposition !== undefined) {
      kind = FAILURE_CLASSES.has(disposition) ? disposition : "unknown";
      // An explicit disposition is trusted provider evidence, but cannot
      // turn a clearly malformed request into a provider-health penalty.
      if ([400, 404, 409, 413, 415, 422].includes(status) && HEALTH_FAILURES.has(kind)) kind = "unknown";
    } else if (status === 429) kind = "rate_limit";
    else if (status === 408 || (status !== undefined && status >= 500)
      || (status === undefined && ["timeout", "network"].includes(transport))) kind = "transient";
    else if ([400, 404, 409, 413, 415, 422].includes(status)) kind = "request_error";
  }
  return freeze({ kind, ...(kind === "rate_limit" && integer(retryAfterMs) ? { retryAfterMs } : {}) });
}

export function createProviderHealthPolicy(options = {}) {
  if (!options || Object.keys(options).some(key => !Object.hasOwn(DEFAULTS, key))) throw new TypeError("Invalid health policy");
  const policy = { ...DEFAULTS, ...options };
  for (const key of Object.keys(DEFAULTS)) {
    const max = key === "maxInFlight" ? 1024 : key === "transientThreshold" ? 100 : 86_400_000;
    if (!integer(policy[key], 1, max)) throw new TypeError("Invalid health policy");
  }
  for (const key of ["transientCooldownMs", "rateCooldownMs", "creditCooldownMs", "authCooldownMs"]) {
    if (policy[key] > policy.maxCooldownMs) throw new TypeError("Cooldown exceeds policy bound");
  }
  return freeze(policy);
}

function healthState(value) {
  return freeze({ ...value, pending: freeze(value.pending) });
}

// Scope must be a trusted opaque exact route/credential generation identity,
// never only the logical model/provider label or a raw API key. Reset state
// on credential rotation; distinct credentials serving one model stay isolated.
export function createRouteHealth(routeKey, authorityId) {
  if (!validId(routeKey) || !validId(authorityId)) throw new TypeError("Invalid route authority");
  return healthState({ routeKey, authorityId, epoch: 0, nextSequence: 1, mode: "healthy",
    failures: 0, retryAtMs: null, pending: [] });
}

// The reducer operates on trusted state, but stale/corrupt persisted state
// must fail closed instead of issuing an invalid lease or throwing at its
// pending list. Validation establishes shape only, never admission authority.
function validHealthState(state) {
  if (!state || !validId(state.routeKey) || !validId(state.authorityId)
      || !integer(state.epoch) || !integer(state.nextSequence,1)
      || !integer(state.failures,0,99) || !Array.isArray(state.pending)
      || state.pending.length > 1024) return false;
  if (state.mode === "healthy") {
    if (state.retryAtMs !== null) return false;
  } else if (state.mode === "cooldown" || state.mode === "probing") {
    if (!integer(state.retryAtMs) || state.failures !== 0) return false;
  } else return false;
  if (state.mode === "probing" && state.pending.length !== 1) return false;
  const sequences = new Set();
  for (const lease of state.pending) {
    if (!lease || lease.routeKey !== state.routeKey || lease.authorityId !== state.authorityId
        || !integer(lease.sequence,1) || lease.sequence >= state.nextSequence || sequences.has(lease.sequence)
        || !integer(lease.epoch) || lease.epoch > state.epoch || typeof lease.probe !== "boolean"
        || lease.probe !== (state.mode === "probing")
        || (state.mode !== "cooldown" && lease.epoch !== state.epoch)
        // A normal cooldown retires the immediately previous generation.
        // At the exhausted epoch, cool() saturates instead of advancing;
        // retain definitive cleanup of that generation but never admit it.
        || (state.mode === "cooldown" && lease.epoch !== state.epoch - 1
          && !(state.epoch === Number.MAX_SAFE_INTEGER && lease.epoch === state.epoch))) return false;
    sequences.add(lease.sequence);
  }
  return true;
}

function eligibility(state, nowMs, policy) {
  if (!integer(nowMs) || !validHealthState(state)) return "unavailable";
  if (state.nextSequence >= Number.MAX_SAFE_INTEGER || state.epoch >= Number.MAX_SAFE_INTEGER) return "unavailable";
  if (state.mode === "healthy") return state.pending.length < policy.maxInFlight ? "normal" : "busy";
  if (state.mode === "probing") return "busy";
  if (state.mode === "cooldown" && integer(state.retryAtMs) && nowMs < state.retryAtMs) return "cooldown";
  // Time passing is not evidence that an old attempt has stopped. Do not
  // overlap the exclusive probe with any unsettled attempt.
  if (state.mode === "cooldown" && integer(state.retryAtMs)) return state.pending.length === 0 ? "probe" : "busy";
  return "unavailable";
}

// Selection is advisory; a caller must serialize claim/settle operations
// against the current exact route scope before dispatch and after cleanup.
export function claimProviderHealthAttempt(state, nowMs, policy, { probeAuthorized = false } = {}) {
  const admission = eligibility(state, nowMs, policy);
  if (admission !== "normal" && admission !== "probe") return freeze({ kind: "denied", reason: admission, state });
  const probe = admission === "probe";
  if (probe && probeAuthorized !== true) return freeze({ kind: "denied", reason: "probe_not_authorized", state });
  const epoch = state.epoch + (probe ? 1 : 0);
  const lease = freeze({ routeKey: state.routeKey, authorityId: state.authorityId, sequence: state.nextSequence, epoch, probe });
  const next = healthState({ ...state, epoch, nextSequence: state.nextSequence + 1,
    mode: probe ? "probing" : "healthy", pending: [...state.pending, lease] });
  return freeze({ kind: "claimed", state: next, lease });
}

function cooldownFor(kind, outcome, policy) {
  if (kind === "rate_limit") return Math.max(policy.rateCooldownMs, integer(outcome.retryAfterMs) ? outcome.retryAfterMs : 0);
  if (kind === "provider_credit") return policy.creditCooldownMs;
  if (kind === "provider_auth") return policy.authCooldownMs;
  return policy.transientCooldownMs;
}

function cool(state, nowMs, duration) {
  return healthState({ ...state, mode: "cooldown", epoch: Math.min(Number.MAX_SAFE_INTEGER, state.epoch + 1),
    failures: 0, retryAtMs: Math.min(Number.MAX_SAFE_INTEGER, nowMs + duration) });
}

// Requires exact lease and definitive cleanup. No wall-clock expiry releases
// unresolved work. A stale settlement merely removes its own pending lease;
// it cannot reopen or cool a more recent circuit generation.
export function settleProviderHealthAttempt(state, lease, outcome, nowMs, policy) {
  if (!validHealthState(state) || !lease || lease.routeKey !== state.routeKey || lease.authorityId !== state.authorityId || !integer(nowMs)
      || outcome?.attemptReleased !== true) return state;
  const found = state.pending.find(item => item.sequence === lease.sequence && item.epoch === lease.epoch && item.probe === lease.probe);
  if (!found) return state;
  const next = healthState({ ...state, pending: state.pending.filter(item => item !== found) });
  // Even a same-epoch pending lease in a saturated cooldown is retired:
  // the exhausted generation cannot advance, reopen or extend the circuit.
  if (lease.epoch !== state.epoch || state.mode === "cooldown") return next;
  const kind = outcome.kind;
  if (kind === "success") {
    return healthState({ ...next, mode: "healthy", failures: 0, retryAtMs: null });
  }
  if (kind === "local_excluded") {
    // A pre-admission SQL exclusion says nothing about provider health.
    // If probe selection raced with local admission, restore the already-due
    // cooldown without extending it or pretending a provider was tested.
    return lease.probe ? healthState({ ...next, mode: "cooldown" }) : next;
  }
  if (lease.probe) {
    // A user error or cancellation does not establish provider recovery;
    // release the probe only on cleanup, then delay another eligible probe.
    return cool(next, nowMs, cooldownFor(kind, outcome, policy));
  }
  if (!HEALTH_FAILURES.has(kind)) return next;
  if (kind === "transient" && next.failures + 1 < policy.transientThreshold) {
    return healthState({ ...next, failures: next.failures + 1 });
  }
  return cool(next, nowMs, cooldownFor(kind, outcome, policy));
}

const stop = (reason, response, status) => freeze({ kind: "stop", reason, response, ...(status === undefined ? {} : {status}) });
const MAX_ROUTES = 256;
const MAX_ATTEMPTS = 16;

// A normalized candidate represents an independently authorized compatible
// route for this resolved model/protocol. Budget/compatibility/free proofs
// are exact booleans from the caller, not inferred by this decision policy.
// The order is registry-ranked preference. No dispatch or charge occurs here.
export function decideProviderAttempt({ requestKey, snapshotId, modelId, protocol, freeOnly, nowMs, deadlineMs,
  maxAttempts, requestAuthorized, priorHistoryComplete, fallbackAllowed, clientConnected, downstream, toolEffects, candidates, history }, policy) {
  if (clientConnected !== true) return stop("client_disconnected_or_unknown", "close_only");
  if (downstream !== "uncommitted") return stop("downstream_committed_or_unknown", "close_only");
  if (toolEffects !== "none") return stop("tool_effects_present_or_unknown", "safe_error", 502);
  if (requestAuthorized !== true || priorHistoryComplete !== true || !validId(requestKey) || !validId(snapshotId) || !validId(modelId) || !PROTOCOLS.has(protocol) || typeof freeOnly !== "boolean"
    || !integer(nowMs) || !integer(deadlineMs) || !integer(maxAttempts, 1, MAX_ATTEMPTS)
    || !Array.isArray(candidates) || candidates.length > MAX_ROUTES || !Array.isArray(history) || history.length > MAX_ATTEMPTS)
    return stop("invalid_or_unverified_authority", "safe_error", 503);
  if (nowMs >= deadlineMs) return stop("deadline_exceeded", "safe_error", 504);
  if (history.length > 0 && fallbackAllowed !== true) return stop("fallback_not_authorized", "safe_error", 503);
  const byKey = new Map();
  for (const route of candidates) {
    if (!route || route.snapshotId !== snapshotId || !validId(route.routeKey) || byKey.has(route.routeKey)
      || !integer(route.routeRevision, 1) || !validId(route.routeAuthorityId)
      || !validHealthState(route.health) || route.health.routeKey !== route.routeKey || route.health.authorityId !== route.routeAuthorityId)
      return stop("invalid_route_snapshot", "safe_error", 503);
    byKey.set(route.routeKey, route);
  }
  const immutableIntent = route => route && route.modelId === modelId && route.protocol === protocol
    && (!freeOnly || route.configuredFree === true);
  const matchesIntent = route => immutableIntent(route) && route.eligible === true && route.budgetAuthorized === true;
  const attempted = new Set();
  const proofs = new Set();
  for (const prior of history) {
    if (!prior || !validId(prior.routeKey) || attempted.has(prior.routeKey)
      || prior.requestKey !== requestKey || prior.snapshotId !== snapshotId
      || prior.modelId !== modelId || prior.protocol !== protocol || prior.freeOnly !== freeOnly)
      return stop("invalid_attempt_history", "safe_error", 503);
    const historicalRoute = byKey.get(prior.routeKey);
    const localExcluded = prior.outcome === "local_excluded";
    if (!(localExcluded ? immutableIntent(historicalRoute) : matchesIntent(historicalRoute)) || prior.routeRevision !== historicalRoute.routeRevision
      || prior.routeAuthorityId !== historicalRoute.routeAuthorityId)
      return stop("invalid_attempt_history", "safe_error", 503);
    attempted.add(prior.routeKey);
    // A dispatch grant is a one-way boundary: even if an adapter reports
    // 402/429 or claims no charge afterward, this stage must not retry.
    // Require the durable pre-grant/no-dispatch receipt, not an error guess.
    if (prior.grantState !== "never_granted" || prior.dispatchState !== "verified_not_dispatched"
      || (localExcluded
        ? prior.dispatchProofKind !== "pre_admission_excluded" || !LOCAL_EXCLUSIONS.has(prior.localExclusionReason)
        : prior.dispatchProofKind !== "durable_no_dispatch" || prior.localExclusionReason !== undefined)
      || !validId(prior.dispatchProofId) || proofs.has(prior.dispatchProofId))
      return stop("previous_dispatch_unverified", "safe_error", 502);
    proofs.add(prior.dispatchProofId);
    // A non-billable retry is never inferred from a 429/timeout/status.
    // Exact prior admission release, no possible provider execution/charge,
    // and resolved downstream/tool integrity must all be verified.
    if (prior.attemptReleased !== true || prior.charge !== "verified_none"
      || prior.providerEffects !== "verified_none" || prior.downstream !== "uncommitted"
      || prior.toolEffects !== "none") return stop("previous_attempt_unresolved", "safe_error", 502);
    if (prior.outcome === "request_error") return stop("request_rejected", "preserve_request_error");
    if (!localExcluded && !HEALTH_FAILURES.has(prior.outcome)) return stop("non_retryable_outcome", "safe_error", 502);
  }
  if (attempted.size >= maxAttempts) return stop("attempt_budget_exhausted", "safe_error", 503);
  let eligible = 0;
  for (const route of candidates) {
    if (!matchesIntent(route)) continue;
    eligible++;
    if (attempted.has(route.routeKey)) continue;
    const admission = eligibility(route.health, nowMs, policy);
    if (admission === "normal" || (admission === "probe" && route.probeAuthorized === true)) {
      return freeze({ kind: "candidate", routeKey: route.routeKey, admission });
    }
  }
  return stop(eligible === 0 ? "no_eligible_routes" : "provider_routes_exhausted",
    "safe_error", 503);
}
