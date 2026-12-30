# Gateway v2 accounting contract (staged)

This is an additive, **inactive** implementation. It does not register a native
language adapter or change v1 traffic, billing, database, or provider settings.
It is an internal foundation for routes that can establish independently
verified enforceable provider spend and immutable retail quote bounds.

## Contract

- A trusted server-selected adapter identifies an authority and exact opaque
  route, revision and tariff hashes, plus an opaque provider-account hash
  selected solely by the enrolled server contract, never the request. It provides a canonical request digest,
  maximum provider spend and maximum customer charge in decimal integer
  nano-USD strings. Configuration alone is not evidence of a hard upstream
  maximum. No current generic language provider is enrolled.
- The gateway issues an immutable quote for either explicitly free (both
  maxima exactly zero) or paid. A nominal free alias never implies a zero-rate
  fallback, a zero estimate or an actual free upstream. There is no automatic
  fallback or retry in this bounded operation.
- The authenticated caller scope must be a server-derived hash; the ledger
  must be provisioned with the independent provider and customer cap ahead of
  time. Never accept cap or scope from a public request. Both cap counters
  atomically include held and settled spend **per authenticated scope**. The
  provider-spend counter per scope is not a provider-wide aggregate. This
  implementation adds a second independently provisioned provider-account
  spend cap, atomically including all **enrolled v2** operations on its
  opaque account binding across scopes/routes. Claim locks account then
  scope; settlement derives account from the immutable operation and follows
  the same lock order. Unknown outcomes retain both holds. The account cap
  does not constrain v1 or any external traffic that bypasses this ledger.
  Before activation an operator must prove distinct provider account hashes
  never alias the same underlying shared spend pool and ensure all such
  spending is covered (or exclusively allocated to v2). Never derive the
  account binding from model slug, route id, caller, credential text, or a
  provider estimate. Zero-value free claims still require separate
  concurrency, rate and durable storage limits; monetary caps cannot
  throttle them.
- One unique scoped operation and positively acknowledged durable attempt
  reservation and a separate atomic dispatch grant are required before any
  provider effect. The grant transitions a still-held reservation once only,
  under the same scope lock used by settlement. Reconciliation that releases
  a verified refusal before the grant wins permanently; an awaiting worker
  cannot dispatch afterwards. A lost grant acknowledgment holds the entire
  reservation, never authorizes another dispatch, and is not treated as
  proof of non-execution. A changed quote, request or route conflicts.
  JSON input is snapshotted before the asynchronous reservation.
- Settlement requires a trusted server-only adapter verifier for an
  authoritative terminal receipt, bound to the exact operation, attempt and
  quote. The verifier also calculates the actual customer charge from the exact
  immutable tariff; it must not trust a client-reported charge. A durable
  verified refusal before the local grant may release a zero charge. Once
  granted, even a verifier-accepted refusal cannot release a hold: the
  authorized worker might still dispatch. Supporting post-grant refusal
  requires a proven irrevocable remote attempt fence; no such provider
  contract is enrolled and this implementation rejects that transition.
  A successful or known failed terminal receipt after the grant must be
  proof of the exact attempt's actual charge and irreversible terminal
  outcome, including upstream idempotency/no subsequent billable effect
  for that attempt; a verifier that relabels unexecuted absence as known
  failure is invalid. Terminal success/failure before grant is rejected.
  Merely receiving
  a 4xx, partial usage, timeout, disconnect, missing usage or a failed request
  does not provide that proof. Unknown outcomes retain the full hold; there
  is no timer-based release. Exact duplicate settlement is read-idempotent,
  reused receipt identity or changed amount is rejected. Receipt identity
  is authority-global (authority plus verifier-returned receipt ID), not
  scoped to the customer or provider account. Before enrollment an adapter
  must prove those terminal IDs are unique for its entire authority, or
  generate a stable authenticated account-qualified receipt identity from
  independently verified upstream account and receipt identity. Never
  namespace an unverified caller-supplied receipt or derive identity from
  a guessed account. No automatic qualification or provider enrollment is
  performed here. A late verified
  receipt can reconcile an already-held attempt, not retry it. A financial
  settlement is not a successful operation: execution returns the verified
  terminal outcome separately, and only a succeeded receipt can deliver a
  successful value from the adapter.
- The store accepts a bounded query executor against a **dedicated durable
  ledger**; not the fail-open metrics store. The authenticated scope and
  immutable request identity need persistence and a recovery path in the
  owning caller. No actual raw request/receipt body or API key is persisted.
  The hold is not an invoice; a verified terminal actual amount is only as
  authoritative as the adapter's contracted receipt.
- Use a dedicated isolated database, separate migration role and narrowly
  privileged runtime boundary. Migration revokes public table/function
  access; a production role/grant and adapter receipt-verification audit are
  still required before wiring. Apply 0006 then 0007 then 0008 in isolated
  infrastructure only. 0008 requires an unused v2 operation ledger: it
  rejects (without deleting or touching) existing rows rather than guessing
  historical provider account identity. Any existing rows require an
  independently audited mapping/backfill and migration design; no production
  migration is authorized and the staged ledger is not enabled. Any pre-existing holds under 0006 are conservatively
  classified as already granted because their history is unknown; they
  cannot be re-granted or zero-released as refusals. Quiesce and fence every
  old pre-grant worker before any real cutover: a legacy binary that ignores
  dispatch grants cannot safely coexist with this ledger protocol. No
  runtime DDL, provider credentials or production activation is performed
  here.

## Tests

`node --test v2/accounting.postgres.test.js` skips unless
`GATEWAY_V2_FIXTURE_PORT` selects a disposable loopback PostgreSQL instance
with a dedicated synthetic `fixture` role. The fixture creates and drops its
own random database; it must never be pointed at a deployed database or a
forwarded production port. Set `GATEWAY_V2_FIXTURE_DRIVER` to a locally
installed postgres.js module (or install that driver separately for the
fixture). No production dependency or remote provider is needed.

Proof covers 100 competing paid claims at ten-claim caps, repeat claims,
40 callers of one operation, unknown partial outcomes, exact late receipts,
settlement replay, claim/binding acknowledgment loss, dispatch-grant loss,
forced reconciliation-before-grant, post-grant refusal rejection, 50 concurrent
grant/refusal races, 40 simultaneous grant attempts for one reservation, exact
identity mismatch, migration of an existing unknown hold, receipt collision and
over-bound rejection, explicit free/paid behavior and ledger conservation.
A fresh engine and SQL pool reissue the exact quote and settle only verified
late receipts; malformed verifier-returned amounts leave holds unchanged.
Two scopes still have independent scope caps; 100 contenders across two
scopes/routes sharing one account cap admit only ten, then exact late
receipts reduce the aggregate hold to actual spend and admit six more,
without cross-account leakage. An unbound account cannot dispatch; a
separately enrolled account holds independently. Aggregate and per-scope
conservation are checked. 25 unique free requests are admitted at zero
monetary cap to show why rate protection is still required. External
provider-wide charge enforcement and rate controls are integration
blockers, not features claimed to be present.
No claimed production scale or upstream guarantees.
