# Entry Gateway

Self-hosted, config-driven native-protocol AI gateway. Clients use one gateway API key; provider keys stay in server-side environment variables managed by Vercel.

## Routes

- `GET /health` — gateway status, uptime, providers, circuit breakers, active requests
- `GET /health/live` — liveness probe: pure in-process check, never touches the database or network
- `GET /health/ready` — readiness probe: 503 until this instance has a usable route table, plus build identity (version, git sha, boot time)
- `GET /metrics` — per-provider and aggregate metrics (public through the read-only dashboard session by default)
- `GET /` — public landing page (static, no auth)
- `GET /admin` — built-in public, read-only admin dashboard UI
- `GET /v1/models` — deduplicated public models with protocol metadata
- `POST /v1/chat/completions` — OpenAI Chat Completions passthrough
- `POST /v1/responses` — OpenAI Responses API passthrough
- `POST /v1/messages` — Anthropic Messages passthrough
- `POST /v1beta/models/:model:generateContent` — Gemini-style passthrough
- `GET /v1/debug/routes` — route configuration debug view (public through the read-only dashboard session by default)

No payload translation is performed. A request is routed only to upstreams configured for the same native protocol. Duplicate models use ascending `priority` and fall back to the next compatible upstream after retryable upstream failures.

### Public model ids: ":free" suffix stripping

Provider free tiers are often configured with ids like `qwen3.8-flash:free`. Clients should never see that suffix: the gateway **strips a trailing `:free` (case-insensitive) from every configured route id** and exposes the clean id publicly — in `/v1/models`, routing, metrics, and circuit-breaker keys — while calling the upstream with the **real** id (kept internally as the route's `upstreamModel`; an explicit `upstreamModel` in your config still wins). Legacy clients that still send the `:free` id keep working: the request-side alias resolves to the same stripped model. These are genuinely different models from their paid namesakes, not duplicates — a stripped free route and an explicit paid route for the same public id coexist as priority-ordered fallback candidates.

### Public model aliases: `aliases`

A route can register additional public ids for the **same native route** via `aliases` (an array of strings, or an object whose keys are the aliases). This fixes clients calling `/v1/messages` with an id such as `claude-haiku-5-5` when the provider route is registered under a different public id, and works identically for Gemini `generateContent` and OpenAI Responses routes. Aliases are protocol-scoped: an alias on an `anthropic-messages` route will not match `/v1/chat/completions`.

```json
{
  "id": "claude-haiku-5-5-route",
  "aliases": ["claude-haiku-5-5"],
  "protocol": "anthropic-messages",
  "upstreamBaseURL": "https://api.provider.example/v1",
  "upstreamApiKeyEnv": "PROVIDER_API_KEY",
  "upstreamModel": "provider-haiku-id"
}
```

Aliases appear in `/v1/models` and `/v1/debug/routes`, inherit the route's pricing/reasoning metadata, and use the requested alias for logs, metrics and circuit breakers. The upstream still receives `upstreamModel` (or the route's own `id`), never a client-supplied id; Gemini aliases never enter the upstream URL path. No request or response payload is translated — add one route per native protocol when a provider exposes the same model through more than one API.

## Admin Dashboard

The dashboard is a static page served at `/admin` (the domain root `/` is the public landing page). By design, opening it creates a signed, read-only session with access to `/metrics`, `/v1/models`, and `/v1/debug/routes`, so those operational views are public when `ADMIN_AUTOAUTH` is enabled (the default). The session cannot call paid proxy routes, which always require a real gateway key.

### Zero credentials in the page

The page is hardened so that a user watching DevTools sees **no credential anywhere**:

- The server injects exactly one meta tag — `gateway-url` (the public URL, not a secret). No API key is ever embedded in the HTML, in any form, for any visitor. (An earlier version echoed a validated Bearer token back into a `<meta>` tag for authenticated requests — removed: the credential then sat in View Source for the whole session.)
- Authentication for the read-only endpoints flows through the short-lived signed session cookie, which is `HttpOnly` — JavaScript, the DevTools console, and the page's network inspector (no `Authorization` header is even sent) never see it.
- All dashboard JavaScript runs inside an IIFE: no connection state, keys, or payloads are reachable as `window.*` globals from the console.
- The optional key input (only needed when `ADMIN_AUTOAUTH=0`) is a masked password field; after Connect the value is cleared from the DOM and kept only in the script closure.
- `/admin` and `/` ship a strict Content-Security-Policy (`default-src 'none'`, no external script/style/network origins) so even an injected script could not exfiltrate anything off-origin.
- The page is served with `Cache-Control: no-store`, `X-Frame-Options: DENY`, and `Referrer-Policy: no-referrer`.

### Accessing the dashboard

```bash
# Open in a browser — read-only dashboard data loads automatically
open https://your-gateway.vercel.app/admin
```

