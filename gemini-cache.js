// ─── Transparent Gemini explicit-context-cache manager ────────────────────────
//
// WHY THIS EXISTS: Google's Gemini API has two caching modes --
//   - Implicit caching: automatic, opportunistic, "no cost saving
//     guarantee" (Google's own words). It only helps if two requests
//     happen to share an identical prefix within Google's (undocumented,
//     short) TTL window. Fine for casual savings, useless as a target you
//     can actually hit and hold (e.g. "80%+ cache rate").
//   - Explicit caching: you create a `cachedContents` resource once
//     (pinning the model + systemInstruction), Google gives you back a
//     resource name, and every subsequent request that references that
//     name via `cachedContent` gets a *guaranteed* cache-read discount on
//     those tokens, for as long as the resource's TTL is kept alive.
//
// This module makes explicit caching automatic and transparent for every
// Gemini-protocol request the gateway proxies, with zero changes required
// on the calling app's side:
//   1. Every open-agents chat turn resends the SAME static system prompt
//      (CORE_SYSTEM_PROMPT + the Gemini family overlay) as
//      `systemInstruction` -- that's exactly the kind of large, byte-stable,
//      repeated-on-every-call content explicit caching exists for.
//   2. On each gemini-generate request, hash (model, systemInstruction) and
//      look up a previously-created cache for that exact pair.
//   3. If found and not expired: strip `systemInstruction` from the
//      outgoing body (it's already baked into the cache -- resending it
//      would just double the tokens billed) and set `cachedContent` to the
//      cache's resource name instead.
//   4. If not found (or expired): create it via Google's
//      `cachedContents.create`, remember the resource name (Postgres-
//      backed via metrics-store.js's shared gw_kv table, cross-instance-
//      consistent), and use it starting with THIS request.
//   5. Any failure here (network error, content below Google's per-model
//      minimum token count, database unavailable) must never break the
//      underlying chat request -- always fall back to sending
//      `systemInstruction` unmodified, which still gets Google's automatic
//      implicit caching for free.
//
// Google's per-model minimum cacheable token counts (from
// https://ai.google.dev/gemini-api/docs/caching, checked 2026-08-13):
//   Gemini 3.7/3.6/3.5 Flash, 3.1 Pro Preview -> 4,096 tokens
//   Gemini 2.5 Flash / Pro                    -> 2,048 tokens
// We don't have a tokenizer here, so a conservative ~3.2 chars/token
// estimate (English prose skews slightly more than 4 chars/token, but
// system prompts are dense with code/markdown, which tends toward fewer
// chars/token -- 3.2 keeps us safely under-caching rather than
// over-attempting and eating Google's 400 on every call) gates the attempt
// before we ever call Google; Google's own validation is the real
// backstop if this estimate is ever wrong.
import { kvGet, kvSet } from "./metrics-store.js";

const CHARS_PER_TOKEN_ESTIMATE = 3.2;
const MIN_TOKENS_BY_PREFIX = [
  [/^gemini-(3\.7|3\.6|3\.5)-flash/, 4096],
  [/^gemini-3\.1-pro/, 4096],
  [/^gemini-2\.5-(flash|pro)/, 2048],
];
const DEFAULT_MIN_TOKENS = 4096; // safe default for any Gemini model not in the table above

// Gemma is a separate model family. Gemini 4 models support implicit
// caching only (Google's current context-caching docs). Never attempt
// an explicit cachedContents create for those models.
const isImplicitOnlyModel = (model) => /^gemma-|^gemini-4(?:[.-]|$)/.test(model);
const CACHE_PREFLIGHT_MAX_MS = 15_000;
const MAX_LOCAL_CACHE_ENTRIES = 1024;
const isCachedContentName = (name) => typeof name === "string" && /^cachedContents\/[a-z0-9_-]+$/i.test(name);
const isUsableEntry = (entry) => entry && isCachedContentName(entry.name) &&
  Number.isFinite(entry.expiresAtMs) && entry.expiresAtMs > Date.now() + REFRESH_SAFETY_MARGIN_MS;

function minTokensFor(model) {
  for (const [re, min] of MIN_TOKENS_BY_PREFIX) if (re.test(model)) return min;
  return DEFAULT_MIN_TOKENS;
}

const TTL_SECONDS = 3600; // 1 hour -- refreshed automatically well before expiry
const REFRESH_SAFETY_MARGIN_MS = 5 * 60 * 1000; // recreate 5 min before Google would expire it
const PREFIX = "gw:gc:"; // namespaced alongside metrics-store.js's "gw:m:"

// Bounded single-instance fallback used when the Postgres KV is unavailable
// or a newly-created resource's persistence did not finish in budget.
const memCache = new Map(); // hash -> { name, expiresAtMs }

