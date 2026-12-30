# Language cost coverage and bounded dispatch

The language proxy continues to return the upstream response body and existing
status/header behavior. It does not promise that configured token tariffs are a
provider's actual bill. `x-gateway-route-identity`, revision and tariff evidence
identify the selected route; they are not a receipt or an authorization to spend.

## Estimate coverage

Request logs now distinguish:

- `complete_estimate`: both required token totals and applicable tariff are known,
  the terminal response was observed, and no separate native cache effect or
  asynchronous Responses operation was observed. This is a token-price estimate,
  not an invoice or proof of a provider-wide spending cap.
- `partial_lower_bound`: only known, priced components were recorded. Missing or
  malformed usage, an unavailable applicable tariff, interrupted execution,
  asynchronous completion, or separately attempted native Gemini caching can
  leave unobserved cost. A known partial zero does not imply a free request.
- `unverified`: no defensible estimate; `estimatedCost` is null. Explicitly
  reported zero totals plus known tariffs still yield a genuine zero estimate.

`/metrics` retains the numeric `estimatedSpend` for compatibility and the existing
best-effort daily guard. Treat it as the **sum of recorded estimated amounts**, not
as a complete spend total while coverage is partial/unknown, and never as actual
provider charges. Each existing global/provider/model and daily bucket has an
additive `costCoverage` object containing `completeEstimate`, `partialLowerBound`
and `unknown` request counts. Historical/old-version writers and unclassified
non-language attempts remain unknown, even if positive estimates were already
recorded. Counts that do not reconcile to the request total are reported as all
unknown. No per-request rows or additional buckets are created. Migration 0005
adds two constant-default counters and is idempotent. Existing databases may
run new code before migration: the schema initializer detects both counters on
both tables and otherwise writes the original legacy SQL, preserving durable
requests and spend with coverage unknown. It does not auto-alter existing tables.
After migration, restart workers so the capability is detected; mixed older
writers continue working but do not increase coverage counters.

## Why bounded language dispatch is not enabled

A configured `context_window` and body-byte limit are not an authoritative token
or spending cap. `/v1/models` currently exposes a catalog, not an exact immutable
operation quote; normal requests can have provider routing, fallback attempts,
cache accounting, time/context pricing tiers, and separately created native cache
objects. Neither a response header nor a token estimate proves all upstream
charges. In particular, Fireworks [Nexus Auto](https://docs.fireworks.ai/nexus)
selects models by turn and reports savings retrospectively. Its
[OpenAI compatibility contract](https://docs.fireworks.ai/tools-sdks/openai-compatibility)
describes output-token controls, not an exact per-operation maximum charge. The
checked-in Auto route is therefore not suitable for a fixed-tariff bounded pilot.
Do not enroll a route merely because its configured price and context window look
cheap.

A managed pilot needs an independently verified fixed-model/provider route,
provider-enforced maximum operation cost or a contractual/input-output/cache
bound covering all chargeable work, and a durable receipt contract. The minimal
sequence is:

1. Before the client reserves credit, authenticate the exact prepared request and
   quote an immutable operation id, model/route revision, tariff, normalized
   request digest, input and output limits, expiry and conservative maximum.
   Disallow unsupported modalities, provider tools, background work, redirects,
   separately paid cache creation or other unbounded effects. Do not confuse
   a catalog rate with a provider-guaranteed maximum.
2. Atomically bind the enrolled owner/key and unique operation to the quote in a
   durable store. Only an exact committed one-shot claim permits upstream
   dispatch. One route, one upstream attempt; no fallback or silent paid retry.
3. Authenticate a durable lookup for the same operation and owner/key. A complete
   receipt must distinguish known cost (including known zero) from unresolved
   outcomes and bind the same immutable identity and original quote. Pending,
   timeout, transport ambiguity or lost acknowledgement stays reserved and cannot
   be replayed. No estimate is promoted to verified provider cost.
4. Entry uses that actual receipt to settle its owner-scoped shared credit hold
   once, atomically with its canonical language-operation journal and associated
   usage. Legacy debit paths must not participate in the same operation. Other
   paid producers must share admission authority before paid-image activation.

No bounded route, new public operation endpoint or feature flag is enabled by this
change. Coverage is an observation improvement, not admission authority.
