# Entry Gateway — Improvement Plan

## Highest priority

1. **Persist structured request logs**
   Write JSON Lines to a rotating file or database instead of relying only on stdout. Store request ID, timestamp, user/tenant label if supplied, provider, model, protocol, status, latency, time-to-first-token, input tokens, output tokens, cache tokens, billing multiplier, estimated cost, retry count, and error type.

2. **Improve streaming usage capture**
   Support provider-specific final usage events and OpenAI `stream_options.include_usage`. Keep `usage: null` when the upstream truly provides no usage; never estimate silently.

3. **Add a `/metrics` endpoint**
   Expose request totals, status classes, latency histograms, active requests, in-flight streams, provider errors, fallback count, tokens, and estimated spend. Protect it with the central key or a separate admin key.

4. **Add request cancellation propagation**
   Connect the client disconnect signal to an `AbortController` so abandoned streams stop consuming upstream tokens.

5. **Add circuit breakers**
   Temporarily remove a provider/model route after repeated 5xx, timeout, or 429 failures. Use cooldowns and half-open probes.

## Routing and compatibility

- Add native OpenAI Responses API support for providers/models that expose `/v1/responses`.
- Add provider-specific auth styles and headers from config.
- Add per-route retry policy with exponential backoff and jitter.
- Add configurable health checks for every provider.
- Add explicit model aliases and a route explanation endpoint for debugging.
- Add protocol validation so a model never falls back to a route with a different native protocol.
- Add configuration schema validation at startup with clear errors before listening.
- Add hot reload with atomic config replacement and rollback on invalid JSON.
- Add per-provider rate limits and concurrency controls rather than global caps.

## Cost and token accounting

- Add provider-specific rounding rules to match dashboards exactly.
- Add cached-read and cached-write pricing separately.
- Add reasoning-token fields when upstreams expose them.
- Add billing currency and provider invoice IDs where available.
- Add daily/monthly spend alarms.
- Add an option to reject requests when estimated spend exceeds a configured budget.
- Record whether cost is exact, provider-reported, or estimated.

## Security

- Hash gateway keys at rest and support key IDs, rotation, expiry, and revocation.
- Never echo upstream `Authorization`, `x-api-key`, or secret-bearing headers.
- Add request body size limits per route.
- Add SSRF protection for configured upstream URLs.
- Restrict discovery URLs to an allowlist.
- Add admin/read-only roles for metrics and configuration management.
- Add audit records for route changes and secret environment changes.
- Add optional IP/network allowlists for the gateway.

## Reliability and operations

- Add graceful shutdown: stop accepting requests, drain streams, then exit.
- Add readiness and liveness separation: `/health/live` and `/health/ready`.
- Add Docker healthcheck and non-root runtime user.
- Add structured log correlation with `x-gateway-request-id`.
- Add deployment version and git commit to `/health`.
- Add automated smoke tests for every configured route after deployment.
- Add load-test scripts that record token usage, not only status/latency/bytes.
- Add a test mode that uses mock upstreams so fallback and errors can be tested without spend.

## Findings from current tests

- OpenCode catalog contains `ling-3.0-flash-free`, but live inference returned `503 Endpoint is unavailable`; route health checks should detect and quarantine this.
- OpenCode MiMo streaming works reliably for short requests.
- OpenCode MiMo long non-stream requests can exceed a 120-second test window.
- Some streamed responses do not carry final usage metadata; the gateway correctly avoids fabricating cost.
- UniModel's dashboard applies a default 5x multiplier; billing multipliers must be route configuration, not hardcoded globally.
- Native forwarding works without payload translation for the tested OpenAI and Anthropic paths.
- 172-request, 8-worker soak test returned 100% HTTP 200 on working routes.

## Suggested next release

Implement persistent JSONL logs, `/metrics`, request cancellation, circuit breakers, config validation, OpenAI Responses support, and a token-aware load-test report before production deployment.

## 100-user burst findings

- Exact 100-user concurrent burst: 77 HTTP 200, 10 upstream Ling 502s, 13 client timeouts.
- MiMo: 40/40 successful under this burst.
- UniModel: 37/50 successful before the 45-second client limit; latency and timeouts show saturation.
- Ling: 0/10; upstream remained unavailable.
- The load script should be upgraded to capture parsed usage for every stream response and to distinguish gateway timeout, client timeout, upstream 429, and upstream 5xx as separate counters.
- Add queueing, per-provider concurrency, circuit breaking, and backpressure before attempting 100 production users.

## Public pricing and cache accounting

- Public pricing is provider-specific: do not label Zen Free routes as universal model pricing.
- Ling 3.0 Flash references currently disagree by provider: DeepInfra shows $0.06 input / $0.18 output / $0.012 cached; OpenRouter shows $0.021 input / $0.063 output.
- Xiaomi's official MiMo V2.5 page shows $0.14 uncached input / $0.0028 cache-hit input / $0.28 output.
- Usage normalization now keeps cache-read, cache-write, and reasoning tokens.
- The cache-aware cost formula separates uncached input from cached input. Add provider-specific cache-write semantics when a provider documents them.

## Lessons learned (2026-08-17)

