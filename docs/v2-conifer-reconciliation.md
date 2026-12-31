# Staged named-prepaid receipt reconciliation

The ordinary native runtime never retries a granted provider operation after a
timeout, disconnect, missing response or unknown receipt. This dormant internal
reconciler handles **only** an exact, already bound Conifer request ID, using
one read-only posted-receipt GET. It is not a public route, an automatic queue,
a polling loop, a client response recovery mechanism, or a new billing engine.

Migration 0015 adds the exact original credential and transport generations
to new named-prepaid claims in the original accounting transaction. Once
recorded the pair is immutable; earlier 0009/0014 holds are deliberately not
upgraded. The new grant, bind, exact bound lookup and settlement vocabulary
requires that original pair, and delegates existing provider-account and
customer-scope accounting authority. No expiry releases an unknown hold.
A restricted runtime/reconciler database role must grant only this exact
vocabulary, not raw table or arbitrary legacy function access.

A trusted internal work item identifies the customer scope, operation hash,
attempt UUID and quote digest. The exact read-only lookup returns no raw
request or secret. It verifies the provider grant, known request binding,
named-prepaid marker and original generations, and reconstructs the original
quote digest from persisted immutable fields. An already-recorded terminal
debit is recognized without a provider GET or credential resolution. An
unbound, wrong, old, unknown or incomplete row is not eligible.

The operator must supply an independently authenticated historical contract
registry and generation-bound scoped credential resolver; current model aliases,
route order, current key names, stale provider availability and guessed token
pricing are not fallback authority. The historical contract must be the
actual issued branded named-prepaid verifier, with exact route revision,
tariff, account, credential/transport generations, key and model. Its
authenticated fixed-host GET parses a complete positive nonestimated posted
receipt and binds it to the exact attempt. The existing 0014 atomic bound
settlement performs the sole financial transition through the new generation
wrapper. Wrong or unavailable keys, contract, amount, provider ID, generation
or receipt retain the previous hold.

Each explicit one-shot call is locally concurrency/admission bounded and has
a total deadline. Underlying transport and SQL cleanup remain owned until
actual completion despite timeout. Concurrent independent workers can observe
the same posted debit, but the exact bound settlement is idempotent; a lost
settlement acknowledgement can be recognized on a restart by the terminal
ledger row. An internal recorded status is accounting evidence only, never
a success event or regenerated content to the original client. No inference
POST is issued by this module. Cross-instance GET concurrency, credentials
for historic generations, scheduling, role provisioning and production
activation remain deliberately outside this source-only proof.

The test uses an actual loopback HTTP provider mock, disposable PostgreSQL
and both direct SQL and the bounded Neon-driver loopback transport. No live
provider or credentials were used.
