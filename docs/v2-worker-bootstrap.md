# Staged Cloudflare Worker v2 bootstrap

The existing Worker registers the staged native startup boundary with the
existing Express server behind its Node HTTP bridge. The native route invokes
it only after the existing authentication, concurrency, spend and body guards.
An invalid inference bearer receives the existing 401 and does not read
dedicated bindings or initialize the trusted loader. Default behavior is unchanged: a disabled feature
flag forwards requests to the existing server without reading v2 secret
bindings or starting a database connection. Explicitly enabled native POST
requests fail closed with a generic 503 until trusted installation succeeds.
They cannot fall back to legacy provider routes because a binding is missing,
publication/credential/receipt authority is unavailable, installation is
concurrent, or startup acknowledgment is uncertain. Non-native routes are
not intercepted by this bootstrap.

## Explicit deployment prerequisites

The actual Worker authority source now accepts an explicit, private,
operator-provisioned registry binding under the strict
[operator configuration contract](v2-operator-authority-config.md). No real
registry or provider credential is enrolled by this repository. Missing
configuration, unsupported receipt contract IDs, stale committed policy and
missing or mismatched credential bindings fail closed. Never derive authority
from legacy route JSON, public HTTP input, metrics credentials or arbitrary
remote code.

The Worker requires these explicitly configured bindings before installation. Its isolated database runtime role must read back one exact authority/scope/account cohort; an operator source with a different or multiple canonical scopes/accounts is rejected before commitment/provider secret read or runtime installation:

- `GATEWAY_V2_RUNTIME_ENABLED=1` and `GATEWAY_V2_DATABASE_ENABLED=1`.
- `GATEWAY_V2_DATABASE_ROLE_MODE=isolated-conifer-runtime-v1` required; no generic or fixture invoker mode is accepted by the production Worker.
- `GATEWAY_V2_DATABASE_URL`: a dedicated restricted Neon runtime login `gw_v2_runtime` on the staged
  v2 ledger, not the legacy metrics connection. See the [database executor](v2-database-executor.md)
  for timeout/role prerequisites.
- `GATEWAY_V2_PUBLICATION_AUTHORITY_ID` and
  `GATEWAY_V2_PUBLICATION_COMMITMENT_KEY_ID`: exact opaque 64-hex identities
  matching the independently enrolled publication authority.
- `GATEWAY_V2_PUBLICATION_COMMITMENT_KEY_HEX`: a dedicated high-entropy
  32-byte secret in canonical hexadecimal, never a provider API key. Its
  existing durable key-check must match the enrolled publication head.
- Existing inference bearer verification and a nonempty explicit upstream
  host allowlist remain independently required by the server install hook.
  Customer budget scope, provider credential generation and receipt authority
  are **not** derived from those legacy settings.

No values are stored here, and the Worker configuration is unchanged. Do not
put real credentials in source, logs, README, or an untrusted client.

## Trusted authority source contract

The reviewed loader is installed **by code** at deployment, not looked up from
a caller-supplied module name or dynamic URL. It receives only the exact expected
`authorityId`, `commitmentKeyId` and an abort signal, not the database URL,
commitment key or the Worker's environment object. It returns a plain, exact
internal record containing:

- The matching `authorityId` and `commitmentKeyId`.
- A bounded dense list of `enrollments` with private inference credential
  digests and canonical customer budget scopes. Customer enrollment and the
  existing server's independent inference verifier must both authorize a
  request. No metrics/admin credential is promoted.
- `loadPublishedInput`: authenticated readback from the exact immutable private
  catalog/binding authority. The native runtime still restores the current
  publication against the durable revision and private HMAC witnesses before
  any route is selected.
- `resolveContract`: autonomous server-side lookup of the exact enrolled route,
  revision, tariff, account, credential and transport generation, adapter and
  protocol; it must supply an enforceable bounded quote and authenticated
  terminal receipt extraction/verification. The wrapper rejects missing or
  mismatching identities/callbacks; no inferred receipt or catalog-only price
  becomes provider authorization.
- `resolveCredential`: trusted generation-bound lookup for the exact private
  credential reference and compiled route identity. Its result must uniquely
  attest the matching `providerAccount`, `credentialGeneration` and
  `transportGeneration` and provide the bounded credential value; the wrapper
  returns that value only to the internal dispatch adapter. The secure secret
  manager, not the equality check, must establish the actual immutable key
  binding. No fallback to unrelated environment keys is allowed.
- `requestBounds`: independently trusted bounded native request/token estimator.

Callbacks should close over the authenticated private authority, not rely on
mutable request-context `this` state. Loader callbacks are never allowed to
supply arbitrary SQL executors, raw fetch implementations, inference verifier
or usage/host-policy overrides. Those come from the audited server/executor.
Installation is not provider authorization: every native request still checks
its current durable publication and exact provider contract before admission.

The startup marker is isolate-local only. The actual HTTP auth and ownership
guards remain ahead of startup. Concurrent requests cannot await a
promise whose I/O belongs to another Worker invocation. The first request
performs bounded startup; subsequent native requests while startup is pending
fail closed. Failure or unknown acknowledgment poisons this isolate's bootstrap
rather than retrying or forwarding to an ambiguously installed handler. A
later deployment/new explicitly configured isolate can attempt installation
again. Request-scoped `waitUntil` may own late cleanup within platform limits;
it never implies durable installation, settlement or successful provider work.

## Local verification only

The pure startup tests reject missing/reused database bindings, malformed or
unexpected authority, wrong publication/key identity, missing enrollment,
wrong credential generation, concurrent startup and late-install ambiguity.
The actual pinned Workerd test locally bundles the real Express server, native
runtime, Neon HTTP executor and Node bridge using a **synthetic** authority and
synthetic outbound service. It verifies legacy/default behavior, enabled but
uninstalled and missing dedicated binding 503s, invalid bearer 401 with zero loader/secret reads, exact installed synthetic
provider success with terminal accounting, duplicate operation refusal,
provider header privacy, wrong credential generation and missing receipt
contract refusals, and concurrent startup isolation. It is not a live Neon
or provider proof; separate disposable PostgreSQL tests cover the existing
publisher, admission, financial ledger and executor. The default Worker entry
also bundles locally with Wrangler dry-run. No external deployment or live
registry/role/credential configuration is performed.
