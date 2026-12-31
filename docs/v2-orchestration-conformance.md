# Staged route orchestration conformance

This fixture has no production caller, network listener, provider keys, or provider requests. It exercises an in-process operation fence, the existing bounded-accounting engine, and synthetic adapter contracts. It is not a release gate, distributed authorization, pricing promise, or proof of live provider behavior.

## Integration boundaries

| Boundary on current main | Contract for a future integrated release |
| --- | --- |
| `server.js`, authenticated native handler | Validate request, resolve the explicit model and protocol, retain the client free/paid intent, and capture a single immutable published catalog snapshot. |
| `v2/route-registry.js` | Select same-wire candidates; bind provider account, route, revision, tariff and request digest before asynchronous activity. Catalog labels and prices are not enforceable provider quotes. |
| Independent staged logical catalog and capability contract | Canonical logical model plus exact upstream adapter, supported request features, server-side token bounds and configured prices. Do not translate or silently substitute a different wire protocol. |
| Independent staged health and budget modules | Filter unavailable routes before dispatch; an unhealthy route or insufficient budget is not authority to choose another model. Preserve explicit fallback intent, per-attempt exact reservation and shared request deadline. |
| Independent staged administrative config | Proposed catalog changes remain drafts until separately authenticated and published. A request uses one published revision, not mutable dashboard state; clients must not select provider credentials. |
| `v2/accounting.js` and `v2/accounting-store.js` | Financial admission and exact dispatch grant precede provider work. Verified receipts bind attempt and price. Unknown admission, grant, dispatch, or settlement holds remain unresolved. Logical request deduplication is separate from route-attempt accounting. |
| `v2/native-response.js` and `v2/ingress-ownership.js` | Native response bytes, monotonic commit witness before any header/body write, explicit cancellation and actual cleanup ownership. A timeout or transport close cannot manufacture cleanup. |

The existing handler already checks `headersSent`, a shared deadline, disconnection, and pending reader cleanup before fallback. Existing native transport observes usage and terminal SSE state; it does not establish durable accounting. The new fixture intentionally does not replace either path.

## Conservative proof

Exact PostgreSQL claim statuses `provider_availability` and `provider_budget` are emitted before inserting any reservation/operation row (after duplicate/conflict checking). Only they may advance to an explicitly listed route when fallback is enabled, no adapter dispatch or downstream commit occurred, prior cleanup is confirmed, and client/deadline remain valid. Caller budget denial, uncertain claim/grant, chargeable failure, unverified pre-byte network failure or incomplete settlement do not authorize retry. Crucially, existing SQL 0007–0009 refuses `refused_before_dispatch` after a durable dispatch grant: the bounded accounting engine always grants before adapter dispatch, so no post-grant refusal can safely advance. The fixture's verifier and fake store both preserve this invariant. A future reconciled pre-grant-held route requires separate exact proof; do not treat generic denial as no reservation.

The logical fence fingerprints the scope, operation ID, immutable request, mode, ordered same-model/provider-protocol route identities, account bindings, revisions and tariffs. A duplicate or conflicting request never redispatches in the process-local fixture. Each attempt gets a separate operation ID for existing accounting. Restart durability, distributed fencing, real client sink terminal ownership, authenticated catalog publication and provider receipts are prerequisites to integrating any route. The fixture uses a fake sink, not HTTP; it does not prove a live streaming adapter can enforce its financial quote or return a verified receipt.

Run: `node --test v2/orchestration-harness.test.js v2/accounting.test.js`. For the disposable PostgreSQL test, install staged migration 0010 in the source tree, select an isolated loopback fixture database via the existing GATEWAY_V2_FIXTURE_PORT and GATEWAY_V2_FIXTURE_DRIVER conventions, then run `node --test v2/orchestration-harness.postgres.test.js`. No live network or provider credentials.
