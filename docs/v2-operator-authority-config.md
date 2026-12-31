# Explicit operator-owned Worker authority config (staged)

This is a secure provisioning contract, not an active provider registration.
The production Worker has a reviewed loader but no default private registry,
customer enrollment, provider secret, or committed operator-policy publication.
Keep the runtime flag disabled until the prerequisites below are independently
verified. No script here reads existing provider secrets, migrates legacy model
JSON, enables a paid route, or applies a production database migration.

## Private Worker bindings

Cloudflare's per-variable/secret size limit is 5 KB. This loader limits a single
private text value to 4,096 UTF-8 bytes, or accepts a dedicated private manifest
plus at most 16 explicitly indexed private chunks of 4,096 bytes each.

- `GATEWAY_V2_AUTHORITY_CONFIG_JSON`: one private secret text value with the
  complete JSON object, or omit it when using chunks.
- `GATEWAY_V2_AUTHORITY_CONFIG_MANIFEST_JSON`: exact object with `version: 1`,
  `chunks` (1–16), `bytes` (total UTF-8 byte count) and `sha256` (64 lowercase
  hex digest of the exact concatenated original UTF-8 JSON). The manifest is
  private configuration, not a public checksum or authorization.
- `GATEWAY_V2_AUTHORITY_PART_01` through the declared final chunk: exact JSON
  string slices without reformatting, split at UTF-8 character boundaries. The
  loader reads only the explicitly counted names, never enumerates Worker
  bindings. Check the account's total Worker binding count before provisioning; this narrow source is not a replacement for a larger authenticated registry service. Mixed direct+manifest configurations, absent/oversized chunks,
  digest/length mismatch, repeated JSON keys (including escaped duplicates),
  excessive depth and schema violations fail closed.
- For each approved immutable credential generation, a dedicated secret name
  `GATEWAY_V2_PROVIDER_SECRET_` followed by the full uppercase 64-hex
  `credentialGeneration`. The name in the native route's existing
  `upstreamApiKeyEnv` field must exactly match this name. Never put the provider
  key itself in the JSON. Only the exact approved secret name is read, when the
  fully verified candidate is dispatched. The same provider account and
  credential generation must map to one reference; reuse across different
  identities or expected Conifer key IDs fails closed. Secret values are not
  enumerated, persisted, projected or logged.

The existing bootstrap also requires its dedicated Neon URL/role, explicit
runtime/database gates, publication authority ID, commitment key ID and private
commitment key (see [bootstrap](v2-worker-bootstrap.md)). A production Worker
must separately retain its existing inference bearer verifier and explicit
upstream hostname allowlist. All secrets enter through the authenticated
operator provisioning path, never via inference HTTP input.

## Exact JSON shape

The root has only these fields:

- `version: 1`, `authorityId`, `commitmentKeyId` (exact enrolled 64-hex opaque
  IDs), positive integer `publicationRevision` and `bindingRevision`.
- `enrollments`: up to 256 exact records `credentialHash` and `scope`, both
  64-hex. The digest identifies an existing independently verified inference
  bearer; the scope is its operator-enrolled canonical SQL budget identity.
  No raw bearer or user-provided scope is accepted. The isolated deployment permits exactly one canonical scope across all enrolled bearer digests (rotated keys may share it), and exactly one provider account across native bindings. Startup compares these against the database role cohort before commitment/provider secret access.
- `routes`: up to 32 exact existing admin draft route records, including stable
  route UUID, logical model ID, binding ID, protocol, enabled, priority,
  weight, `v2Capabilities` and configured flat rates.
- `bindings`: exact private binding records `bindingId`, `providerId`,
  `protocol`, `approvedModels`, `contextWindow`, `v2Capabilities`,
  `configuredRateMicroUsdPerMillion`, `ready`, `providerAccount`,
  `credentialGeneration`, `transportGeneration`, `nativeRoutes`. The
  `nativeRoutes` array contains only the exact strict native catalog routes
  declared in the publication (including explicitly disabled routes). Each
  has the existing canonical route UUID, positive revision, approved HTTPS
  transport, named native model, dedicated secret reference, context and
  capability/tariff profile. The actual compiler performs canonical validation
  and alias/route conflict checks; the loader does not implement a second
  routing compiler.
- `aliases`: exact `{modelId,aliases}` arrays; only the actual canonical
  catalog interprets aliases.
- `contracts`: exact `{routeId,contractId,profile}` records. Every enabled
  route requires one approved contract factory. No generic fallback factory
  or arbitrary code name exists.
- `requestBounds`: exact `{id,profile}` for a reviewed server-owned request
  bound factory.

