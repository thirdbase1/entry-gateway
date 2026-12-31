# Staged named prepaid Conifer settlement

Migration 0014 is a dormant dedicated-ledger settlement contract. Apply only to an isolated ledger after migrations 0006–0013, with no live traffic during migration. No runtime database grant, provider enrollment, credentials, provider dispatch, account transfer or production change is performed.

## Terminal authority

The trusted adapter must independently establish that the exact Conifer account and key use a named, prepaid-only model without provider-owned keys, automatic/router fallback, estimated/discounted/unpriced usage or an ambiguous terminal response. The adapter must authenticate and verify the provider's posted completed receipt and pass the exact verified scope, operation, attempt, immutable quote, route/revision/tariff/request digest, provider account, provider key identifier, native model, and bound provider request identifier. SQL cannot prove those external account settings or receipt authenticity from a caller assertion. An unverified or unmatched receipt remains an unresolved held operation; timeout, cancellation, status code and missing usage are not no-charge proof.

Only a **fresh** claim through the named prepaid vocabulary marks the existing provider request binding at creation. It requires a paid positive equal provider/customer maximum (pass-through). Existing 0009 bindings stay unmarked; claiming a duplicate cannot retroactively authorize settlement. The dedicated grant and request-ID binding wrappers retain the existing availability check and account/scope lock discipline. The credential identifier is not the API key secret.

Settlement accepts only an exact, completed, positive provider debit, with equal customer debit and amounts within the committed maxima. Explicit zero-cost receipts are conservatively unsupported by this initial lane; no charge is inferred to release a hold. Failed, refused after grant, unknown, differing native model/key/account, mismatched request, or contradictory amount are not terminal authority. The receipt digest must equal SHA-256 of the existing receipt domain and JSON array of Conifer authority plus the exact bound provider request ID. The existing global unique receipt constraint rejects cross-account collisions rather than guessing which account owns the charge.

The account, scope, operation and binding are checked under the existing lock order. Exactly one successful transition changes held/spent counters and the unresolved-operation count. An exact replay of the dedicated receipt returns settled without additional debit. An ordinary generic settlement call cannot authorize or acknowledge a provider-bound post-grant receipt, even after dedicated settlement. Existing pre-grant local refusal and legacy unbound settlement behavior are preserved. A provider being paused after dispatch does not eliminate the verified posted debit.

## Database and runtime boundaries

The executor recognizes only fixed named-prepaid SQL statements, exact typed inputs and exact expected response columns/statuses. The accounting store does not provide an API endpoint or route enrollment. No generic provider-bound statement is added to the executor. All new SQL functions revoke PUBLIC execution; explicit least-privilege role provisioning and separate trusted runtime admission remain required. A transport failure or missing acknowledgment is not permission to dispatch again or release provider capacity. The read-only known-ID lookup does not prove a terminal receipt.

## Local validation

Run the isolated executor mock and PostgreSQL tests with the existing disposable loopback fixture configuration. The tests exercise old unmarked holds before/after migration, exact closure, malformed/unknown/zero/no-dispatch/mismatched receipt refusal, generic settlement prevention, cross-account receipt collision, concurrent exact replay, positive counter reconciliation and 0013 capacity release. A dropped acknowledgment is replayed after commit without a second debit. No external provider, live gateway, model call or production database is involved.

Production remains blocked until the exact prepaid account/key and named-model provider contract are independently verified, the dedicated role and SQL migration are reviewed, and the runtime dispatch/receipt/settlement paths pass isolated end-to-end validation. Do not advertise unsupported zero settlement or automatically retry prior granted work.