- FreeModel API key rotated (`FREEMODEL_API_KEY`, Sensitive-type Vercel env var on this project). Sensitive vars are write-only once set -- `vercel env pull`/`ls` always shows `[SENSITIVE]`, never the real value. To rotate: `vercel env rm FREEMODEL_API_KEY production`, then pipe the new key into `vercel env add FREEMODEL_API_KEY production --sensitive`, then `vercel deploy --prod` (existing deployments keep the old value baked in until redeployed).
- Verified a rotated upstream key directly against the provider (e.g. `POST https://vip-sg.freemodel.dev/v1/chat/completions` with the new bearer token) before trusting it end-to-end through the gateway -- useful when the gateway's own client-facing `GATEWAY_API_KEY` is also Sensitive-type and thus unavailable locally to build a full round-trip test.
- Found and fixed stale "Pxxl" hosting references left over in rule.md, gateway.md, and README.md from before the Vercel migration -- when migrating hosting providers, grep every doc file in the repo for the old provider name, not just the deploy scripts/configs.

## 2026-08-18: Tiered context-length pricing was dead config, now wired up

Found while researching a competitor's caching architecture and cross-checking
OpenCode Zen's public pricing docs against our own route config: grok-4.5's
route already had a `context_over_200k` cost override sitting in its config,
but `costOf()` in server.js never read that key at all -- it only ever looked
at `r.cost.input/output/cache_read/cache_write` flat fields. That tier had
been silently inert since whenever it was added; every Grok request over
200K tokens was billed at the <=200K rate regardless of actual size.

Fix: generalized into `tieredCost(baseCost, totalInputTokens)` -- scans
`cost` for any `context_over_Nk` key, picks the highest threshold the
request's total input tokens (already includes cached tokens as a subset,
per every provider's usage schema) exceeds, and merges that tier's fields
over the base cost. Zero code change needed for future tiered models --
just add `context_over_Nk` to that model's `cost` object in the route JSON.

Added `context_over_272k` to gpt-5.6-sol/terra/luna (Sol/Terra confirmed via
opencode.ai/docs/zen; Luna inferred from the same 2x-input/1.5x-output ratio
Sol/Terra use between tiers -- not independently confirmed).

Also added a `gemini-`/`gemma-` prefix entry to
`CACHE_RATE_MULTIPLIERS_BY_PREFIX` (10% cache_read, 0% cache_write, matching
OpenCode Zen's published ratio) as a safety net -- did NOT touch the actual
gemini-* routes in the sensitive (write-only) env vars since their live
content can't be read back to verify before overwriting. The fallback only
applies when a route doesn't already have its own `cost.cache_read` set, so
it's safe regardless of what's actually configured there.

Lesson: when a route config has a field, grep the actual billing code to
confirm it's read, not just that it parses as valid JSON. Config and code
can silently drift apart.

## 2026-08-18: Cache observability added; prefix-optimization is a real, separate follow-up

External review (accurate) pointed out: the gateway correctly bills
whatever cache hits an upstream reports, but for OpenAI-compatible routes
(GPT-5.6 sol/terra/luna) it has no explicit cache-control/prefix-management
layer -- unlike Gemini, which has gemini-cache.js actively creating and
reusing a persistent cachedContents resource. GPT-5.6 caching is entirely
upstream-automatic; the gateway just forwards the request as-is and reads
whatever prompt_tokens_details.cached_tokens comes back.

Verdict after checking the actual code: correct. This was cache-price
*accounting*, not cache-hit *optimization* -- confirmed by re-reading
today's own tiered-pricing commit.

Shipped now (cheap, uses data already being collected, no new tracking):
- Per-request `cache: {inputTokens, cachedTokens, cacheWriteTokens,
  cacheRatio, cacheStatus}` on every request log line (server.js).
- `tokens.cacheHitRate` on every /metrics bucket (global/provider/model) --
  metrics-store.js already tracked cacheRead/input counters, this just
  exposes the ratio instead of making callers compute it themselves.
- `estimatedCacheSavingsUsd` per model in /metrics -- reuses
  cacheRateMultipliersFor so it can never drift from what costOf() actually
  billed.

NOT done (deliberately, needs its own dedicated investigation): actively
guaranteeing a maximally-reusable prompt prefix for OpenAI-compatible
routes. Checked entry-agents' prompt construction (buildSystemPrompt +
addCacheControl in packages/agent/open-agent.ts) -- system prompt is
static, dynamic content appended after, and addCacheControl only inserts
explicit cache_control breakpoints for Anthropic's protocol (correct,
since OpenAI's caching is automatic-only, no client-side control exists
to set). So there's no obvious client-side bug causing the low cache
ratio -- more likely causes are conversation length distribution
(automatic caching only pays off past ~1024 stable tokens and gets better
the longer a session runs) and normal churn from tool results/workspace
state changing the prefix. Worth measuring with the new per-request
cacheRatio field over a real traffic sample before deciding whether a
Gemini-style explicit layer is even justified for OpenAI-compat routes.

## 2026-08-18: Reverted FreeModel cc./api. fast-failover addition

Owner asked to revert the same-day FreeModel fast-failover route addition
(commits 0f1a5af + 8af0670) -- reverted via `git revert 8af0670 0f1a5af`
(commits c4c1a1a, addeaa7), pushed, redeployed. `/health` route count
back to 46 (pre-change baseline), confirmed live. No other changes in
this session were touched by the revert.

## 2026-08-19: prompt_cache_key for gpt-5.6 FreeModel routes (stable cache affinity)

Triggered by real production usage data from an 88-step gpt-5.6-luna
session: overall cache hit rate was ~80%, but several consecutive steps
showed ZERO cached tokens even though the immediately preceding step's
full context should have been a cache hit (e.g. step 6 cached 67,072 of
68,336 in; step 7's in only grew to 69,545 yet cached was 0 -- the whole
67K-token prefix that was cached one step earlier should still have
matched). Ruled out gateway-side load balancing first: `candidates()` is
deterministic (sorted by `priority`, same route picked every time absent
a circuit-breaker trip), so this isn't the gateway routing to different
endpoints.

