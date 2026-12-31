# Staged provider request binding (inactive)

Migration `0009-v2-provider-request-binding.sql` extends the isolated Gateway v2 ledger after `0006`, `0007`, and `0008`. It is not connected to any HTTP route, provider client, runtime database role, or deployment. There is no runtime migration runner in the reviewed package scripts or Docker/Worker entrypoints. Do not configure external deployment hooks to apply it automatically; apply only in a disposable fixture until separately reviewed for release.

## Narrow authority

- The trusted server must choose an enrolled Conifer account and expected sending-key identifier before a provider dispatch. Key identifiers are nonsecret labels, not credentials. The expected key and immutable operation identity are recorded atomically with the existing monetary claim. Historical unbound operations must not be retroactively enrolled.
- The bound lane has a separate one-shot dispatch grant. Ordinary unbound claims, grants, and settlement retain their existing behavior. The ordinary grant cannot authorize a bound operation. No post-grant settlement of a bound operation is admitted by the old settlement function; only the existing verified local pre-grant zero-refusal transition remains available.
- After a future trusted adapter authenticates the response header from the selected provider, binding records the exact case-sensitive provider request identifier on the exact granted attempt. Repeated identical binding is idempotent; any conflicting identifier or reused identifier across scopes, routes or sending keys of the same provider account is rejected. A different account namespace is valid only if account authority independently guarantees it maps to a distinct upstream account.
- Binding never changes cap counters, releases a hold, authenticates the header itself or certifies a receipt. Read-only exact identity lookup permits reconciliation of a *known* identifier. Absent identifiers or lost/ambiguous outcomes remain unresolved; there is no retry grant or implied zero cost.
- All new functions and table privileges are revoked from PUBLIC; no runtime role grants or credential settings are installed. The future adapter must be server-only, explicitly enrolled, and supply trusted identity rather than a public caller's values. No paid v2 route is created.

## Verification before enabling anything

Run the repository-shaped fixture in a fresh disposable loopback PostgreSQL environment with synthetic role `fixture`, ability to create/drop random fixture databases, and at least 110 connection slots. Never pass a production tunnel or live database. Use the existing explicit fixture variables:

```sh
GATEWAY_V2_FIXTURE_PORT=<disposable loopback port> \
GATEWAY_V2_FIXTURE_DRIVER=<locally installed postgres.js module> \
node --test v2/provider-request-binding.postgres.test.js
```

The fixture uses actual 0006–0009 migration files and checks raw legacy operation compatibility, old grant/post-grant-settlement fences, immutable identity and duplicate enrollment, provider-ID collision across scopes and keys, two 100-distinct-backend lock-gated races, committed binding acknowledgment loss, rollback and unchanged held counters. It uses synthetic identity observations only, not a provider contract, real inference, or verified receipt.

Before enrollment, the provider must establish prepaid-only cap enforcement (no BYOK or alternate spend pool), immutable terminal receipt semantics and account/key binding, and a safe recovery mechanism if the first provider request ID is lost. A retry POST cannot stand in for a read-only status lookup. The new lane intentionally has no paid settlement authority and cannot be used as a billing route.
