// Pure provider-usage observation. Missing TTL counters are not zero.
export const reportedTokenCount = value => Number.isSafeInteger(value) && value >= 0 ? value : undefined;
export function cacheWriteDetailTotal(details) {
  if (!details) return undefined;
  const values = Object.values(details);
  if (!values.every(value => reportedTokenCount(value) !== undefined)) return undefined;
  return reportedTokenCount(values.reduce((sum, n) => sum + n, 0));
}
export const matchingCacheWriteDetails = (details, total) =>
  details && cacheWriteDetailTotal(details) !== undefined && cacheWriteDetailTotal(details) === total ? details : undefined;

function ttlObservation(raw, fields) {
  if (raw === undefined) return null;
  const present = raw !== null && typeof raw === "object" && !Array.isArray(raw);
  const details = Object.fromEntries(fields.flatMap(([ttl, key]) => {
    const n = present ? reportedTokenCount(raw[key]) : undefined;
    return n === undefined ? [] : [[ttl, n]];
  }));
  const values = Object.values(details);
  const sum = cacheWriteDetailTotal(details);
  return {
    details: values.length === fields.length && sum !== undefined ? details : undefined,
    lowerBound: sum ?? Math.max(0, ...values),
    overflow: values.length > 0 && sum === undefined,
  };
}

// Different provider-compatible spellings may describe the same counter.
// Keep absence (null/undefined) compatible with sparse usage, but never
// select one of two disagreeing counts or silently discard a malformed alias.
function observeAggregateAliases(values) {
  const supplied = values.filter(value => value != null);
  const known = supplied.map(reportedTokenCount).filter(value => value !== undefined);
  const unverified = known.length !== supplied.length || new Set(known).size > 1;
  return { aggregate: unverified ? undefined : known[0], unverified,
    lowerBound: Math.max(0, ...known) };
}
export function observeCacheWrite(u, promptDetails) {
  const writes = observeAggregateAliases([u.cache_creation_input_tokens, u.cache_write_input_tokens,
    u.cache_write_tokens, promptDetails.cache_write_tokens, u.prompt_tokens_details?.cache_write_tokens,
    u.input_tokens_details?.cache_write_tokens]);
  const aggregate = writes.aggregate;
  const openai = ttlObservation(promptDetails.cache_write_tokens_details, [["30m", "ttl_30m_tokens"], ["12h", "ttl_12h_tokens"]]);
  const anthropic = ttlObservation(u.cache_creation ?? promptDetails.cache_creation, [["5m", "ephemeral_5m_input_tokens"], ["1h", "ephemeral_1h_input_tokens"]]);
  const observations = [openai, anthropic].filter(Boolean);
  // Two recognized TTL vocabularies may be aliases, not disjoint buckets.
  // Never add their counts or invent a lifetime split from two namespaces.
  const totals = observations.map(value => cacheWriteDetailTotal(value.details));
  const allComplete = totals.length > 0 && totals.every(total => total !== undefined);
  const inferredTotal = allComplete && totals.every(total => total === totals[0]) ? totals[0] : undefined;
  const lowerBound = Math.max(writes.lowerBound, ...observations.map(value => value.lowerBound));
  // Any positive count exceeding a declared aggregate is contradictory.
  // Do not price it or label it complete. A safe individual counter still
  // carries useful lower-bound diagnostics if adding counters overflowed.
  const unverified = writes.unverified || observations.some(value => value.overflow) ||
    (aggregate !== undefined && observations.some(value => value.lowerBound > aggregate)) ||
    (aggregate === undefined && inferredTotal === undefined && observations.length > 0);
  if (unverified) return { cacheWrite: 0, unverified: true, ...(lowerBound > 0 ? { lowerBound } : {}) };
  const cacheWrite = aggregate ?? inferredTotal ?? 0;
  const details = observations.length === 1 ? matchingCacheWriteDetails(observations[0].details, cacheWrite) : undefined;
  return { cacheWrite, ...(details ? { details } : {}) };
}