Set `ADMIN_AUTOAUTH=0` to require an admin or gateway Bearer key for the read-only endpoints; the dashboard then shows the key input bar (paste, connect — the value never leaves your browser's closure).

### What the dashboard shows

Real-time metrics polling every 5 seconds:
- **Stat cards** — total requests, avg latency, total tokens, estimated spend
- **Per-provider breakdown** — requests, 2xx/4xx/5xx, tokens in/out, spend, p50 latency, errors, and circuit breaker state for each provider
- **Latency distribution** — p50/p95/p99 percentile bars
- **Request status** — color-coded 2xx/4xx/5xx bars
- **Circuit breakers** — closed (green), half_open (amber), open (red)
- **Model routes** and **available models** tables

Set `ADMIN_API_KEYS` for separate admin-only access. Falls back to `GATEWAY_API_KEYS` if not set.

## Metrics API

`GET /metrics` returns per-provider and aggregate tracking:

```json
{
  "global": {
    "requests": 42,
    "requests2xx": 40,
    "tokens": { "input": 500, "output": 200, "total": 700, "cacheRead": 0, "cacheWrite": 0, "reasoning": 0 },
    "estimatedSpend": 0.0042,
    "latency": { "p50": 340, "p95": 1200,"p99": 1800,"min": 50,"max": 2000, "count": 42 },
    "upstreamErrors": 2,
    "fallbacks": 1
  },
  "byProvider": {
    "freemodel": { "requests": 20, "tokens": { "total": 300 }, "estimatedSpend": 0.002, ... },
    "unimodel":  { "requests": 22, "tokens": { "total": 400 }, "estimatedSpend": 0.0022, ... }
  },
  "byModel": {
    "claude-sonnet": { "requests": 42, "tokens": { "total": 700 }, ... }
  },
  "circuitBreakers": { "freemodel:claude-sonnet": { "state": "closed", "failures": 0 } },
  "activeRequests": 0,
  "activeStreams": 0
}
```

## Circuit Breakers

Each model has a circuit breaker (identity `model:<id>`, shared by every provider route serving it, so a primary outage cannot cascade into the backup's circuit too):

- Opens after 5 consecutive upstream failures (5xx, 429, timeout)
- Transitions to half-open after 30s cooldown, allowing a probe request
- Closes on success, resets failure count
- Skips open circuits during fallback when alternatives exist
- While a breaker is open, requests that cannot fall back elsewhere answer **503 ServiceUnavailableError** with `Retry-After: 30` — a gateway-side rejection, distinct from a 502 (an upstream was actually called and failed)
- Logs state transitions as `circuit_opened` / `circuit_recovered`

Legacy `provider:model` rows from before the per-model hardening may linger in the metrics store; they are inert and flagged `identity: "legacy"` in `/metrics`.

## Metric definitions (as produced by the gateway)

The `/metrics` response carries a `definitions` object repeating these rules, so consumers never have to guess:

| Field | Definition |
|---|---|
| `requests` | **Upstream attempts** — one record per candidate tried; fallback retries count once per attempt. `requests - fallbacks` approximates client-visible requests. |
| `statusBreakdown."0"` | Attempt produced **no upstream response**: client disconnect, timeout, circuit-open rejection, or gateway config error. |
| `upstreamErrors` | Attempts that failed **against an actual upstream**: 5xx/429 responses, transport errors, timeouts. Excludes client disconnects, circuit-open rejections and config errors. |
| `activeRequests` / `activeStreams` | Upstream attempts / streaming responses with a **live lease right now** (self-healing TTL rows; the old +/- gauge drifted permanently upward — production reached 1,124 phantom "active" requests). |
| `latency` | p50/p95/p99 by **nearest-rank** plus arithmetic mean (`avg`), over the most recent **500 recorded attempts** per bucket (all-time cumulative buckets). A p95/p99 clustered at the upstream timeout means that share of attempts hits the hard timeout — a real population, not gradual slowness. |
| `tokens` | `input` is **uncached-only** input; `cacheRead`/`cacheWrite` are separate buckets; `total = input + cacheRead + cacheWrite + output`. |
| `estimatedSpend` | Estimate from each route's configured per-million `cost` prices × recorded tokens (times `billingMultiplier`). **Not a provider invoice.** |
| daily rollups | Day boundary is **Africa/Lagos (WAT, UTC+1, no DST)** — each day starts at 12am WAT. Retention is **unbounded**; days with no traffic have no row. |
| HTTP methods | The gateway records proxied **POST** traffic only; there is no per-method metric, and the dashboard no longer labels rows "GET". |

`GET /metrics?daily=global` trims the `daily` array to `scope=global` rows (what the built-in dashboard renders); without the parameter the historical all-scopes shape is returned.

## Cost protection

- Per-key request rate limit (token bucket, per warm instance): `RATE_LIMIT_RPS` (default 50), `RATE_LIMIT_BURST` (default 100). Set `RATE_LIMIT_RPS=0` to disable.
- **Optional daily spend ceiling**: set `MAX_DAILY_SPEND_USD` (e.g. `20`) and paid proxy routes answer `429 SpendLimitError` with `Retry-After` once the gateway's **recorded estimated spend** for the current WAT day reaches the ceiling; it resets at 12am WAT. This is a **best-effort brake, not a hard guarantee**: the check is cached (`SPEND_CHECK_TTL_MS`, default 15s) and a request's future output cost is unknowable, so in-flight traffic can overshoot within the window. A metrics-store failure degrades it to disabled (fail-open), consistent with "metrics must never block the proxy path".

## Operations environment variables

| Variable | Default | Purpose |
|---|---|---|
| `METRICS_FLUSH_MS` | `200` | Micro-batch window for metrics writes: per-request events merge into per-bucket accumulators and flush as one statement per touched bucket. At 1000 rps this is ~40 statements per window instead of ~6000 single-row writes. Durability is preserved: each request registers the window flush with the serverless `waitUntil`, so a batch containing its events always persists. |
| `CB_READ_CACHE_MS` | `5000` | Cross-instance circuit-breaker read cache. Breaker checks are served from a short-TTL per-instance cache (and the synchronous local overlay for this instance's own writes), so proxied requests pay at most one breaker DB read per model per window instead of one per fallback candidate. Set `0` to always read Postgres. |
| `MAX_CONCURRENT_REQUESTS` | unset (off) | Per-replica concurrency shed for autoscaling. When set, the (N+1)th concurrent proxied request on an instance is rejected immediately with `503` + `Retry-After: 1` instead of queueing in memory, and `/health/ready` reports `saturated` so the platform sends new work to a fresh replica. Unset = unlimited (previous behavior). |
| `UPSTREAM_POOL_CONNECTIONS` | `128` | Per-origin upstream connection pool size (undici `Agent`). Raise for many concurrent streams to one provider; lower to be gentle on provider connection limits. `UPSTREAM_POOL_DISABLE=1` keeps Node defaults. |
| `UPSTREAM_POOL_KEEPALIVE_MS` | `4000` | Idle upstream socket keep-alive before close. |
| `SERVER_KEEPALIVE_MS` / `SERVER_HEADERS_TIMEOUT_MS` | `65000` / `66000` | Inbound keep-alive / header timeouts on the long-lived server (Rimbra/Docker). Headers timeout is always kept above keep-alive. |
| `SHUTDOWN_GRACE_MS` | `30000` | Grace window on SIGTERM/SIGINT (rolling deploy / scale-in) before force-close. The final metrics window is flushed before exit. |
| `ACTIVE_LEASE_TTL_MS` | `360000` | Lease lifetime for in-flight tracking. Must exceed the longest possible request (Vercel `maxDuration` is 300s); a dropped cleanup write self-heals after this TTL. |
| `MAX_DAILY_SPEND_USD` | unset (off) | Daily estimated-spend ceiling, enforced server-side on paid routes (see above). |
| `SPEND_CHECK_TTL_MS` | `15000` | Cache window for the spend-ceiling check. |
| `ADMIN_STRICT_KEYS` | unset (off) | `1` rejects ordinary gateway keys on the admin surface (`/metrics`, `/v1/debug/routes`) — only `ADMIN_API_KEYS` or the dashboard session authorize them. Default off because single-key deployments and the entry-agents settings dashboard authenticate with the gateway key. `/v1/models` is ordinary OpenAI-compatible surface and is never affected. |
| `DASHBOARD_SESSION_SECRET` | derived | Dedicated HMAC secret for the dashboard session cookie; strongly recommended over key derivation. |

## Required environment

```text
GATEWAY_API_KEYS=one-or-more-comma-separated-client-keys
ADMIN_API_KEYS=optional-separate-admin-keys
MODEL_ROUTES_JSON=[...]
# VERCEL_URL is set automatically by Vercel — no action needed
# For self-hosted, the dashboard auto-detects from the request origin
```

Example route configuration:

```json
[
  {
    "id": "claude-sonnet",
    "name": "Claude Sonnet",
    "protocol": "anthropic-messages",
    "provider": "freemodel",
    "upstreamBaseURL": "https://api.freemodel.dev/v1",
    "upstreamModel": "provider-specific-claude-id",
    "upstreamApiKeyEnv": "FREEMODEL_API_KEY",
    "priority": 10,
    "billingMultiplier": 5,
    "anthropicVersion": "2023-06-01",
    "cost": { "input": 3, "output": 15, "cache_read": 0.3 },
    "context_window": 200000
  },
  {
    "id": "claude-sonnet",
    "protocol": "openai-chat",
    "provider": "unimodel",
    "upstreamBaseURL": "https://www.unimodel.ai/v1",
    "upstreamModel": "provider-specific-claude-id",
    "upstreamApiKeyEnv": "UNIMODEL_API_KEY",
    "priority": 20
  }
]
```

Supported protocol values: `openai-chat`, `openai-responses`, `anthropic-messages`, `gemini-generate`. `openai-chat` targets `/chat/completions`; `openai-responses` targets `/responses`.

Example Responses API route (the provider must implement OpenAI's `/v1/responses` contract):

```json
{
  "id": "gpt-reasoning-model",
  "name": "GPT Reasoning Model",
  "protocol": "openai-responses",
  "provider": "openai",
  "upstreamBaseURL": "https://api.openai.com/v1",
  "upstreamModel": "gpt-5.6",
  "upstreamApiKeyEnv": "OPENAI_API_KEY",
  "reasoning": {
    "supported": true,
    "efforts": ["low", "medium", "high"],
    "default_effort": "medium",
    "mapping": { "type": "openai_responses_effort" }
  }
}
```

The gateway exposes `POST /v1/responses` for response creation and forwards the Responses request/response format unchanged, apart from the explicitly configured reasoning-effort normalization. It does not emulate response retrieval, cancellation, or other Responses management endpoints.
Optional route properties: `upstreamPath`, `authStyle` (`x-api-key` for providers that need it), `headers`, `timeoutMs`, `enabled`, and `maxBodyBytes` (per-route request-body ceiling in bytes; the tighter of this and the global body limit wins).

**Request deadlines and streaming:** `UPSTREAM_TIMEOUT_MS` defaults to 120,000 ms per attempt and a route can override `timeoutMs`. `GATEWAY_REQUEST_TIMEOUT_MS` bounds all attempts together; it defaults to 285,000 ms on the current Vercel deployment (`maxDuration: 300`), leaving 15 seconds for terminal handling and metrics. Cloudflare Workers and self-hosted deployments have no additional total cap unless configured; the Workers HTTP runtime has no hard wall-clock ceiling while a client remains connected. Workers registers deferred metrics with its native `waitUntil()` and flushes eagerly rather than sharing a delayed timer. `/health` identifies the actual runtime. Change the gateway deadline alongside the actual hosting duration, not independently. Shared deadline expiry is recorded separately from route timeout: the former retains usage/attempt metrics without incrementing upstream errors or breaker failures. Native SSE completion requires the corresponding protocol's terminal event (Anthropic message_stop, Responses completed/incomplete, Gemini finishReason or explicit prompt block); a bare HTTP EOF is not success. OpenAI Chat reasoning-only completion counts as semantic progress. An upstream stream failure after bytes have already been sent terminates the client transport instead of returning a misleading successful EOF; another upstream is never retried after committed response bytes. Gateway TTFT is first semantic generation progress (reasoning, text, refusal, or a tool call), rather than the first raw network byte. Logs separately report `firstByteMs`, `ttftMs`, and `firstVisibleMs`, along with terminal/abort classifications. Historic TTFT values use the older raw-byte measurement and should not be compared directly. The Neon metrics HTTP query deadline (`GATEWAY_METRICS_QUERY_TIMEOUT_MS`, default 4 seconds, maximum 15 seconds) makes stalled metrics reads fail open rather than block inference. The model request deadline is separate. Explicit Gemini cached-content creation is only used for the configured direct HTTPS Google endpoint, and resources are scoped to their credentials.


### Configuration validation

At startup the gateway validates every route source and the discovery config in one pass and logs a single `config_validation` line listing every problem it found. It does **not** throw: a malformed route must never stop the gateway from booting and serving the routes that are valid. It catches string-typed `priority` / `timeoutMs` / `billingMultiplier` / `maxBodyBytes`, `NaN` / `Infinity` values, non-object `cost` entries, malformed `context_over_Nk` tier objects, malformed `pricing_schedule` blocks (bad timezone, HH:MM windows, days/exclude_dates/multiplier/rates shapes), unknown `protocol` / `authStyle` values, non-http(s) upstream URLs, and provider-key env vars that are not set. Missing keys are reported by **variable name only** -- never by value.

### Operational probes

| Probe | Use | Reads the database? |
|---|---|---|
| `GET /health/live` | orchestrator liveness | no -- pure in-process check |
| `GET /health/ready` | orchestrator readiness; 503 until a route table exists | no |
| `GET /health` | full status: providers, circuit breakers, active requests, build identity | yes |

Liveness deliberately never touches Postgres. A slow or unavailable metrics database must not be able to restart a gateway that is otherwise serving traffic, so point container and orchestrator liveness probes at `/health/live`, not `/health`.

Both `/health/ready` and `/health` report build identity from `GATEWAY_VERSION`, `GIT_SHA` (or Vercel's `VERCEL_GIT_COMMIT_SHA`) and the process boot time, so you can tell which deploy is actually serving.


Optional route properties: `upstreamPath`, `authStyle` (`x-api-key` for providers that need it), `headers`, `timeoutMs`, `enabled`.


## Token Harbor / GLM 5.3 Flash + DeepSeek V4.1 Flash

Token Harbor models are configured through the same additive route-environment pattern used by the other provider integrations. The gateway does **not** hardcode Token Harbor routes or credentials.

Set these server-side in Vercel:

~~~text
TOKEN_HARBOR_BASE_URL=https://tokenharbor.ai/v1
TOKEN_HARBOR_API_KEY=<server-side-secret>
EXTRA_MODEL_ROUTES_JSON_6=[{"id":"glm-5.3-flash","name":"GLM 5.3 Flash","provider":"tokenharbor","upstreamBaseURL":"https://tokenharbor.ai/v1","upstreamModel":"glm-5.3-flash","upstreamApiKeyEnv":"TOKEN_HARBOR_API_KEY","context_window":1000000,"cost":{"input":0.15,"output":0.50}},{"id":"deepseek-v4.1-flash","name":"DeepSeek V4.1 Flash","provider":"tokenharbor","upstreamBaseURL":"https://tokenharbor.ai/v1","upstreamModel":"deepseek-v4.1-flash","upstreamApiKeyEnv":"TOKEN_HARBOR_API_KEY","context_window":1000000,"cost":{"input":0.30,"output":1.20,"cache_read":0.006}}]
~~~

GLM 5.3 Flash is available on Token Harbor as `glm-5.3-flash`. Its published price is $0.15 per million input tokens and $0.50 per million output tokens. citeturn0search0

DeepSeek V4.1 Flash is configured here under the non-`:free` model ID `deepseek-v4.1-flash`, with the gateway pricing metadata set to $0.30 input, $0.006 cache-read, and $1.20 output per million tokens.

These are paid Token Harbor routes; there is no `billingMultiplier: 0` or `:free` route in this configuration. Token Harbor's current catalog separately lists the `:free` DeepSeek variants, so the upstream must support the non-`:free` ID before that route can actually serve requests. citeturn1search0turn0search8

## StepFun / Step 5 Preview

StepFun's current platform lists Step 5 Preview. Current API pricing reported for the StepFun API is $1.00 per 1M input tokens and $2.70 per 1M output tokens, with a 95% cache discount (about $0.05 per 1M cached input tokens). The model is in the 1M-token context class and exposes an OpenAI-compatible interface. [1]

Set these server-side in Vercel:

~~~text
STEPFUN_BASE_URL=https://api.stepfun.ai/v1
STEPFUN_API_KEY=<server-side-secret>
EXTRA_MODEL_ROUTES_JSON_7=[{"id":"step-5-preview","name":"Step 5 Preview","provider":"stepfun","upstreamBaseURL":"https://api.stepfun.ai/v1","upstreamModel":"step-5-preview","upstreamApiKeyEnv":"STEPFUN_API_KEY","context_window":1000000,"cost":{"input":1.00,"output":2.70,"cache_read":0.05}}]
~~~

The gateway keeps the route environment-driven; credentials and the active route JSON are not committed to source control.

[1] StepFun's platform currently lists Step 5 Preview; the $1.00/$2.70 pricing and cache discount are reported from the StepFun API by current independent model tracking. [2]
### Reasoning capability metadata and request mapping

Reasoning is opt-in per route. The gateway does not infer support from model names. GET /v1/models returns a conservative reasoning intersection across all enabled routes for the public model ID, plus reasoning_by_protocol intersections for each protocol. Each capability object contains supported, efforts, default_effort, and request_parameter when supported. Unsupported routes are explicitly represented as supported=false.

Entry sends the canonical reasoning_effort field. The gateway translates it per selected upstream route: Chat Completions receives `reasoning_effort`, while Responses API receives `reasoning.effort`. Routes without explicit reasoning configuration have canonical and native reasoning-effort fields removed where applicable, preventing unsupported parameters from reaching providers. Other provider-native reasoning options are preserved.

Configure route reasoning with one of these protocol-specific mappings:

- openai-chat: { "supported": true, "efforts": ["low", "medium", "high"], "default_effort": "medium", "mapping": { "type": "openai_effort" } }
- openai-responses: { "supported": true, "efforts": ["low", "medium", "high"], "default_effort": "medium", "mapping": { "type": "openai_responses_effort" } }
- anthropic-messages: { "supported": true, "efforts": ["low", "medium", "high"], "default_effort": "medium", "mapping": { "type": "anthropic_budget", "budgets": { "low": 1024, "medium": 4096, "high": 8192 } } }
- gemini-generate: { "supported": true, "efforts": ["low", "medium", "high"], "default_effort": "medium", "mapping": { "type": "gemini_level", "levels": { "low": "LOW", "medium": "MEDIUM", "high": "HIGH" } } }

The gateway validates that mapping types match the route protocol. Anthropic budgets are clamped below max_tokens when supplied. Route owners must configure only values supported by the exact upstream model; the gateway never invents capability support.

## Model discovery

Set `MODEL_DISCOVERY_JSON` to discover models at startup and every six hours by default:

```json
[
  {
    "provider": "freemodel",
    "url": "https://api.freemodel.dev/v1/models",
    "baseURL": "https://api.freemodel.dev/v1",
    "apiKeyEnv": "FREEMODEL_API_KEY",
    "protocols": ["openai-chat", "anthropic-messages"],
    "priority": 10,
    "aliases": { "provider-model-id": "claude-sonnet" }
  }
]
```

Use `DISCOVERY_REFRESH_MS` to change the interval. Discovery normalizes only the catalog; inference request and response bodies remain native.

## Request IDs and forwarded response headers

Every response -- including 401, 404, 400, 413 and 429 -- carries an `x-gateway-request-id` header. Quote it when asking a provider to look up a failed call.

Upstream response headers are passed through an **allowlist**, not a denylist. Forwarded: `content-type`, `retry-after`, OpenAI and Anthropic rate-limit headers, `openai-version`, `openai-organization`, `openai-processing-ms`. Dropped: `authorization`, `x-api-key`, `proxy-authorization`, `set-cookie`, `www-authenticate`, and `x-gateway-request-id` (which an upstream must never be able to forge).

The upstream's own `x-request-id` is preserved under `x-upstream-request-id`, so provider-side support tickets still work without ever colliding with the gateway's correlation id.

Per-request log lines include a `cache` summary (`inputTokens`, `cachedTokens`, `cacheWriteTokens`, `cacheRatio`, `cacheStatus`). `cacheRatio` is cache-read over total prompt tokens and is always within 0..1.

## Logging and cost tracking

Successful requests log JSON with request ID, model, protocol, provider, latency, TTFT (for streams), token usage, estimated cost, and, for routes with a `pricing_schedule`, the matched time-tier name as `pricingTier` (null at base rates). Costs are per-million-token values in each route's `cost` object. Set `billingMultiplier` when a provider dashboard applies a markup such as UniModel's default 5x; it defaults to 1. Unknown usage or pricing is logged without an estimate. Streaming usage is captured when the upstream emits usage in an SSE event.

Native cache-write lifetimes are retained in request-log `usage.cache_write_details` when the upstream supplies a complete, matching breakdown. The aggregate `cache_write` remains the total (do not add the detail buckets again). Configure negotiated per-million-token lifetime prices using `cost.cache_write_30m`, `cost.cache_write_12h`, `cost.cache_write_5m`, or `cost.cache_write_1h`. These also support context and time-tier overrides. The direct, recognized OpenAI/Anthropic native API routes apply their documented lifetime ratios when an explicit lifetime override is absent; other providers retain their configured flat write rate unless lifetime rates are explicitly configured. Missing or inconsistent lifetime data is not estimated. See [OpenAI prompt caching](https://developers.openai.com/api/docs/guides/prompt-caching) and [Claude prompt caching](https://platform.claude.com/docs/en/build-with-claude/prompt-caching).

## Run

```bash
npm ci
GATEWAY_API_KEYS=local-secret MODEL_ROUTES_JSON='[...]' node server.js
```

Docker/Vercel:

```bash
docker build -t entry-gateway .
docker run --env-file .env -p 8787:8787 entry-gateway
```

Only use upstream keys and models you are authorized to use and comply with their terms.

## Scaling on Rimbra (autoscaling)

The gateway is a long-lived Node process on Rimbra (Docker), not a serverless
function. It is built to scale horizontally: add replicas and each replica
stays correct because durable state (metrics, circuit breakers, leases, KV)
lives in Postgres, while per-replica state is either self-healing (leases) or
explicitly bounded (rate-limit buckets, concurrency shed).

Recommended autoscaling posture:

1. **Health probes:** point Rimbra at `/health/live` (liveness) and
   `/health/ready` (readiness). Readiness returns `503` with
   `status: "saturated"` when the instance is at `MAX_CONCURRENT_REQUESTS`,
   so new work lands on a fresh replica while in-flight streams finish.
   The Docker `HEALTHCHECK` already checks both probes.
2. **Per-replica shed:** set `MAX_CONCURRENT_REQUESTS` (e.g. `256`) per
   replica so one instance degrades with a fast `503` instead of unbounded
   memory/queue growth. Leave unset to disable.
3. **Upstream pooling:** `UPSTREAM_POOL_CONNECTIONS` (default `128`/origin)
   prevents the default ~10-connection undici pool from serializing
   concurrent streams to a single provider. Raise/lower to match provider
   connection limits.
4. **Metrics batching:** on Rimbra, metric writes coalesce into one flush
   per `METRICS_FLUSH_MS` window (`scheduleWindowFlush`); on Vercel the
   eager `waitUntil` flush is preserved. Tune `METRICS_FLUSH_MS` up
   (e.g. `500`–`1000`) if Postgres write pressure is high — dashboards lag
   by at most one window.
5. **Breaker reads:** `CB_READ_CACHE_MS` (default `5000`) bounds breaker DB
   reads to one per model per window per replica; this instance's own
   breaker transitions are still visible immediately.
6. **Graceful scale-in:** SIGTERM drains in-flight streams up to
   `SHUTDOWN_GRACE_MS`, then flushes the final metrics window before exit,
   so rolling deploys do not lose usage/spend records.
7. **Watch:** `/health` and `/metrics` expose `load` (`inFlight`,
   `maxConcurrent`, `saturated`, upstream pool status) — alert on
   `saturated` staying true and on `activeRequests` climbing without bound.

Existing clients (same base URL, `GATEWAY_API_KEYS`, model ids, native
protocols, SSE) need no changes at any replica count.

## SubQ Savant 1.4

SubQ routes use a dedicated additive slot so existing provider route variables are preserved. Set these server-side in the deployment environment:

~~~text
SUBQ_API_KEY=<server-side-secret>
EXTRA_MODEL_ROUTES_JSON_9=[{"id":"subq-savant-1.4","name":"SubQ Savant 1.4","provider":"subq","protocol":"openai-chat","upstreamBaseURL":"https://api.subq.ai/v1","upstreamModel":"subq-savant-1.4","upstreamApiKeyEnv":"SUBQ_API_KEY","timeoutMs":300000,"context_window":4194304,"cost":{"input":0.10,"output":0.50,"cache_read":0.01},"reasoning":{"supported":true,"efforts":["low","high","max"],"mapping":{"type":"openai_effort"}}}]
~~~

## Fireworks Nexus Auto (`auto`)

Fireworks routes use the dedicated additive slot `EXTRA_MODEL_ROUTES_JSON_12` so existing provider route variables are preserved. The same file is committed at [providers/fireworks-nexus.json](providers/fireworks-nexus.json) as the copy-paste source of truth; set it (compacted to one line) server-side in the deployment environment:

~~~text
FIREWORKS_API_KEY=<server-side-secret>
EXTRA_MODEL_ROUTES_JSON_12=[{"id":"auto","name":"Fireworks Nexus Auto","provider":"fireworks","protocol":"openai-chat","upstreamBaseURL":"https://api.fireworks.ai/inference/v1","upstreamModel":"auto","upstreamApiKeyEnv":"FIREWORKS_API_KEY","priority":100,"timeoutMs":300000,"context_window":1048576,"cost":{"input":0.1,"output":0.2,"cache_read":0.003}}]
~~~

Details that matter:

- **Pro/Team can only call `auto`.** Nexus Pro and Team do not include direct access to Fireworks open models: a request naming one (e.g. `glm-latest`, `kimi-k3`) is refused with HTTP 403 — only the Nexus Auto router (`auto`) is accepted. Direct model pinning requires Enterprise. So the public model id and the upstream id are both `auto`. Only the `openai-chat` route is registered (chat responses only, via `POST /v1/chat/completions`); the Responses and Messages routes were removed at the operator's request.
- **The served model varies per turn.** `auto` picks a Fireworks open model per user turn (and can use Anthropic/OpenAI models if those provider credentials are supplied). The upstream response `model` field names the model that actually served the turn (e.g. `deepseek-v4p1-flash-1017-ultrafast`, `glm-5p3-flash`) — that is expected, not a config error. Pricing is operator-set on the route: `cost.input` 0.1, `cost.output` 0.2, `cost.cache_read` 0.003 (USD per 1M tokens), used for the gateway's estimated-spend metrics. Note the served model (and Fireworks' actual charge) still varies per turn — these rates are the gateway estimate, not a Fireworks invoice. `context_window: 1048576` (1M) matches the models `auto` currently serves (e.g. `deepseek-v4p1-flash-*`, `glm-5p3*`, `kimi-k3*`, all 1,048,576 in `GET /inference/v1/models`); a turn routed to a smaller-context model (e.g. 262K class) would still be capped by that upstream model, so treat 1M as the advertised ceiling, not a per-turn guarantee.
- **Auth needs no special casing.** The gateway sends the `fw_...` key as `Authorization: Bearer` for Chat Completions/Responses and as `x-api-key` for Messages; Fireworks accepts it (verified live against all three endpoints, 2026-12-15). Keep `FIREWORKS_API_KEY` server-side only — the route JSON references it by env-var name. A Nexus key does not carry over to Fireworks platform features (deployments, fine-tuning), and a platform key does not carry a Nexus plan.
- **To let `auto` also use Claude/GPT models,** either connect Anthropic/OpenAI Provider Keys on the Fireworks account (no gateway change needed) or add `x-anthropic-api-key` / `x-openai-api-key` to the route's `headers` — those turns then bill to your Anthropic/OpenAI account, not Fireworks. If the account is locked to the US inference region, switch `upstreamBaseURL` to `https://us.api.fireworks.ai/inference/v1` (keep `auto`; it maps to a US twin).
- `timeoutMs: 300000` matches the SubQ route: a harder `auto` turn can land on a reasoning model, so the 120s default is too tight. On Vercel, `maxDuration` still caps the function regardless of this value.


## Marin / DeepSeek V4.1 Flash 1214

Marin routes use the existing additive slot `EXTRA_MODEL_ROUTES_JSON_11`. The file committed at [providers/marin-deepseek.json](providers/marin-deepseek.json) is the source of truth; set it (compacted to one line) server-side:

~~~text
MARIN_API_KEY=<server-side-secret>
EXTRA_MODEL_ROUTES_JSON_11=[{"id":"deepseek-v4.1-flash-1214","name":"DeepSeek V4.1 Flash 1214","provider":"marin","protocol":"openai-chat","upstreamBaseURL":"https://fabric.marin.io/v1","upstreamModel":"deepseek-v4.1-flash-1214","upstreamApiKeyEnv":"MARIN_API_KEY","priority":100,"timeoutMs":300000,"context_window":1048576,"cost":{"input":0.3,"output":1.2,"cache_read":0.006},"reasoning":{"supported":true,"efforts":["none","low","high","max"],"default_effort":"high","mapping":{"type":"openai_effort"}},"pricing_schedule":{"timezone":"UTC","tiers":[{"name":"off-peak-holiday","days":[1,2,3,4,5],"include_dates":["2026-01-01","2026-01-02","2026-02-16","2026-02-17","2026-02-18","2026-02-19","2026-02-20","2026-04-06","2026-05-01","2026-05-04","2026-05-05","2026-06-19","2026-09-25","2026-10-01","2026-10-02","2026-10-05","2026-10-06","2026-10-07"],"windows":[{"start":"00:00","end":"12:00"},{"start":"12:00","end":"00:00"}],"rates":{"input":0.15,"output":0.6,"cache_read":0.003}},{"name":"off-peak","windows":[{"start":"00:00","end":"01:00"},{"start":"04:00","end":"06:00"},{"start":"10:00","end":"00:00"}],"rates":{"input":0.15,"output":0.6,"cache_read":0.003}},{"name":"off-peak-weekend","days":[0,6],"exclude_dates":["2026-01-04","2026-02-14","2026-02-28","2026-05-09","2026-09-20","2026-10-10"],"windows":[{"start":"00:00","end":"12:00"},{"start":"12:00","end":"00:00"}],"rates":{"input":0.15,"output":0.6,"cache_read":0.003}}]}}]
~~~

- **Fully env-driven, per route.** The peak/off-peak behaviour exists ONLY because this route JSON includes `pricing_schedule`; a sibling route such as `deepseek-v4.1-flash-1017` without the field bills flat at its `cost` in every window. No model-name detection in code. Add the same field to another route (or edit rates/dates) with no code change.
- **Base `cost` is peak** ($0.30 / $1.20 / $0.006 per 1M) -- the safe, highest default. The tiers carry **explicit absolute off-peak rates** ($0.15 / $0.60 / $0.003); nothing is derived by multiplier arithmetic.
- **Peak windows** (UTC): Mon-Fri 01:00-04:00 and 06:00-10:00. Weekends and Chinese 2026 public holidays are off-peak all day; the six make-up working weekends remain peak. `timezone` can be any IANA zone; `exclude_dates`/`include_dates` accept only real `YYYY-MM-DD` dates.
- **Fail-safe:** malformed schedule / bad timezone / unmatched time bills peak, never a silent discount. Time is the gateway's own clock at request start -- no client input can influence it. `costOf` and `/v1/models` `cost` follow the regime; request logs carry `pricingTier`.
- **Reasoning** (Marin docs 2026-12-16: "optional; can be turned off"): `reasoning: { supported: true, efforts: ["none","low","high","max"], default_effort: "high", mapping: { type: "openai_effort" } }` -- Entry's `reasoning_effort` passes through, unsupported values are stripped. Reasoning tokens count toward `max_tokens`.
- Context 1,048,576; text+image input; tools + structured output. Auth: `Authorization: Bearer $MARIN_API_KEY` (or `x-api-key`), base URL `https://fabric.marin.io/v1`.

### Route env slots

`MODEL_ROUTES_JSON`, `EXTRA_MODEL_ROUTES_JSON`, and `EXTRA_MODEL_ROUTES_JSON_2` .. `EXTRA_MODEL_ROUTES_JSON_22` are all additive and accept either an array of routes or a single route object. Slots 13..22 are now reserved/generic so a new provider can be registered with env only -- no server.js edit needed. (Fireworks Nexus is slot 12; Marin is slot 11.)

## Cloudflare Workers deployment

The gateway also runs as a Cloudflare Worker via `worker.js` + `wrangler.jsonc`.
Cloudflare's `cloudflare:node` `httpServerHandler` runs the existing Express app
in `server.js` inside the Worker, so every route, SSE stream and auth rule is
unchanged.

- `RUNTIME=cloudflare` (set in `wrangler.jsonc`) makes `server.js` skip the
  Node-only pieces: the undici connection pool, top-level model discovery and
  its `setInterval`, and `app.listen`/SIGTERM handling.
- `shims/iconv-lite.js` replaces `iconv-lite` (aliased in `wrangler.jsonc`),
  which otherwise fails to load inside workerd through express's body-parser.
  On Workers a small dependency-free body parser (`workersBodyParser` in
  `server.js`) replaces `express.json` / `express.text`.
- Deploy: `npm run deploy:cloudflare` (Wrangler) or push to `main` with the
  Worker connected to this repo. Secrets are Worker secrets (`wrangler secret
  put NAME` / dashboard), the same names the gateway already reads from env
  (`GATEWAY_API_KEYS`, `METRICS_BEARER_KEY`, the `EXTRA_MODEL_ROUTES_JSON_*`
  slots, provider keys, ...).

### Image generation (explicit opt-in)

See [Image generation](docs/IMAGE-GENERATION.md) for the separate image
catalog, durable no-replay operation fence, fixed per-image customer tariffs
and provider cost controls. The ready-to-configure, **disabled by default**
[Conifer GPT Image 2.6 Flare and Sunburst JSON](providers/conifer-images.json)
belongs in `IMAGE_MODEL_ROUTES_JSON`, not a token model route slot.
