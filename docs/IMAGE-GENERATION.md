# Image generation: explicit gateway models and priced operations

Image generation is a separate capability, not a text model's vision flag.
The image gateway is disabled until explicitly activated. No paid request is
needed to configure or list models.

## Configure Conifer GPT Image 2.6 Flare and Sunburst

Copy the JSON array in [providers/conifer-images.json](../providers/conifer-images.json)
into a new **IMAGE_MODEL_ROUTES_JSON** environment variable. Do not overwrite
the numbered token model route arrays. Keep **CONIFER_API_KEY** in the gateway's
server-only secrets; the JSON contains its name, never its value.

The publicly readable [Conifer catalog](https://gateway-api.conifer.build/v1/catalog)
listed both IDs on 2026-12-27. The output-only size/quality estimates and
example Entry retail tariffs are below; the provider can also charge prompt
tokens ($5/M text input, $8/M image input; text/image output $30/M).
The console's $0.0199/picture is the rounded low landscape/portrait
output estimate, **not the full cost of every quality/size**.

| Quality | Size | Flare output estimate | Sunburst output estimate | Example retail + separate provider ceiling |
|---|---|---:|---:|---:|
| Low | 1024×1024 | $0.02472 | $0.02472 | $0.030 |
| Low | 1536×1024 / 1024×1536 | $0.01992 | $0.01992 | $0.025 |
| Medium | 1024×1024 | $0.04347 | $0.04347 | $0.050 |
| Medium | 1536×1024 / 1024×1536 | $0.03396 | $0.03396 | $0.040 |
| High | 1024×1024 | $0.05274 | $0.05268 | $0.060 |
| High | 1536×1024 / 1024×1536 | $0.04059 | $0.04116 | $0.050 |

The examples expose nine explicit priced pairs per model, defaulting only
omitted size/quality to 1024×1024/low. Each row has its own
`retail_cost_usd` (what the customer pays for a validated generation),
`provider_max_cost_usd` (independent hard cap), and separately documented
`image_output_estimate_usd` (output-only provider estimate, not invoiced
cost). The cap is equal to the retail price in these examples to limit
subsidy risk; either can be configured explicitly. A prompt-inclusive worst
case above the selected provider ceiling is rejected before hold/send per
Conifer's [API reference](https://www.conifer.build/docs/gateway/api/).
A long prompt can therefore fail even with low quality. This is an
activation gate, not a reason to widen the ceiling: these example cap-minus-
output estimates are only $0.00508–$0.00941. At the listed $5/M text-input
rate that is about 1,016–1,882 hypothetical input tokens **if no other meter
or worst-case adjustment applies**. Actual Conifer preflight/tokenization
for images is not documented as an exact prompt-length formula. The
16 KiB gateway prompt bound is a transport limit, not a guarantee that
a prompt fits the provider cap. Long UTF-8 strings must not be priced by
character/byte count or silently truncated. Do not silently
increase the cap, change the requested quality, resize, or substitute
another model. Enable additional provider-supported qualities (including
extra-high/max where documented) only with a real price quote for each
supported size/quality pair. Never extrapolate prices from another quality.

Official OpenAI [image generation schema](https://developers.openai.com/api/reference/resources/images/methods/generate)
documents this nonstreaming request shape and that GPT Image returns base64
by default. Do not add deprecated `response_format` to GPT Image routes.
Flare and Sunburst are independent catalog IDs; the gateway never substitutes
one for the other. The public catalog proves model listing, not the user's
workspace entitlement. Verify the authenticated catalog and billing policy
before enabling. Conifer's older models prose lagged its public catalog.

### Safe activation sequence

1. Verify the gateway deployment and Entry's admin selection + durable
   pre-dispatch credit reservation/settlement path against fixtures.
2. Apply all three additive SQL migrations
   [0001-image-operation-fence.sql](../migrations/0001-image-operation-fence.sql),
   [0002-image-operation-quote.sql](../migrations/0002-image-operation-quote.sql),
   and [0003-image-preflight-refusal.sql](../migrations/0003-image-preflight-refusal.sql)
   to a shared durable Neon database through the operator's normal migration
   process. Set gateway-only `GATEWAY_IMAGE_DATABASE_URL` to that database;
   if omitted, the existing `GATEWAY_METRICS_DATABASE_URL` is used. All
   replicas and rollouts must use **the same durable operation table**.
   Never redirect a live deployment to an empty database, truncate or
   automatically expire operation claims. The operation store is fail-closed;
   the existing fail-open metrics path is not its authority.
3. Verify the gateway key/provider host policy. If `UPSTREAM_HOST_ALLOWLIST`
   is configured, append `gateway-api.conifer.build` while preserving other
   existing hosts. Conifer-specific headers are sent only to its canonical
   HTTPS origin/path. No provider key is ever sent to an image URL or redirect.
4. After both systems and authenticated provider eligibility are verified,
   set each intended route's `enabled: true` and
   `GATEWAY_IMAGE_GENERATION_ENABLED=1`. Keep disabled otherwise.
   Missing provider credentials, missing image DB configuration, and
   colliding text/image model IDs hide the image model and reject the request.
   Missing migration/DB outage prevents dispatch; a configured model in the
   catalog is not a guarantee of upstream health or database readiness. The matrix
   claim itself fails closed if migration 0002 is missing. Migration 0003 is
   required for affirmative refusal settlement/lookup; an unpersisted refusal
   is unresolved, never permission to release a customer hold.
5. Select the model in Entry's admin image-generation default, not in the
   text-model selector. Entry owns customer admission and wallet settlement.
   This gateway key is server-to-server; never put it in the browser.

No migration, paid canary, or deployment activation is performed by
this implementation or its tests.

## API contract

Authenticated `GET /v1/models` includes enabled image entries separately:
`modelType: "image"`, `protocols: ["openai-images"]`, and for the explicit
quality matrix:

```json
{
  "id": "example-image-model",
  "cost": {"image": 0.03},
  "image_sizes": ["1024x1024", "1536x1024"],
  "image_qualities": ["low", "high"],
  "image_default_size": "1024x1024",
  "image_default_quality": "low",
  "image_quote_version": "<64-character SHA-256 from live catalog>",
  "image_tariffs": [
    {"size": "1024x1024", "quality": "low", "cost_usd": 0.03},
    {"size": "1536x1024", "quality": "high", "cost_usd": 0.05}
  ]
}
```

The legacy `cost.image` field is **the exact default pair's retail tariff**,
not a minimum or uniform price. `image_sizes` and `image_qualities` are
discovery lists, not a Cartesian product; only listed pairs are supported.
The gateway exposes retail offers, not provider addresses, caps, output
estimates or actual provider cost. The SHA-256 version canonically binds
all tuples, defaults and relevant private upstream policy (no secret value)
using integer microdollars and stable ASCII row ordering. Reordering rows
does not affect the version; changing provider model, cap, retail tariff,
defaults or format invalidates an old quote even if a selected price did
not change. Image routes cannot be used through chat, Responses or native
text-generation endpoints, never inherit token rates, and are not admitted
by automatic discovery or aliases.

`POST /v1/images/generations` uses the gateway inference bearer key.
This is an OpenAI Images-style JSON interface with explicit Entry billing
extensions. Read the current selected model's exact tuple and quote version
from its authenticated catalog before reserving customer credit:

```json
{
  "model": "gpt-image-2.6-flare",
  "prompt": "A simple editorial illustration of a red bicycle",
  "n": 1,
  "size": "1024x1024",
  "quality": "high",
  "max_cost_usd": 0.06,
  "image_quote_version": "<exact version from live selected model>"
}
```

Send `Idempotency-Key` as a unique, opaque operation ID (16–128 ASCII
letters, digits, underscores or hyphens; use a random ID or stable opaque
digest of an authoritative generation operation). Never send a user email
or prompt as the key. The quote version and cost authorization must
**exactly equal** the current configured selected tuple. Any mismatch fails
before the claim/provider call; Entry must refresh and obtain new authorization
instead of replaying through a new model/quality. Omitted size or quality uses
its explicitly configured default; if that exact pair does not exist, or the
caller specifies an unsupported pair, reject before reservation/dispatch.
A caller cannot choose an arbitrary provider, URL, cap, output format, count
(other than one), or unpriced quality. The selected provider quality and size
are sent exactly; explicit upstream quality/size/output-format contradictions
are rejected. No claim is made that the subjective visual quality of a PNG
can be independently measured when provider metadata is absent.

Existing fixed-quality configs (old `cost.image`, `image_sizes`,
`image_default_size`, optional pinned `image_quality`, separate provider
cost estimate/cap) remain valid and expose the old catalog shape. Their old
request/receipt contract remains supported; an explicit quality must match
the pinned quality, and no quality can be selected when not pinned. Never
mix a fixed pricing/quality control with `image_tariffs`; migrate to the
explicit tuple schema for selectable qualities. This backward-compatible
boundary does not allow a new matrix route to accept an old unversioned
request.

Success is one validated base64 PNG, with an exact gateway receipt:

```json
{
  "id": "gwi_<unique-receipt-id>",
  "operation_id": "<the-opaque-operation-id>",
  "model": "gpt-image-2.6-flare",
  "created": 1798380000,
  "size": "1024x1024",
  "quality": "high",
  "image_quote_version": "<exact version from live selected model>",
  "data": [{"b64_json": "<PNG base64>"}],
  "usage": {"images": 1, "cost_usd": 0.06}
}
```

The gateway uses integer microdollars for the tariff, not provider-supplied
usage, caller-supplied price, token estimates or a chat model's rates.
Entry must attach the receipt exactly once to the chat operation and save
the validated image before finalizing customer usage. The operation response
is not replayable by this gateway: failure/timeout/disconnect/malformed
image/lost receipt acknowledgment never causes another paid dispatch with
the same operation. Conifer itself documents that replays of whole responses
larger than 1 MiB cannot return the original image, so do not rely on upstream
idempotency recovery.

The durable gateway claim is global to the opaque operation ID, independent
of credential rotation or provider/model changes. It is inserted atomically
before dispatch; lost claim acknowledgment fails closed. Matrix claims
persist the immutable selected size, quality, quote version, retail microdollars,
and chosen provider budget microdollars/basis. Legacy fixed claims remain
compatible with the original migration and never synthesize a version.
A successful
settlement updates the exact claim before any success receipt is returned.
The table retains a metadata-only `dispatched`, `succeeded` or `uncertain`
state plus explicit provider_refused_before_dispatch for the narrowly
verified refusal below (succeeded means verified provider image/receipt, not proven client
delivery). There is no generic replay or lease-expiry reset; any later
reconciliation must inspect the durable record and provider receipts, never
regenerate the old operation. No prompt, image bytes, provider secret or
customer identity is stored. Provider images are not returned as URLs.

Conifer's documented request ID and matching served-model evidence are
required for a positive Conifer receipt. Its known cost in nanodollars
(header or matching whole-response router cost, when available) is saved
separately in the operator's operation record, never charged to the customer
as the configured tariff. Missing actual charge remains unknown. Explicit
cost disagreement, cap violation, replay, or model mismatch refuses a positive
receipt. Gateway metrics use known provider cost when reported; otherwise
the selected provider cap (Conifer) or generic provider estimate, including
uncertain dispatch, as conservative budget estimates, not an invoice.
The existing global daily estimated spend guard is best effort and is not
a hard distributed customer limit.

All image responses are no-store; errors contain generic availability or
request/price/size messages and a gateway correlation ID, not provider
configuration/errors or secret names. No automatic retry of a failed
operation, even for 429 or 5xx.

## Affirmative pre-dispatch refusal, never inferred from failure

The current canonical Conifer gateway
[API reference](https://www.conifer.build/docs/gateway/api/),
[billing](https://www.conifer.build/docs/gateway/billing/), and
[data policy](https://www.conifer.build/docs/gateway/data/) documentation
specify a typed 422 **no_eligible_model** for an eligibility preflight
refusal before funds are held or a request is sent to a provider. Their
[errors contract](https://www.conifer.build/docs/gateway/errors/) defines
the OpenAI JSON envelope/status/type and matching request-ID headers.
This signal may mean a cost ceiling, data policy, or no eligible host:
**the gateway does not claim which** because there is no documented
machine-readable reason/price breakdown for that distinction. Older
Conifer SDK/API documentation describes a different 402 ceiling error;
that outcome is not accepted as proof on this canonical profile.

The gateway accepts this evidence only for the explicitly configured
canonical HTTPS Conifer endpoint on a versioned matrix quote, exact
HTTP 422, documented error.type = "invalid_request_error",
error.code = "no_eligible_model", complete JSON envelope and valid
matching error.request_id / x-conifer-request-id. Conflicting
request IDs, positive or malformed cost headers, any replay/served-model/
committed-answer evidence, unknown envelope shapes, missing IDs, generic
422/502, timeout, body overflow, or legacy fixed requests are unresolved.
An absent charge alone proves nothing. Provider error JSON is bounded
to 64 KiB and its message/figures/details are never returned or stored.
No prompt or image bytes are recorded.

Only after the **exact durable operation/quote record** has been updated
to provider_refused_before_dispatch with its canonical provider refusal
code and zero provider cost does the gateway return HTTP 422 with an
affirmative receipt. Its customer-facing message is intentionally neutral.

    {
      "error": {
        "type": "ImageGenerationError",
        "code": "image_preflight_refused",
        "message": "Image generation could not be started.",
        "requestId": "gwi_<original-receipt-id>"
      },
      "receipt": {
        "id": "gwi_<original-receipt-id>",
        "operation_id": "<original-opaque-operation-id>",
        "model": "gpt-image-2.6-flare",
        "size": "1024x1024",
        "quality": "high",
        "image_quote_version": "<original-authorized-version>",
        "quoted_cost_usd": 0.06,
        "status": "provider_refused_before_dispatch",
        "usage": {"images": 0, "cost_usd": 0}
      }
    }

Entry must compare receipt identity to the x-gateway-request-id header,
validate the exact stored operation ID, model, size, quality, version,
original quoted tariff, affirmative status and zero usage before releasing
the specific credit hold. Do not release a hold on generic errors, absent
receipts, a failed DB update, mismatched proof, or an unknown provider
outcome. The paid operation fence remains claimed forever even on known
non-dispatch: the same operation cannot generate a new image.

For a lost network/settlement acknowledgment, use the read-only,
authenticated **POST /v1/images/operation-status** endpoint with the **same**
Idempotency-Key, gateway bearer key, and original exact tuple/quote:

    {
      "model": "gpt-image-2.6-flare",
      "size": "1024x1024",
      "quality": "high",
      "image_quote_version": "<original-authorized-version>",
      "max_cost_usd": 0.06
    }

No prompt, user identity, or other query fields are accepted. HTTP 200
returns only an object containing the same affirmative receipt from an
exact, durably settled refusal, with its original receipt ID header.
The endpoint does not consult today's catalog or rerun a provider;
it works for a known refusal even after that image model is disabled or
its prices change. Any other outcome, missing/mismatched key/tuple/price/
version, unavailable DB, or prior successful generation is unresolved and
cannot retrieve an image. A committed refusal update with lost
acknowledgement can therefore be confirmed without spending again. A lost
update that did not commit cannot be inferred from a remote 422; retain
the hold for later authorized reconciliation.

The short/near-ceiling/long 12,000-byte UTF-8 fixtures deliberately model a
synthetic provider's token counts to exercise this boundary, including the
exact cost cap and refusal wire. They are **not measured Conifer tokenizer
behavior or a paid validation**. Keep both example routes disabled until
actual workspace entitlement and the selected-cap behavior are verified
within Entry's approved rollout budget.

## Additional providers

A provider serving the documented OpenAI-compatible JSON image generation
wire with base64 PNG output can be added as another explicit unique-model
route in the dedicated array without a code change. Configure its own
HTTPS base, model, secret-reference name, auth style if needed
(`bearer`, `x-api-key`, `x-goog-api-key`), explicit
`image_default_size`, `image_default_quality`, `image_tariffs` rows each
with `size`, `quality`, positive `retail_cost_usd` and separate positive
`estimated_provider_cost_usd`, and supported response format. A generic
provider route does not accept Conifer-only cap/billing headers. Keep
provider-only output estimates separate if available. A matrix must provide
only real supported size/quality pairs; never infer an unsupported pair.
The old fixed schema remains supported for fixed-quality providers. For a legacy-compatible provider that *requires*
`response_format: "b64_json"`, configure `image_response_format:
"b64_json"`; a provider that supports the OpenAI GPT output-format
parameter can instead use `image_output_format: "png"`. Configure neither
if the provider explicitly documents PNG base64 as its default. These two
format controls cannot be combined. Generic providers require their exact
public HTTPS hostname in the operator's existing `UPSTREAM_HOST_ALLOWLIST`
(the allowlist applies to other gateway routes too). The trust boundary is
operator-controlled provider hosts; private/literal/non-HTTPS host configs,
URL credentials/query parameters, and outbound redirects are rejected.
Generic estimates are not enforceable upstream caps: confirm actual provider
pricing and quota policy first. For providers with different native/async
protocols (for example Google's interactions image response or a polling job
API), build a dedicated validated adapter; do not pretend they are OpenAI
Images-compatible. URL-only outputs, SVG/GIF/JPEG/WebP and arbitrary
upstream headers/payloads are not accepted by this V1.

The V1 PNG verifier checks exact dimensions, critical chunks, CRCs, static
non-interlaced 8-bit RGB/RGBA/grayscale formats, and bounded inflate scanlines
with valid filters. Request body limit is 32 KiB, prompt maximum 16 KiB,
upstream JSON 8 MiB, PNG 6 MiB, decoded scanlines 20 MiB. Vercel additionally
caps returned base64 at 4,000,000 characters (below its 4.5 MB buffered
response ceiling). An oversize result fails safely, but the provider may
already have charged; never retry automatically. To protect memory, Cloudflare
allows one image handler per isolate, Node/Vercel defaults to two (configurable
through `MAX_CONCURRENT_IMAGE_REQUESTS`, clamped to four). The gateway
per-operation timeout is capped at 240s; the sample uses 120s. Higher resolution or additional qualities require explicit supported pairs
and validated pricing; additional formats, streaming and native APIs need
new verified adapters, not blind forwarding.

## Tests

`node --test image-generation.test.js` runs actual Express endpoint requests
with mocked provider and Neon HTTP boundaries, including concurrent duplicate
claim, uncertain DB acknowledgments, provider failure/timeout/oversize/URL,
catalog policy, stale/versioned quote rejection, sparse tuple matching, exact quality
forwarding, selected provider cap, no cache, no retry, exact customer price and provider evidence, typed preflight refusal
versus ambiguous errors, durable proof/status lookup, and lost settlement
acknowledgment.
The optional same-test local PostgreSQL adapter accepts an explicit
`ENTRY_GATEWAY_IMAGE_TEST_PG_MODULE` (local pg module path) and
`ENTRY_GATEWAY_IMAGE_TEST_PG_URL` pointing only to a disposable database
`127.0.0.1/entry_gateway_image_test`; it applies the migration and executes
the actual emitted claim/settlement SQL. Never point this disposable fixture
at real user data.