export const usageOf = x => {
  // Anthropic's streaming Messages API only reports cache_creation_input_tokens
  // and cache_read_input_tokens on the message_start event, and there they're
  // nested at message_start.message.usage -- NOT top-level x.usage like every
  // other event (message_delta) or non-streaming response. Without checking
  // x.message?.usage here, message_start's usage object was never found, so
  // every Claude cache_read/cache_write count was silently lost for ANY
  // streaming Claude call (confirmed 2026-08-18: claude-sonnet-4.5 showed
  // 30.5M input tokens but a flat 0 cache_read across all of it in
  // production /metrics, despite the app's own addCacheControl() correctly
  // requesting prompt caching on every request -- caching was genuinely
  // happening upstream, this gateway just never read the field reporting it).
  // Confirmed against Anthropic's docs: cache fields only ever appear on
  // message_start (streaming) or the single response.usage (non-streaming).
  const u = x?.usage || x?.response?.usage || x?.usageMetadata || x?.message?.usage;
  if (!u) return null;
  const promptDetails = u.prompt_tokens_details || u.input_tokens_details || {};
  const completionDetails = u.completion_tokens_details || u.output_tokens_details || {};
  // prompt_cache_hit_tokens/prompt_cache_miss_tokens is DeepSeek's own
  // field naming for the same concept (their OpenAI-compat endpoint
  // doesn't use cached_tokens) -- added 2026-08-17 alongside the
  // OpenAI-style fields already handled below, so any DeepSeek route
  // reports cache hits correctly too, not just OpenAI/Anthropic-shaped
  // ones.
  const read = observeAggregateAliases([u.cache_read_input_tokens, u.cache_read_tokens, u.cached_tokens,
    promptDetails.cached_tokens, u.prompt_tokens_details?.cached_tokens, u.input_tokens_details?.cached_tokens,
    u.cachedContentTokenCount, u.prompt_cache_hit_tokens]);
  const cacheRead = read.aggregate ?? 0;
  const write = observeCacheWrite(u, promptDetails);
  // A provider-compatible alias is evidence of the same meter, not a
  // priority order. Disagreeing/malformed aliases cannot establish a cost,
  // even if a later sparse stream event reports a plausible value.
  const input = observeAggregateAliases([u.prompt_tokens, u.input_tokens, u.promptTokenCount]);
  const output = observeAggregateAliases([u.completion_tokens, u.output_tokens, u.candidatesTokenCount]);
  const malformedInput = input.unverified || read.unverified || write.unverified;
  return {
    input: input.aggregate,
    output: output.aggregate,
    cache_read: cacheRead,
    cache_write: write.cacheWrite,
    ...(write.lowerBound ? { cache_write_lower_bound: write.lowerBound } : {}),
    ...(malformedInput ? { input_breakdown_unverified: true } : {}),
    ...(input.unverified ? { input_unverified: true } : {}),
    ...(output.unverified ? { output_unverified: true } : {}),
    ...(write.details ? { cache_write_details: write.details } : {}),
    reasoning: u.reasoning_tokens ?? completionDetails.reasoning_tokens ?? u.thoughtsTokenCount ?? 0
  };
};

// Merges usage across SSE events instead of last-non-null-wins. Anthropic's
// message_start (has real cache_read/cache_creation, only output_tokens=1)
// arrives BEFORE message_delta (cumulative output_tokens, but no cache
// fields at all -- see usageOf's comment above), so simply overwriting with
// the latest non-null usageOf() result clobbered message_start's real cache
// counts with message_delta's zeroed-out ones. Every field only grows or
// stays flat across one response's events, so taking the max per-field
// across coherent cumulative observations preserves the known meters without
// double-counting. A contradictory primary meter is sticky unknown instead.
export function mergeUsage(prev, next) {
  if (!next) return prev;
  if (!prev) return next;
  const cacheWrite = Math.max(prev.cache_write || 0, next.cache_write || 0);
  // Later sparse usage events do not erase a complete earlier breakdown.
  // Never combine different snapshots into invented lifetime counts.
  const details = matchingCacheWriteDetails(next.cache_write_details, cacheWrite) ?? matchingCacheWriteDetails(prev.cache_write_details, cacheWrite);
  const maxKnown = (a, b) => a === undefined ? b : b === undefined ? a : Math.max(a, b);
  return {
    input: prev.input_unverified || next.input_unverified ? undefined : maxKnown(prev.input, next.input),
    output: prev.output_unverified || next.output_unverified ? undefined : maxKnown(prev.output, next.output),
    cache_read: Math.max(prev.cache_read || 0, next.cache_read || 0),
    cache_write: cacheWrite,
    ...(prev.cache_write_lower_bound || next.cache_write_lower_bound ? { cache_write_lower_bound: Math.max(prev.cache_write_lower_bound || 0, next.cache_write_lower_bound || 0, cacheWrite) } : {}),
    ...(prev.input_breakdown_unverified || next.input_breakdown_unverified ? { input_breakdown_unverified: true } : {}),
    ...(prev.output_unverified || next.output_unverified ? { output_unverified: true } : {}),
    ...(prev.input_unverified || next.input_unverified ? { input_unverified: true } : {}),
    ...(details ? { cache_write_details: details } : {}),
    reasoning: Math.max(prev.reasoning || 0, next.reasoning || 0),
  };
}