Root cause: OpenAI's implicit/automatic prompt caching (used by
gpt-5.6-family models, no explicit cache_control needed) is best-effort
and depends on the request landing on the same backend machine that
already holds the KV cache for that prefix. OpenAI's own docs describe
`prompt_cache_key` (top-level Chat Completions param, common values are
session/user IDs) as the mechanism for pinning that -- and nothing in
the stack was ever sending it. Checked packages/agent/models.ts in
entry-agents: `attributionHeaders` only carries app name/url, no
session/chat id, so there was no existing identifier to forward even if
the gateway wanted to pass one through as-is.

Fix (server.js, `proxy()`): added `derivePromptCacheKey()`, which hashes
the first user-role message's content (sha1, first 500 chars, truncated
to 32 hex chars) as a synthetic session key -- stable across every step
of one session (that message never changes/moves once the session
starts) and differs across unrelated sessions. Injected into
`outgoingBody.prompt_cache_key` only when: protocol is `openai-chat`,
`route.provider === "freemodel"`, model id starts with `gpt-5.6`, and the
caller hasn't already set one. Deliberately NOT derived from the system
message -- that's byte-identical across every session of the same agent
type, so keying on it would've collapsed all concurrent unrelated
sessions onto one shard instead of giving each session its own affinity.
Deliberately scoped narrowly (freemodel + gpt-5.6-* only, not the whole
openai-chat protocol) since that protocol label is shared with Claude
routes proxied through a translation layer that may not tolerate an
OpenAI-specific field.

Verified: `node --check` clean, and locally simulated the hash function
against synthetic multi-step/multi-session message arrays to confirm the
key is stable within a session (including across a multimodal
content-array shape) and differs across sessions, plus null-safe when no
user message exists (falls back to sending nothing, not throwing).
Could not fire a real paid smoke-test call before shipping --
`GATEWAY_API_KEYS`/`FREEMODEL_API_KEY` are both Vercel "Sensitive" type
vars (write-only, unreadable via any API even to the project owner, same
limitation hit before -- see the 2026-08-18 gpt-5.6 pricing entry above).
Deployed via direct `vercel deploy --prod` (commit 9c17c91, dpl_9yPxuAk8);
health check 200. Follow-up: watch cache-hit-rate metrics and the
freemodel/gpt-5.6-* error rate over the next real traffic to confirm (a)
FreeModel's upstream tolerates the extra field with no new errors and
(b) the intermittent no-cache pattern actually goes away.

## 2026-08-19: /v1/models exposed raw cost, silently overcharging real credit balances on gpt-5.6-*

User did the manual math on the same usage-breakdown session used for
the prompt_cache_key fix above and got $0.75 (with the 0.1x cache
discount OpenAI publishes for gpt-5.6) vs the $2.43 the app actually
showed/charged -- a ~3.2x overcharge, matching almost exactly what full
undiscounted pricing on the same tokens would produce (~$2.46).

Traced it: costOf() in this file (real gateway-side billing) already
resolves CACHE_RATE_MULTIPLIERS_BY_PREFIX's fallback for gpt-5.6-*/
gemini-*/gemma-* routes lacking an explicit cost.cache_read (added
2026-08-17, see that entry above) -- but that resolution only happened
*inside* costOf(). The `/v1/models` endpoint returned `route.cost`
completely raw. entry-agents' own cost estimator
(apps/web/lib/models.ts estimateModelUsageCost) fetches this exact
endpoint as its ONLY pricing source, for both: (1) the UI's displayed
"Usage breakdown" popover, and (2) the REAL credit-ledger debit
(apps/web/app/workflows/chat-post-finish.ts, debitForModelUsage) --
there's no separate real-billing path on the app side, both read the
same catalog fetch. With cache_read undefined there, the estimator's
`costTier?.cache_read ?? inputPrice` fallback billed 100% of cached
tokens at the full input rate for real, out of users' actual account
balance -- not a cosmetic display bug.

Fix: added resolvedCostFor() in the /v1/models handler, reusing the same
cacheRateMultipliersFor() fallback costOf() already applies, so the
exposed catalog's cache_read/cache_write are never left undefined when
only the fallback multiplier (not an explicit rate) applies. Fixes both
the display and the real debit with one change since they share the
same source. Deployed commit 53af209, dpl (entry-gateway-5lvdxw844),
health check 200.

Scope/impact: this has been live (mis-billing) since 2026-08-17, when
the cache-discount fallback was added to costOf() but never mirrored
into /v1/models -- i.e. since that date, EVERY gpt-5.6-sol/terra/luna
request with a cache hit was overcharged, not just an edge case. Have
NOT reconciled historical ledger entries yet -- unlike the tiny 2-account
$15 case from 2026-08-18, this one likely spans many more real user
accounts and a ~2-day window; needs the owner's decision on whether/how
to look at scope and reconcile, same as the earlier "owner chose not to
auto-adjust" precedent but potentially much larger $ this time.