// Backed by the same Postgres-backed KV as metrics-store.js (migrated off
// Upstash Redis entirely 2026-08-27 -- see that file's top-of-file HISTORY
// note). kvGet/kvSet already never throw (fail open internally), but this
// module keeps its own memCache as an extra fallback layer since a
// caching miss here must NEVER break the underlying chat request -- it
// should just fall through to sending systemInstruction unmodified.
async function readCacheEntry(hash, signal) {
  try {
    const raw = await kvGet(`${PREFIX}${hash}`, { signal });
    if (raw) {
      const entry = JSON.parse(raw);
      if (isUsableEntry(entry)) return entry;
    }
  } catch (e) {
    console.error(JSON.stringify({ type: "gemini_cache_read_error", message: e.message }));
  }
  const local = memCache.get(hash);
  if (!isUsableEntry(local)) { memCache.delete(hash); return null; }
  return local;
}

async function writeCacheEntry(hash, entry, signal) {
  if (signal.aborted || !isUsableEntry(entry)) return;
  // Purge expired entries and bound unique credential/prompt combinations.
  for (const [key, value] of memCache) {
    if (!isUsableEntry(value)) memCache.delete(key);
  }
  memCache.delete(hash);
  memCache.set(hash, entry);
  if (memCache.size > MAX_LOCAL_CACHE_ENTRIES) memCache.delete(memCache.keys().next().value);
  try {
    const ttlSeconds = Math.floor((entry.expiresAtMs - Date.now()) / 1000);
    if (ttlSeconds > 0) await kvSet(`${PREFIX}${hash}`, JSON.stringify(entry), ttlSeconds, { signal });
  } catch (e) {
    if (!signal.aborted) console.error(JSON.stringify({ type: "gemini_cache_write_error", message: e.message }));
  }
}

async function sha256Hex(text) {
  const { createHash } = await import("crypto");
  return createHash("sha256").update(text).digest("hex");
}

/**
 * Returns a cachedContent resource name for (model, systemInstruction), or
 * null if caching isn't applicable/available for this call (caller must
 * fall back to sending systemInstruction as-is).
 */
export async function getOrCreateCachedContent({ model, systemInstruction, apiKey, signal, maxWaitMs = CACHE_PREFLIGHT_MAX_MS }) {
  if (!systemInstruction || isImplicitOnlyModel(model) || signal?.aborted || !Number.isFinite(maxWaitMs) || maxWaitMs < 1) return null;
  // One budget covers every optional operation (DB read, create, DB write),
  // and never extends the caller's per-attempt/shared deadline.
  const timeout = AbortSignal.timeout(Math.min(CACHE_PREFLIGHT_MAX_MS, Math.floor(maxWaitMs)));
  const cacheSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;

  const text = JSON.stringify(systemInstruction);
  const estimatedTokens = text.length / CHARS_PER_TOKEN_ESTIMATE;
  if (estimatedTokens < minTokensFor(model)) return null; // too small to be worth (or eligible for) explicit caching

  // A cachedContents resource belongs to the Google project/key that created
  // it. Scope the cache key to that credential using an opaque digest; never
  // store the credential or the digest on its own. A key rotation must not
  // reuse a stale resource from another account.
  const hash = await sha256Hex(`${await sha256Hex(apiKey)}:${model}:${text}`);
  if (cacheSignal.aborted) return null;
  const existing = await readCacheEntry(hash, cacheSignal);
  if (cacheSignal.aborted) return null;
  if (isUsableEntry(existing)) return existing.name;

  try {
    const createStartedAt = Date.now();
    const response = await fetch("https://generativelanguage.googleapis.com/v1beta/cachedContents", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
      body: JSON.stringify({
        model: `models/${model}`,
        systemInstruction,
        ttl: `${TTL_SECONDS}s`,
      }),
      signal: cacheSignal,
    });
    if (!response.ok) {
      const errText = await response.text().catch(() => "");
      console.error(JSON.stringify({ type: "gemini_cache_create_failed", model, status: response.status, error: errText.slice(0, 300) }));
      return null;
    }
    const body = await response.json();
    if (cacheSignal.aborted || !isCachedContentName(body?.name)) return null;
    // Google always supplies expireTime on a successful create. Use the
    // actual provider expiration and never extend our requested TTL.
    const providerExpiry = Date.parse(body.expireTime);
    if (!Number.isFinite(providerExpiry)) return null;
    const entry = { name: body.name, expiresAtMs: Math.min(providerExpiry, createStartedAt + TTL_SECONDS * 1000) };
    if (!isUsableEntry(entry)) return null;
    await writeCacheEntry(hash, entry, cacheSignal);
    // A KV write timeout needn't discard a valid newly-created resource,
    // but a caller cancellation never starts the generation attempt.
    return signal?.aborted ? null : entry.name;
  } catch (e) {
    if (!cacheSignal.aborted) console.error(JSON.stringify({ type: "gemini_cache_create_error", model, message: e.message }));
    return null;
  }
}
