<div align="center">

# Entry Gateway

**One API. Your models. Your infrastructure.**

A config-driven AI gateway built for [Entry Agents](https://entry-agents.dev), with native protocol routing, streaming, and usage observability.

![Node.js](https://img.shields.io/badge/Node.js-22%2B-339933?style=flat-square&logo=node.js&logoColor=white)
![Express](https://img.shields.io/badge/Express-000000?style=flat-square&logo=express&logoColor=white)
![PostgreSQL](https://img.shields.io/badge/PostgreSQL-4169E1?style=flat-square&logo=postgresql&logoColor=white)
![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers-F38020?style=flat-square&logo=cloudflare&logoColor=white)

[Quick start](#quick-start) · [API](#api) · [Routing and pricing](#routing-and-pricing) · [Deploy](#deploy)

</div>

Entry Gateway lets applications use a single inference credential while keeping provider keys on the server. Register models through configuration, rather than editing every consuming application.

- **Native APIs:** OpenAI Chat Completions and Responses, Anthropic Messages, and Gemini generate/streamGenerateContent.
- **Routing:** priority-ordered compatible upstreams, protocol-scoped aliases, configurable deadlines, and circuit breakers. No cross-protocol payload translation.
- **Streaming:** preserves native responses, tracks terminal outcomes, and does not retry another upstream after response bytes are committed.
- **Accounting:** token usage, cache reads/writes where reported, configured rates and pricing schedules, latency and request correlation. Image generation is a separate, optional contract.
- **Operations:** health checks, rate and concurrency controls, and a separate authorization boundary for metrics.

```mermaid
flowchart LR
    Client["Entry / API client"] --> Gateway["Entry Gateway"]
    Gateway --> Routes["Model + protocol routing"]
    Routes --> Providers["AI providers"]
    Gateway --> Metrics[("Usage / circuit breakers")]
    Operator["Authorized operator"] --> Metrics
```

## Quick start

Install a maintained Node.js release (22 or newer) and clone the repository:

```sh
git clone https://github.com/thirdbase1/entry-gateway.git
cd entry-gateway
npm ci
```

Configure a private, untracked local environment file or your host's secret store. Use your own provider account and a newly generated gateway key. Keep these credentials independent.

| Variable | Purpose |
| --- | --- |
| `GATEWAY_API_KEYS` | Comma-separated inference keys. Required. |
| `MODEL_ROUTES_JSON` | JSON route objects defining available models. |
| `PROVIDER_API_KEY` | Example provider key; use the env name referenced by the route. |
| `METRICS_BEARER_KEY` | Separate server-only metrics credential (or configured workload identity). |
| `GATEWAY_METRICS_DATABASE_URL` | PostgreSQL metrics store; without it, metrics and breaker state are in memory and not shared across replicas. |

Example value for `MODEL_ROUTES_JSON` (illustrative provider URL, model and rates; substitute your provider's actual values):

```json
[
  {
    "id": "example-chat",
    "protocol": "openai-chat",
    "provider": "example",
    "upstreamBaseURL": "https://api.provider.example/v1",
    "upstreamModel": "provider-model-id",
    "upstreamApiKeyEnv": "PROVIDER_API_KEY",
    "priority": 100,
    "cost": { "input": 1, "output": 2 }
  }
]
```

Start with your settings loaded into the process environment:

```sh
npm start
curl http://localhost:8787/health/live
```

From a separate trusted terminal, with your own inference key in `ENTRY_GATEWAY_KEY`:

```sh
curl http://localhost:8787/v1/models \
  -H "Authorization: Bearer $ENTRY_GATEWAY_KEY"
```

Use an authorized model returned by the catalog in your application's existing SDK. Inference may cost money; review configured provider rates and set a provider-side spending limit before running requests. Never place credentials in browser code or commit them.

## API

| Method and path | Purpose |
| --- | --- |
| `GET /v1/models` | Authenticated model catalog and capability metadata |
| `POST /v1/chat/completions` | OpenAI Chat Completions |
| `POST /v1/responses` | OpenAI Responses creation (not the full management API) |
| `POST /v1/messages` | Anthropic Messages |
| `POST /v1beta/models/{model}:generateContent` | Gemini generation; also supports `streamGenerateContent` |
| `POST /v1/images/generations` | Image generation when separately enabled and configured |
| `GET /health/live` · `GET /health/ready` | Process liveness and route readiness |
| `GET /metrics` · `GET /v1/debug/routes` | Restricted operational information |

Inference uses a gateway key. Metrics and route debug require a dedicated metrics credential or correctly configured OIDC workload identity; inference credentials do not authorize these views. The gateway is API-only: the old HTML dashboard and landing paths return HTTP 410.

## Routing and pricing

Register multiple routes under one public model ID for compatible upstream fallback. Lower `priority` values run first. `aliases` add alternative public IDs to the same native route. Additional route objects can be supplied using env slots `EXTRA_MODEL_ROUTES_JSON` and `EXTRA_MODEL_ROUTES_JSON_2` through `_22`; Node also supports configured model discovery.

Optional route evidence: assign a fresh **nonsecret UUID** as `evidenceRouteId` to each configured provider route and set `evidenceRevision` to a positive integer. Increment the revision when its upstream/account/model, credential binding, request or cache policy changes. Duplicate IDs, invalid annotations and missing tariffs produce no evidence. Existing routes work unchanged without annotations.

The authenticated language catalog exposes `route_evidence_by_protocol` only for an unambiguous single candidate. A committed response identifies its actual annotated route with `x-gateway-route-identity`, `x-gateway-route-revision` and `x-gateway-tariff-identity`; the tariff reflects request-start rates, including context/cache tiers and billing multiplier. These are opaque identifiers, never a client-supplied route selector. A fallback chain is not a prediction of its winner. Existing structured request and upstream-failure logs include the exact annotated attempt evidence, without creating new persisted metrics buckets or changing billing. Evidence does not prove task quality, actual cache reuse, vendor checkpoint identity or streaming completion. Verify terminal outcome and actual usage before using evidence to rank models.

**A model ID is not a price promise.** A trailing `:free` on a configured ID is normalized for the public catalog, while the provider's native ID is preserved. Canonical IDs retain normal configured routing, including paid fallback. Explicit legacy requests ending in `:free` are restricted to actual `:free` upstream IDs with explicit zero input/output rates, no nonzero optional rates and no pricing schedules or tiers; otherwise they return an error. This protects against configured paid fallback, not unexpected provider charges. For no-cost-only offerings, use dedicated public IDs without paid fallback and verify provider terms before advertising them.

Token prices in route `cost` objects are configured USD amounts per million tokens. The catalog describes configured route metadata, not a guaranteed quote for every fallback. Accounting can include route-specific context tiers, cache usage and time-dependent pricing. Estimated spend is not a provider invoice, and incomplete usage may prevent a reliable estimate. Reconcile against provider billing; check any applicable route billing multiplier.

An optional daily spend brake (`MAX_DAILY_SPEND_USD`) is based on recorded estimated spend. It is not a hard limit: concurrent requests can overshoot and an unavailable metrics store can disable the check. Use provider-side limits as well.

## Deploy

- **Node/Docker:** use the supplied Dockerfile or a managed Node process. Default port: 8787. Inject secrets at runtime, restrict access with HTTPS ingress, and monitor both liveness and readiness.
- **Cloudflare Workers:** a Worker entry point and Wrangler config are included. Configure your own account and Worker name, then store credentials as Worker secrets. Review provider timeouts and runtime quotas before deploying with `npm run deploy:cloudflare`.
- **Vercel:** the serverless API adapter and configuration are included. Set environment variables in your own project and verify the selected plan's duration and concurrency limits.

Enable image generation only after following [the image generation guide](docs/IMAGE-GENERATION.md), including its dedicated routes, pricing and database migrations. Do not enable paid features until their accounting and provider limits have been verified.

## Development

[Gateway v2 development](docs/GATEWAY-V2.md) describes the staged modular architecture and credential-free local conformance harness. The current production entry points are unchanged.

```sh
npm test
npm run test:security
```

Read [the architecture decision record](docs/ARCHITECTURE.md) for historical context; this README describes the current API contract. [Provider route examples](providers/) are configuration templates, not assertions of current pricing or availability.

Built for [Entry Agents](https://github.com/entryagents/entry-agents).

### Native decision models (optional)

The native decision API is separate from language inference. `GET /v1/decision-models` exposes the available decision model to an enrolled key; `POST /v1/systemone` classifies bounded state and questions. It does not produce chat completions or replace the user's selected model.

The feature is disabled by default. An operator must provision a separate durable PostgreSQL database, apply the [decision budget migration](migrations/0004-decision-budget.sql), and configure the dedicated decision database URL (`GATEWAY_DECISION_DATABASE_URL`), upstream SubQ credential (`SUBQ_API_KEY` by default), explicit decision-key enrollment (`GATEWAY_DECISION_ALLOWED_KEY_HASHES`), and a lifetime per-key decision budget (`GATEWAY_DECISION_PER_KEY_CAP_USD`). Keep `GATEWAY_DECISIONS_ENABLED=0` until deployment and accounting are verified. The configured cap applies only to this decision endpoint, not the language APIs. Unknown provider outcomes retain their reservation; the gateway never retries or silently switches providers. Estimates use baseline list pricing, not provider invoices. Aggregate estimated spend includes known input-token costs only for decisions; uncertain reservations remain in the authoritative decision ledger and are logged as conservative holds. If an upstream host allowlist is configured, it must explicitly permit the fixed SubQ host.

Keep credentials in your deployment secret store. Use only synthetic, consented inputs for evaluation until your application has its own admission, privacy and settlement integration.
