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
listed both IDs on 2026-12-27. Its low-quality landscape/portrait output
estimate was $0.01992, rounded to $0.0199 in the console; square low was
$0.02472. Both models' listed text input rate was $5/M tokens; image input
$8/M; text/image output token rates $30/M. The output-size estimates do
not establish the full prompt-inclusive cost of any given request.

The example pins low quality, supports square/landscape/portrait, sets
**customer tariff** = $0.03/image, and **provider cost ceiling** = $0.03
(30,000,000 nanodollars). The tariff and ceiling are separate configurable
values. They are intentionally not equal to an output-only estimate.
A prompt-inclusive worst-case quote above the provider ceiling is rejected
by Conifer before any hold or provider dispatch, per its
[API reference](https://www.conifer.build/docs/gateway/api/). A long prompt
can therefore be rejected even at low quality. Do not silently increase
the cap or change the model. Review prices and margins before increasing
either value. A landscape/portrait-only cheaper configuration can use
a different fixed tariff/cap and remove square size from the sizes and
output estimates, choosing a supported default; avoid claiming $0.0199
is the full cost. Medium/high/extra-high/max quality are deliberately not
available through these pinned low-quality routes.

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
2. Apply the additive SQL migration
   [0001-image-operation-fence.sql](../migrations/0001-image-operation-fence.sql)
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
   catalog is not a guarantee of upstream health or database readiness.
5. Select the model in Entry's admin image-generation default, not in the
   text-model selector. Entry owns customer admission and wallet settlement.
   This gateway key is server-to-server; never put it in the browser.

No migration, paid canary, or deployment activation is performed by
this implementation or its tests.

## API contract

Authenticated `GET /v1/models` includes enabled image entries separately:
`modelType: "image"`, `protocols: ["openai-images"]`,
`cost: {"image": 0.03}`, `image_sizes`, `image_default_size`, and the
pinned `image_quality` when configured. Image routes cannot be used through
chat, Responses or native text-generation endpoints, never inherit token
rates, and are not admitted by automatic discovery or aliases.

`POST /v1/images/generations` uses the gateway inference bearer key.
This is an OpenAI Images-style JSON interface with explicit Entry billing
extensions:

```json
{
  "model": "gpt-image-2.6-flare",
  "prompt": "A simple editorial illustration of a red bicycle",
  "n": 1,
  "size": "1024x1024",
  "max_cost_usd": 0.03
}
```

Also send `Idempotency-Key` as a unique, opaque operation ID (16–128 ASCII
letters, digits, underscores or hyphens; use a random ID or stable opaque
digest of an authoritative generation operation). Do not send a user email
or prompt as the key. The cost authorization must **exactly equal** the
current configured tariff; stale/changed pricing fails before dispatch so
Entry can refresh and obtain a new authorization. A caller cannot select a
different quality, number (other than one), response format, provider, or
upstream URL. Unsupported size is rejected; omitted size uses the route's
explicit default.

Success is one validated base64 PNG, with an exact gateway receipt:

```json
{
  "id": "gwi_<unique-receipt-id>",
  "operation_id": "<the-opaque-operation-id>",
  "model": "gpt-image-2.6-flare",
  "created": 1798380000,
  "data": [{"b64_json": "<PNG base64>"}],
  "usage": {"images": 1, "cost_usd": 0.03}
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
before dispatch; lost claim acknowledgment fails closed. A successful
settlement updates the exact claim before any success receipt is returned.
The table retains a metadata-only `dispatched`, `succeeded` or `uncertain`
state (succeeded means verified provider image/receipt, not proven client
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
the configured provider cap (Conifer) or generic provider estimate, including
uncertain dispatch, as conservative budget estimates, not an invoice.
The existing global daily estimated spend guard is best effort and is not
a hard distributed customer limit.

All image responses are no-store; errors contain generic availability or
request/price/size messages and a gateway correlation ID, not provider
configuration/errors or secret names. No automatic retry of a failed
operation, even for 429 or 5xx.

## Additional providers

A provider serving the documented OpenAI-compatible JSON image generation
wire with base64 PNG output can be added as another explicit unique-model
route in the dedicated array without a code change. Configure its own
HTTPS base, model, secret-reference name, auth style if needed
(`bearer`, `x-api-key`, `x-goog-api-key`), fixed `cost.image`,
`estimated_provider_cost_usd` (separate positive operator estimate),
allowed sizes/default, optional fixed quality, and supported response
format. For a legacy-compatible provider that *requires*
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
per-operation timeout is capped at 240s; the sample uses 120s. Higher resolution,
quality/format, streaming and native APIs require new explicit capabilities
and tariffs, not blind forwarding.

## Tests

`node --test image-generation.test.js` runs actual Express endpoint requests
with mocked provider and Neon HTTP boundaries, including concurrent duplicate
claim, uncertain DB acknowledgments, provider failure/timeout/oversize/URL,
catalog policy, no cache, no retry, exact customer price and provider evidence.
The optional same-test local PostgreSQL adapter accepts an explicit
`ENTRY_GATEWAY_IMAGE_TEST_PG_MODULE` (local pg module path) and
`ENTRY_GATEWAY_IMAGE_TEST_PG_URL` pointing only to a disposable database
`127.0.0.1/entry_gateway_image_test`; it applies the migration and executes
the actual emitted claim/settlement SQL. Never point this disposable fixture
at real user data.