The single supported contract ID is `conifer-named-prepaid-v1`. Its profile
has only `attestationId` (opaque 64-hex reference to the independently reviewed
provider/account evidence), `expectedKeyId`, `nativeModel`, `maxProviderNano`
(canonical positive integer nano-USD string, signed 64-bit max),
`chargePolicy: "provider-pass-through"`, and `prepaidOnlyWitness`. The witness
contains exact `providerAccount`, `credentialGeneration`, `expectedKeyId`,
`nativeModel`, `prepaidOnly: true`, `ownProviderKeysDisabled: true`,
`namedModelOnly: true`. This supports only the canonical direct Conifer HTTPS
named OpenAI-chat text lane, with no tool/image or explicit cache-mode claims.
The code preserves the actual issued provider contract brand, hard per-attempt
cap and durable provider request binding. An actual independently verified
prepaid-only provider workspace, disabled own-provider keys, exact named model
and real provider key ID are mandatory external deployment prerequisites.
The JSON attestation fields alone do **not** establish those facts.

The request bound ID is `attested-text-chat-bound-v1`. Its exact profile
contains `attestationId` and `models`: one record per enabled logical model
with `modelId`, positive `maxInputUtf8Bytes` (at most 256 KiB),
`maxMessages` (at most 128), `inputTokenUpperBound` and `maxOutputTokens`.
The externally reviewed model-specific attestation must establish that fixed
input upper bound for the admitted text-only byte/message envelope. The loader
checks the explicit envelope and exact requested `max_tokens`; it does not
pretend bytes are a universally verified tokenizer. Unsupported request
features or missing evidence fail closed. A model without this proof is not
eligible for this staged lane.

## Commit the exact policy before activation

The private loader builds an actual compiler input and preflights it. That
local compiler witness is not authorization. The durable publication witness
must include the exact operator policy: sorted scoped enrollment records,
contract IDs/profiles and the request-bound specification. A single keyed
commitment of the bounded shared policy is included in each private route
binding HMAC, avoiding repeated serialization per route. There is no public
policy hash, URL/ref disclosure or raw key storage. Existing policy-absent
publications are not accepted by this loader; changing an enrollment, cap,
receipt profile or bound under the same revision will fail restore, including
after process restart. The conservative first version requires a new exact
publication revision, binding revision and affected route revisions for policy
changes. A later independently reviewed enrollment authority may decouple
customer enrollment revision from native route revision; it is not assumed
here.

### Secure provisioning sequence (not performed)

1. Provision the dedicated v2 restricted Neon role/ledger, role-side statement
   and lock timeouts, migrations 0006–0016, explicit publication head and
   commitment key-check, customer scope caps, provider account caps, unresolved
   operation cap and fresh provider availability. No migration is run by the
   Worker bootstrap.
2. Independently verify the actual Conifer account is prepaid-only, the exact
   named model supports the admitted text envelope, own-provider keys are
   disabled, the hard cap and posted receipt endpoint are available, and the
   credential's provider key ID is exactly the approved ID. Verify the
   independently chosen bounded quote and model-specific request-bound evidence.
3. Provision the dedicated immutable generation-specific Worker secret binding
   and private JSON configuration through the authenticated operator path.
   Cloudflare secret names are deployment metadata; the actual secret value
   must remain bound to the exact approved generation/key ID. Do not replace a
   secret value in place under an existing generation; rotate generation and
   re-attest. The program never hashes raw provider credentials and cannot
   prove that an operator replaced a secret with the correct value solely from
   metadata. That independent account/key verification is non-optional.
4. From the trusted operator publisher, create the source for these exact
   bindings, call its `loadPublishedInput()` and commit that input via the
   existing `createDurableRoutePublicationAuthority.publish` with the exact
   expected old publication/binding revisions. Require positive commit
   acknowledgment and exact committed restore. Do not treat an uncommitted
   compiler result or matching public model list as a publication.
5. After independent review, real limited-credit provider receipt verification,
   dedicated role tests, deployment rollback and runtime/ownership checks,
   explicitly enable the v2 flags for the selected deployment. Missing or
   mismatched registry, policy, credential generation, key ID, provider
   receipt, or dedicated SQL authority fails closed rather than routing to
   legacy providers. A missing credential after a durable grant cannot prove
   a refund or retry; the unresolved hold remains until exact reconciliation.

The current proof uses the actual production Worker entry and bundled Neon
HTTP driver, but all outbound requests are synthetic. The real disposable
PostgreSQL tests independently verify durable policy drift, restart restore,
legacy-policy refusal, exact revision advancement and the existing Conifer
accounting/receipt lane. Neither establishes actual managed Conifer funding,
real credential/key ID correctness, or production readiness by itself.

Official platform references: [Workers limits](https://developers.cloudflare.com/workers/platform/limits/),
[Workers secrets](https://developers.cloudflare.com/workers/configuration/secrets/),
[environment bindings](https://developers.cloudflare.com/workers/configuration/environment-variables/).
