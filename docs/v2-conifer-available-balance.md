# Staged Conifer available-balance observation

A [402 insufficient_balance](https://www.conifer.build/docs/gateway/errors/) concerns the rejected request, not necessarily an empty workspace. Likewise, a monthly spend-limit response is not proof of zero funds. The separate [balance endpoint](https://www.conifer.build/docs/gateway/usage/) describes funds available for new requests and requires a read-only key. The [billing documentation](https://www.conifer.build/docs/gateway/billing/) explains holds, expiring credit and own-provider keys.

The local verifier accepts only an exact complete authenticated named-model OpenAI-shaped 402 with matched request identity, plus a single read-only GET to the fixed balance endpoint, with a default five-second bounded result (100–10,000 ms configurable), cancellation and explicit cleanup ownership of actual I/O. A transport that ignores cancellation cannot turn its late response into evidence; its outstanding cleanup stays tracked. It requires explicit trusted same-workspace prepaid-only enrollment, disallows redirects and accepts only canonical safe integer balance fields. Zero or negative is a temporary availability signal; positive, malformed, wrong scope or uncertain evidence is not a signal. It is not a declaration of insolvency.

Migration 0017 has no enrollment by default. The operator can enroll a provider account and exact credential/transport generation with a trusted key ID. The database allocates a noncycling lifetime; enrollment replacement changes it even if all configuration fields are otherwise identical. Claims made before enrollment do not acquire a witness retroactively. The reconciler's scoped facade records a single short observation from a recent held, granted attempt only if its original generation, lifetime and operator availability revision still match. A fresh same-generation claim can return the existing pre-dispatch provider_availability status for at most 30 seconds; operator CAS changes invalidate earlier observations. The exclusion check holds the same provider-account then scope lock as the existing claim, preserving missing-scope and concurrent duplicate/conflict semantics. Financial holds are preserved. The record path never settles, retries, replays or releases a granted operation. An explicit fresh request may consider a different eligible same-model route using existing pre-grant policy; this is not a production cross-account authorization grant.

No runtime consumer, observer credential, provider dispatch, role enrollment, scheduler, production route, or migration application is installed by this source patch. The verifier's witness and transport must come from a separately authenticated, audited control plane, never the HTTP client. Receipt evidence must be constructed from the trusted dispatch response. The SQL facade trusts the separately scoped reconciler to authenticate provider evidence; it is not itself a provider signature verifier. The dedicated v2 ledger remains single-cohort. A complete live integration still requires immutable response capture, a separately authenticated operator that retains cleanup ownership, and dedicated prepaid read-only credential attestation.

Local verification: `node --test v2-conifer-available-balance.test.js`. The optional `v2/conifer-available-balance.postgres.test.js` uses only a disposable fresh loopback PostgreSQL fixture (explicit port and local test driver) or in-memory PGlite, with migrations 0006–0017, synthetic accounts and scoped login simulation. It verifies default-grant rollback, sequence access denial, stale/unmarked attempt rejection, single observation, pre-grant exclusion, a missing budget and native concurrent other-account claim, unchanged financial hold, same-tuple re-enrollment, and operator revision precedence. It also confirms the runtime cannot claim another account; the second account is tested only using a fixture owner. Do not run the fixture against a shared or hosted database.

## Managed PostgreSQL migration follow-on (staged)

Migration 0017 preserves the strict superuser install path. If 0016 used the
explicit PostgreSQL 16+ managed bootstrap, the same dedicated database-owning
session principal must opt in to the managed mode again using the exact
`gw_v2.managed_bootstrap_admin` value. The migration checks the original
isolated role attributes, exact creator-only ADMIN grants, existing ledger and
facade ownership, and no extra role memberships. Temporary ownership-transfer
rights are limited to the NOLOGIN ledger owner and trusted creator, then
removed within the same transaction before postflight ownership, role and ACL
verification. It does not grant a runtime role any additional privilege: only
the reconciler may access the two new observer facade functions.

Native PostgreSQL 17 regression tests exercise both strict and managed paths
with real distinct role logins, late rollback on unexpected ACLs, rejection of
incorrect owner/membership, and unchanged observer lifetime, ABA, duplicate
race and scope semantics. The fixture seeds only synthetic data using its local
superuser; managed Neon cohort enrollment, actual provider receipts and
Cloudflare mode activation are separate and unverified. No real provider calls
or hosted database modifications are included.

## Explicit bounded observer executor (staged)

The private operator may select `isolated-conifer-observer-v1` with the exact
reconciler login using `createV2DatabaseExecutor`. It is distinct from the
existing receipt settlement/reconciliation mode and is not selectable by
Worker environment bindings. This executor has two typed methods only:
`lookupObserverAttempt` and `recordNoSpendable`; it exposes no generic query,
settlement, publication, claim, grant or inference transport. No observer
operator or automatic provider routing consumes it yet.

The lookup accepts the exact scope, operation, attempt, quote, provider
account, key ID, credential/transport generation and Conifer authority. It
makes one fixed, parameterized facade request, checks the returned column
metadata and all supplied identity fields, and issues a frozen exact held,
granted witness or no row. The record accepts that witness from this executor
and a completed same-process result of the read-only balance verifier; a
structurally similar object, a witness from another executor, noncanonical
amount, mismatched epoch/revision or changed authority cannot be recorded.
Only `observed` and `unresolved` acknowledgments are valid. These checks are
not provider authentication or evidence of a charge; the provider capture,
read-only credential and enrollment remain independently trusted operator
inputs, never HTTP request fields.

Both methods require ownership tracking of the actual bounded Neon I/O. The transport is gated until synchronous, void cleanup registration succeeds; a returned value or promise is not acceptance. On rejection, no SQL or provider read begins and the local request slot is released after the closed gate settles. The SQL gate rechecks its wall-clock deadline immediately before transport, including after an event-loop stall. A
record attempt consumes its in-process witness even if its acknowledgment
is lost; the caller gets an unconfirmed error on transport failure, and no
financial or dispatch conclusion, no automatic repeat and no fallback. A
later explicit lookup must pass the existing durable scope/account/attempt,
lifetime and revision check; a previously observed row is not returned.
No provider credential or response body enters Neon.

Local tests: `node --test v2/conifer-observer-executor.test.js` exercises the
real Neon driver against in-process synthetic responses, mode isolation,
strict parameters/column metadata, exact return identity, branded evidence,
unknown statuses and held transport ownership. The optional
`v2/conifer-observer-executor.postgres.test.js` fixture runs the actual Neon
HTTP driver against a loopback-only bridge to a disposable native PostgreSQL
cluster with a distinct reconciler login. It verifies scope/credential/key
mismatch refusal, a recorded availability observation, unchanged financial
holds, existing pre-grant exclusion and lost-acknowledgment handling. No
hosted database, external provider, spend or runtime activation is involved.