Also found (NOT fixed, separate follow-up): apps/web/lib/models.ts's
`resolveCostTier` hardcodes the literal key `context_over_200k` (built
for grok-4.5's threshold) instead of matching any `context_over_Nk` key
generically the way this gateway's own tieredCost() does. gpt-5.6-sol/
terra/luna's large-context tier lives under `context_over_272k`, so the
app-side estimator/debit currently never applies it at all -- it always
uses the base rate regardless of context size for those three models.
Direction of error is the opposite of the cache bug (undercharges large-
context gpt-5.6 requests, doesn't overcharge), and the hardcoded key
appears in several more files (admin-usage.ts, admin-user-detail.ts,
models-with-context.ts, settings/profile/page.tsx) -- a wider, separate
change, deliberately not bundled into this fix.

## Fixed 2026-08-20 — fallback loop didn't check res.headersSent before retrying

While grounding a Base44-agent-authored architecture-review doc against
the real code (entry-agents PR #8, docs/ENTRY_HARNESS_REVIEW.md), found a
real, reproducible reliability gap in `handle()`'s candidate-fallback
loop:

```js
for (let i = 0; i < available.length; i++) {
  try {
    await proxy(req, res, r, p, model, action, id, i > 0);
    return;
  } catch (e) {
    failures.push(`${provider}: ${e.message}`);
  }
}
if (!res.headersSent) res.status(502).json({ ... });
```

`res.headersSent` is only checked on the final failure response, never
before attempting the next candidate. `proxy()` calls
`res.status(response.status).set("x-gateway-request-id", id)` then copies
upstream headers via `res.setHeader(k, v)` before streaming the body. If
candidate #1 fails partway through an SSE stream (headers already sent,
some `res.write()` already flushed to the real client) and the loop falls
through to candidate #2, that `proxy()` call hits `res.setHeader()` on an
already-sent response -- Node throws `ERR_HTTP_HEADERS_SENT` synchronously.
That throw gets caught by `handle()`'s own try/catch and recorded as just
another failure; the loop keeps trying remaining candidates, each hitting
the same error, until candidates are exhausted. At that point
`res.headersSent` is `true` so the 502 branch is correctly skipped, but
`res.end()` is never called either -- net effect: the real end user's
connection is left half-written and never cleanly closed.

Fix shape (not yet implemented): guard the retry attempt itself, not just
the final failure response --

```js
for (let i = 0; i < available.length; i++) {
  if (res.headersSent) break; // a previous candidate already started
                               // streaming to the real client; fail
                               // closed instead of corrupting the stream
  try {
    await proxy(req, res, r, p, model, action, id, i > 0);
    return;
  } catch (e) {
    failures.push(`${provider}: ${e.message}`);
  }
}
if (!res.headersSent) res.status(502).json({ ... });
else res.end(); // close the half-written stream cleanly
```

Fixed same day: handle()'s loop now checks `res.headersSent` at the top
of each iteration and `break`s instead of attempting the next candidate;
falls through to `res.end()` (clean close) instead of a 502 when headers
were already sent. Added `fallback.test.js` (Node built-in `node:test`,
zero new deps) -- spins up two fake local upstreams, one that sends SSE
headers + a partial chunk then destroys the socket mid-stream, one
healthy. Confirmed the test fails against the pre-fix code (`providerB:
Cannot set headers after they are sent to the client`, connection hangs
forever past a 5s safety timeout) and passes against the fix (candidate
#2 receives zero requests, connection closes cleanly, client sees only
candidate #1's partial data). `npm test` now runs this suite.

## 2026-08-21: Smart routing for FreeModel models across two base URLs

Owner asked to wire both `https://api.freemodel.dev` and
`https://vip-sg.freemodel.dev` in with "smart routing" for gpt-5.6-sol/
terra/luna. No server.js code change needed -- `candidates()` already
sorts ascending by `priority` and `handle()`'s fallback loop already
tries each candidate until one succeeds; this only needed a route-config
change in `EXTRA_MODEL_ROUTES_JSON_3` (Vercel env var):

- Added `api.freemodel.dev/v1` as a priority-1 candidate for all three
  models (`timeoutMs: 5000` for fast failover).
- Kept the existing `vip-sg.freemodel.dev/v1` candidates as priority-100
  fallback, untouched.
- Dedup key in `routes()` includes `upstreamBaseURL`, so both candidates
  coexist correctly rather than clobbering each other (see the
  `upstreamApiKeyEnv`-in-dedup-key note earlier in this file for the same
  class of gotcha).

Verified live via direct probe: gpt-5.6-sol and gpt-5.6-terra both
return 200 through the new `api.freemodel.dev` candidate. gpt-5.6-luna
still fails on BOTH domains -- the error payloads carry the identical
upstream distributor-group/pool id either way, confirming the two
domains share the same backend pool for Luna specifically. So this
smart-routing change *does* add real redundancy for Sol/Terra, but
cannot route around Luna's current outage since there's no second
underlying pool to fail over to for that model.

Separately, this same edit also folded in the ling-3.0-flash-free fix
from earlier today (moved from the disconnected EXTRA_MODEL_ROUTES_JSON_4
slot into this live one) and deduped an accidental double gpt-5.6-luna
entry left over from an earlier pass.

## 2026-08-27: metrics-store.js Redis calls could hang or crash real requests

Found while checking runtime logs: Upstash rate-limited this project's
Redis instance (`UpstashError: Your database has been temporarily
rate-limited`). This exposed two real bugs in metrics-store.js, both
now fixed:

1. Every exported function did an unguarded `await redis.xxx()` /
   `await pipeline.exec()` with no try/catch. When Redis errored, that
   propagated straight up as a raw exception.
2. In `server.js`'s `handle()` fallback loop, the `isCircuitOpen()` call
   made *before* the `try { await proxy(...) }` block (used to skip
   already-open circuits when there are 2+ candidate routes) had nothing
   to catch it -- an uncaught rejection there just hangs the request with
   no response ever sent, until Vercel's hard 300s function timeout kills
   it. Confirmed in real logs: several `/v1/chat/completions` requests hit
   exactly this, logged as `Unhandled Rejection: UpstashError...` followed
   by `Vercel Runtime Timeout Error: Task timed out after 300 seconds`.
   Single-candidate models (e.g. claude-opus-4-6) instead hit bug #1 inside
   `proxy()`, which *is* wrapped by `handle()`'s own try/catch, so those
   just got a fast but misleading 502 whose `error` field was the raw
   Upstash message -- looked like an upstream model failure, but it was
   actually our own metrics/circuit-breaker store.

Fix: added an in-process Redis-health circuit breaker inside
metrics-store.js (`isRedisCircuitOpen`/`recordRedisFailure`, 15s cooldown
-- same pattern as entry-agents' `lib/rate-limit.ts`) and wrapped every
real Redis call in try/catch that falls back to the existing in-memory
path on failure. `isCircuitOpen()` specifically is now guaranteed to
never throw, since `server.js` relies on that at a call site with no
try/catch of its own by design (documented inline at both ends). New
`metrics-store-redis-failure.test.js` points the module at a real,
unreachable host (no mocking lib in this repo, same philosophy as
`fallback.test.js`) and asserts every exported function resolves quickly
with a safe fallback instead of throwing/hanging -- confirmed it fails
hard against the pre-fix code (ENOTFOUND propagates straight through)
and passes against the fix.

Not fixed / out of scope: the *first* Redis rate-limit event itself is
an Upstash-side condition (same recurring issue class already seen and
partly remediated for entry-agents' own Redis instance) -- this fix only
makes the gateway resilient *to* that condition, it doesn't prevent
Upstash from rate-limiting the account again.

## 2026-08-27 (same day, follow-up): migrated entirely off Upstash Redis

Owner asked, after the fail-open fix above: why does entry-agents even
use Upstash, and can the gateway move off it entirely instead of just
being resilient to its outages? Answer to the first part: Vercel
serverless functions are stateless between invocations, so anything that
needs to be shared/consistent across concurrent instances (rate limits,
skills cache, this gateway's own metrics/circuit-breakers) needs a fast
external store -- Upstash Redis was the store used for that. But this is
now the second real incident in about a week traced back to Upstash-side
throttling (first hit entry-agents' own separate Redis instance, this one
hit the gateway's), so worth actually removing the dependency here rather
than just tolerating it.

Migrated metrics-store.js (and gemini-cache.js, which had its own smaller
Redis usage for the Gemini explicit-cache resource-name lookup) from
`@upstash/redis` to `@neondatabase/serverless`, pointed at the SAME Neon
Postgres database entry-agents already runs on (reused rather than
provisioning new infra -- new `GATEWAY_METRICS_DATABASE_URL` env var,
namespaced tables `gw_metrics_buckets` / `gw_metrics_gauges` /
`gw_circuit_breakers` / `gw_kv` so nothing collides with entry-agents' own
tables in that DB). Chose the Neon serverless HTTP driver specifically
because it needs no persistent connection/pool, matching how the REST-
based Upstash client worked -- still a good fit for stateless functions.

Counters use `INSERT ... ON CONFLICT DO UPDATE SET col = table.col +
EXCLUDED.col` for atomic increments (including a dynamic-key JSONB
increment for the per-status-code breakdown); latency/ttft samples are
appended to a Postgres array column and trimmed to the last 500 in the
same statement. Circuit-breaker state and gauges are straightforward
upsert tables. `usingRedis()` renamed to `usingDb()` (also updated
server.js's one call site + the `/health` and `/metrics` `metricsBackend`
field, now reports `"postgres"` instead of `"redis"`).

Kept the exact same fail-open discipline from the earlier same-day fix
(15s in-process circuit breaker around DB calls, falls back to the
existing in-memory path) -- Postgres isn't immune to outages either, this
just means it's no longer sharing Upstash's specific account/quota with
everything else.

Verified: renamed `metrics-store-redis-failure.test.js` ->
`metrics-store-db-failure.test.js`, updated to point at an unreachable
Postgres host instead of an unreachable Redis host -- all 9 tests pass.
Separately ran a real manual script against the actual Neon DB
(recordRequest/recordUpstreamError/gauges/circuit-breaker open-close-
recover/kv get-set) to confirm the SQL itself is correct, not just the
fail-open path -- confirmed correct, then cleaned up the test rows.
Removed `KV_REST_API_URL`/`KV_REST_API_TOKEN` from the Vercel project and
`@upstash/redis` from package.json -- zero Upstash usage left anywhere in
this repo.

## 2026-09-20: Prepared StepFun Step 5 Preview route slot

Added `EXTRA_MODEL_ROUTES_JSON_7` to the live route assembly so StepFun can be configured without hardcoding provider credentials or model routes in source control.

The intended route is `step-5-preview` through `https://api.stepfun.ai/v1`, with current StepFun API pricing recorded as $1.00/M input, $2.70/M output, and approximately $0.05/M cached input based on the current 95% cache discount. The model is in the 1M-token context class and supports OpenAI-compatible access. [1]

The actual API key and route JSON remain Vercel environment configuration; they are not committed to GitHub.

[1] StepFun platform listing and current API pricing/model tracking references.
## 2026-08-28: Wired 3 new models via api.b.ai, fixed dead EXTRA_MODEL_ROUTES_JSON_4

Owner asked to add three models -- deepseek-v4-flash-vision-exp, glm-5.3-flash, qwen3.8-flash --
via a new reseller, api.b.ai, using a provided key (now stored as the `BAI_API_KEY` Vercel secret,
type sensitive). Live-tested the key against api.b.ai directly first (`/v1/models` catalog list +
real chat completions for all three) before wiring anything into the gateway.

Found and fixed a real bug while doing this: `EXTRA_MODEL_ROUTES_JSON_4` already existed on Vercel
(type "encrypted", has a value) but was never added to `configured()`'s array -- meaning whatever
routes it holds have been completely inert in production, silently, since whenever it was created.
Added both `_4` and a new `_5` (used for these 3 new routes) to `configured()`. Also resolved a
long-running suspicion from the `_2`/`_3` comments above: the opaque base64 `eyJ2...` blob the
Vercel API returns for `decrypt=true` on an "encrypted"-type var is NOT a double-encryption bug --
it's just Vercel's normal API representation for that var type. Confirmed by creating `_5` fresh
with known plaintext JSON and getting the identical envelope shape back immediately in the
creation response itself, before any encryption round-trip could have mangled it. So `_2`/`_3`/`_4`
are probably fine underneath; there's just no way to ever read the real plaintext back via this
API for any "encrypted" var, by design.

Pricing sourced from each model's real creator's own published rate, not api.b.ai's (reseller)
rate, per owner instruction ("price all of them with the official price of the creator"):

- **deepseek-v4-flash-vision-exp** (DeepSeek's own pricing page, api-docs.deepseek.com): shares
  deepseek-v4-flash's rate card exactly (not deepseek-v4-pro's higher one). Real pricing has a
  peak/off-peak split (peak = 01:00-04:00 and 06:00-10:00 UTC Mon-Fri; off-peak = everything else,
  half price) that this gateway has no time-of-day mechanism to model -- picked the PEAK rate as a
  flat, conservative choice so we never undercharge: `input: 0.44, output: 1.32, cache_read: 0.014`
  (all per 1M tokens). Context window 1,048,576 (1M), max output 384K per DeepSeek's own table.
  Confirmed via live probe: thinking mode default-on, but genuinely toggleable (reasoning_effort
  "none" zeroes reasoning_content/reasoning_tokens); kept on the app's DEFAULT_LEVELS
  (low/medium/high) matching deepseek-v4-flash's own established convention rather than exposing
  the full none-xhigh-max range it technically also accepts.
- **glm-5.3-flash** (Z.ai's own pricing page, docs.z.ai/guides/overview/pricing): current effective
  *promotional* rate (50% off through 24:00 Sept 9, 2026 UTC+8) -- `input: 0.075, output: 0.25,
  cache_read: 0.015` per 1M. List price after the promo ends is double that
  (0.15/0.50/0.03) -- **needs revisiting after 2026-09-09** or this will undercharge going
  forward. Context window 1M, max output 128K per Z.ai's own model page. Confirmed via live probe:
  genuinely cannot disable thinking -- both "none" and "medium" reasoning_effort get a hard 400
  straight from the upstream itself ("该模型始终思考，不支持关闭思考；请使用 low、high 或
  max。" -- "this model always thinks, disabling isn't supported; use low, high, or max"). Real
  accepted vocabulary is exactly low/high/max, added as an explicit override in entry-agents'
  model-reasoning.ts.
- **qwen3.8-flash** (Alibaba Cloud's own blog post announcing the model): `input: 0.16, output:
  0.47` per 1M. No official cache-read rate published anywhere by Alibaba for this specific model,
  so left unset rather than assuming a discount -- falls back to full input rate on any cache hit,
  which is the safe direction to be wrong in. Context window 1M (default; natively 262,144,
  extendable via YaRN) per Alibaba's/Qwen's own announcement. Confirmed via live probe: real
  accepted reasoning_effort vocabulary is the *full* none/low/medium/high/xhigh/max -- wider than
  either existing Qwen3.8 model already in this codebase (qwen3.8-max-free: low/medium/xhigh;
  qwen3.8-27b: none/low/medium/xhigh) -- and "none" genuinely zeroes reasoning output rather than
  silently ignoring the param. Added as its own explicit override in model-reasoning.ts.

All three verified end-to-end live through entry-agents' own reasoning-probe route (which calls
*this* gateway, not api.b.ai directly) after both repos redeployed -- real 200s with correct
reasoning_content and final answers for all three model ids.

No icon-wiring needed: entry-agents' provider-icons.tsx infers the brand from the model id's
prefix (`deepseek-`, `glm-`, `qwen-`) rather than any field this gateway returns, so all three
picked up the right @lobehub/icons brand automatically.

## 2026-09-10: Per-day metrics history (unbounded retention, 1 year+ by design)

**Question that prompted this:** "how many days does the metrics track?" Answer: the original
`gw_metrics_buckets` (Postgres, since the 2026-08-27 Upstash migration) had **no time dimension at
all** — one cumulative all-time counter per (scope, name). It could never answer "yesterday vs
today". The /metrics endpoint showed lifetime totals only.

**What shipped:**
- New `gw_metrics_daily` table (PK: day, scope, name) — same counters as the cumulative table,
  rolled up per UTC day (`new Date().toISOString().slice(0,10)`). lat/ttft sample arrays are
  deliberately NOT kept per day (unbounded-ish per row; percentiles stay a cumulative-table
  feature).
- `recordRequest()` and `recordUpstreamError()` write the daily rows in the SAME Promise.all
  batch as the cumulative upserts, so the two can only disagree mid-outage, never permanently.
- **Retention is deliberately UNBOUNDED** — nothing ever deletes daily rows, so history survives
  indefinitely (owner asked for "no end", at least a year). Rows only exist for days with traffic,
  so this stays small in practice; if it ever grows huge, aggregate further rather than truncate.
- `getMetricsSnapshot()` returns a new `daily` field: flat array of { day, scope, name, requests,
  requests2xx/4xx/5xx, upstreamErrors, fallbacks, tokens{...}, estimatedSpend }, ordered by day.
  server.js spreads the snapshot into /metrics, so the field flows through with zero route
  changes.
- In-memory fallback tracks daily too (`mem.daily`), on BOTH the `!dbUsable()` early return AND
  the DB-failure catch path — the regression test caught exactly this gap in the first draft:
  requests recorded during a DB outage otherwise vanished from the daily view.

**Bugs found while testing (both pre-existing, both fixed):**
1. The 2026-08-28 session-affinity work (server.js `needsSessionAffinity()` + its unit test) had
   been left **uncommitted** in the local working tree — it was live in production but absent
   from git. Committed now as its own commit so git stops lying about what's deployed.
2. `needs-session-affinity.test.js` imported server.js without the `VERCEL=1` guard
   fallback.test.js uses, so `node --test *.test.js` made it app.listen on :8787 and whichever
   file bound the port second crashed with EADDRINUSE. Guard added, matching the established
   pattern; full suite now exits cleanly (15 pass, 0 fail).

**Follow-up same day:** the daily history also had to be surfaced in the *UIs* -- the /metrics field
alone rendered as nothing anywhere:

1. `public/admin.html` (the gateway's own /admin dashboard) got a "Daily History" section-card
   (last 14 UTC days, scope=global only, newest first, requests/2xx/4xx/5xx/errors/spend + a
   proportional inline bar per day). Hidden only when `daily` is absent (older gateway); shows an
   explicit "no history recorded yet" empty state when the array is present but empty.
2. entry-agents' admin Gateway dashboard (same-day commit 8c7cf0f) initially hid its Daily History
   card whenever the array was empty -- a fresh table with zero traffic rendered as *nothing*, which
   read as "the feature doesn't exist". Fixed in 977fae9 to render with an empty state whenever the
   field is present.

Lesson: an API field with zero rows is invisible -- always pair new data surfaces with an explicit
empty state, or ship the UI in the same change.

**Owner follow-up (same day): daily buckets roll at 12am NIGERIA time, not UTC.**
`gw_metrics_daily` initially used UTC day keys; the owner wants each day to start at 12am
Africa/Lagos (WAT). Since Lagos is fixed UTC+1 with no DST (ever), `localDay()` in
metrics-store.js shifts UTC by +1h before slicing the date: 23:00 UTC = midnight Lagos = new day.
Exported `localDay` and added `local-day.test.js` with boundary tests (22:59Z vs 23:00Z roll,
month-end roll). Existing UTC-keyed rows from the first hours (2026-09-10) simply merge into the
same "2026-09-10" key since UTC and Lagos agree on the date for the first 23h of the UTC day --
no migration needed. Dashboards' "Day (UTC)" labels renamed to "Day (WAT)".

**2026-09-11: PR #6 (client-disconnect abort) reworked and landed as direct code.**
The original PR carried the feature as a `patches/*.patch` file applied by a GitHub
workflow -- a patch written against the Aug-20 server.js would no longer apply after the
metrics + hardening changes. Reworked: `createUpstreamAbort()` (upstream-abort.js) is wired
directly into proxy() (fetch signal + reader-loop cancel + finally cleanup), the
patch/workflow/scripts machinery deleted, and the test rewritten as a real node:test file
with an end-to-end case (client disconnects mid-SSE -> upstream connection torn down,
verified server-side). 57/57 tests. Also: after PR #10's per-model breaker identity
(`model:<id>:<id>`), both dashboards' provider Health lookups needed to map breakers back
to provider rows via the live routes list (gateway 91ddae2, entry-agents c2744e7).

## 2026-09-21: audit pass -- four reproduced defects fixed, three resolved backlog items

Ran a defect-hunting pass against a live gateway instance (mock upstreams, real `server.js`, no provider spend). Findings and dispositions:

**Fixed -- upstream response headers leaked credentials; request id was forgeable.**
`proxy()`'s 4-item denylist let `Authorization`, `x-api-key`, `Proxy-Authorization`, `set-cookie` and `www-authenticate` reach the client verbatim, and let an upstream set `x-gateway-request-id`. Replaced with an allowlist + never-forward set. Resolves the standing "never echo upstream Authorization / x-api-key / secret-bearing headers" item from the Security section. Full before/after table in gateway.md.

**Fixed -- `cacheRatio` exceeded 1.0.** `cacheSummary()` divided by uncached-only input; measured 9.0 (900%) on a 90%-cached request. Now uses the same total-prompt denominator as `cacheHitRateOf`, so the two cannot drift.

**Fixed -- no request id on rejected requests.** rule.md rule 10 says every request gets one; 401/404/400/400/413/429 all arrived without. Id is now minted in middleware placed *before* `express.json()` -- that ordering matters, because the 400 (bad JSON) and 413 (too large) paths are raised by the parser itself, before any later middleware runs.

**Fixed -- Docker builds broken since PR #6.** `upstream-abort.js` was imported by `server.js` but absent from the Dockerfile's `COPY` list, so every image build failed with `ERR_MODULE_NOT_FOUND`. Only the Vercel path worked, because it bundles the whole workspace. Both files are now listed.

**Fixed -- "configuration schema validation at startup" (backlog item since the first draft).**
`config-validation.js` validates all route sources + discovery config in one pass at startup and logs a single `config_validation` line. Does not throw: a bad route must not stop the gateway serving valid ones. Zero new dependencies. Catches string-typed `priority`/`timeoutMs`/`billingMultiplier`, `NaN`/`Infinity`, malformed `cost`/tier objects, unknown protocol/authStyle, and unset provider-key env vars (reported by variable name only).

### Now genuinely resolved from the backlog

- Persist structured request logs -- superseded by the Postgres metrics store (2026-08-27) plus per-request JSON lines.
- `/metrics` endpoint -- shipped, and now admin-gated with the read-only dashboard session.
- Request cancellation propagation -- shipped as `upstream-abort.js` (PR #6, reworked 2026-09-11).
- Circuit breakers -- shipped with per-model identity, half-open probes, cooldowns.
- Configuration schema validation at startup -- shipped 2026-09-21 (this pass).
- Graceful shutdown -- shipped (bounded drain, then force-close).
- Readiness/liveness separation -- **still open**, see below.
- Docker healthcheck + non-root user -- non-root shipped (`USER node`); healthcheck **still open**.
- Structured log correlation with `x-gateway-request-id` -- shipped 2026-09-21 for the error paths too.
- Deployment version / git commit in `/health` -- **still open**.
- Automated post-deploy smoke tests per configured route -- **still open**, and now higher value since the validator reports config problems but cannot tell you a route's *provider* is down.

### Remaining backlog, re-prioritized

1. **`/health/live` and `/health/ready` separation.** `/health` currently does live work (Postgres gauge + circuit-breaker reads) before answering, so an orchestrator's liveness probe can fail because the metrics DB is slow, and Kubernetes/Docker will restart a perfectly healthy process. Liveness must be a pure in-process check that never touches the network.
2. **Docker `HEALTHCHECK`.** Now that `upstream-abort.js` is actually in the image, add a healthcheck hitting `/health/live` so `docker stop`'s drain window is not wasted on an already-dead container.
3. **`/health` build identity.** Add `version` + git commit + boot time so an operator can tell which deploy is actually serving, instead of matching timestamps by hand.
4. **Post-deploy route smoke test.** One cheap request per configured route after deploy, recorded in gateway.md. The validator catches config errors; it cannot catch a provider outage.
5. **Per-route `maxBodyBytes`.** `express.json` has a single global 25mb limit. A route for a small model accepting a 25mb prompt is a cost and timeout risk that config cannot currently express.
6. **Cost provenance flag.** `improve.md` has asked to "record whether cost is exact, provider-reported, or estimated" for a while. With cache-aware billing and provider-specific multipliers now in play, that flag is what makes a disputed bill debuggable.

### 2026-09-21 follow-up: three more backlog items closed

- **Readiness/liveness separation -- SHIPPED.** `/health/live` (pure in-process, never touches Postgres) and `/health/ready` (503 until a route table exists). The old single `/health` did live DB reads before answering, which is precisely how a metrics outage becomes a restart loop. `/health` keeps its original shape.
- **Docker healthcheck -- SHIPPED.** Hits `/health/live`; uses `node -e` + `fetch` because Alpine's node image ships neither curl nor wget.
- **Deployment version / git commit in `/health` -- SHIPPED** as `version` / `gitSha` / `bootedAt`, from `GATEWAY_VERSION` and `GIT_SHA` / `VERCEL_GIT_COMMIT_SHA`.
- **Per-route request body size -- SHIPPED** as `maxBodyBytes`, enforced after auth by `bodySizeGuard` (tighter of route ceiling and global limit wins).
- **Automated post-deploy route smoke test -- STILL OPEN.** The validator now catches config errors at startup, which makes this more valuable rather than less: config errors are covered, provider outages are not.
- **Cost provenance flag (exact / provider-reported / estimated) -- STILL OPEN.** With cache-aware billing and per-route multipliers in play this is what makes a disputed bill debuggable.

## Lessons learned (2026-10-13): Neon tagged-template API

The metrics flush path built parameterized SQL strings and called the Neon client as `sql(text, params)`. The current `@neondatabase/serverless` client only accepts tagged-template calls in that form; conventional SQL text plus parameter arrays must use `sql.query(text, params)`. The incorrect call caused `metrics_store_db_degraded` and silently moved metrics and circuit-breaker state to the in-memory fail-open fallback. Fixed all bucket, daily, and active-lease flush calls in commit `7ef9c30`.

## Lessons learned (2026-10-13): DPHN long-thinking timeout

- DPHN DeepSeek V4.1 Flash can stream normally but some reasoning-heavy turns exceed two minutes. The Gateway's default 120,000 ms upstream abort caused requests to stop around 123 seconds even while the upstream route was healthy. The DPHN route now uses a 295,000 ms timeout, below Vercel's 300-second function limit.

## 2026-12-09: Route slots now accept a single model object

The Gateway route loader now normalizes each `MODEL_ROUTES_JSON` and `EXTRA_MODEL_ROUTES_JSON*` slot from either an array or one JSON model object. This prevents a single-model value pasted into JSON 10 from being silently ignored. The OpenRouter Muse Ember route is live and visible in `/health`.

## 2026-12-09: Dynamic plain-text inference input

Inference endpoints now accept `text/plain` prompts in addition to their existing JSON request formats. The Gateway uses `?model=...`, `X-Model`, or `X-Gateway-Model` when supplied, otherwise it selects the first enabled route for the endpoint protocol, then builds the appropriate OpenAI Chat, OpenAI Responses, Anthropic Messages, or Gemini request body.
