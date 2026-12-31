# Staged provider availability and reservations

The existing v2 ledger (migrations 0006–0009) reserves provider and customer
maximums atomically across an operation, customer scope, and provider account.
Migration 0010 adds an availability eligibility gate to both claim and durable
dispatch grant. It does not create another financial ledger.

This migration is dormant and requires explicit application to a dedicated v2
ledger during maintenance. Existing accounts default to unknown; historical
availability is not reconstructed. No runtime provider or route is enrolled.

## Authority and limits

- A provider account must represent the actual normalized provider account/key
  scope used by the upstream credential. The trusted deployment adapter must
  establish that mapping; hashing unrelated aliases does not prove independent
  provider credit.
- Availability observations come from an authorized control plane, not the
  caller. The observer reads the current revision before starting an observation
  and uses that expected revision in the update. The SQL CAS prevents delayed
  observations and duplicate writes from superseding a newer decision.
- An available observation expires against the database clock within at most
  one hour. Paused and unknown are ineligible. The local account cap remains
  an operator configured limit, never claimed to be the provider's available
  prepaid credit. A route must separately establish a contractual maximum and
  immutable billing quote before admission.
- Claims and dispatch grants serialize with availability changes by locking
  provider account before customer scope. The grant checks expiry again after
  acquiring the scope lock. Dispatch permission is still an exact positive
  transition, not inferred from a previous grant.
- Pausing or expiring a provider prevents subsequent claims and grants. It does
  not revoke an already granted operation or imply it never reached the provider.

## Admission outcomes for orchestration

A positively acknowledged `provider_availability` or `provider_budget` result
from the exact claim function means no operation or reservation was created
for that candidate. An explicitly opted-in fallback can consider a different
provider candidate only under the surrounding logical-operation fence,
unchanged customer budget and protocol requirements, an open deadline, and
confirmed absence of committed output/uncertain dispatch. These statuses are
local admission refusals, not provider network receipts. A `budget` refusal
is the customer scope's combined cap, not a provider-specific skip.
An unknown claim result, duplicate, conflict, or denied dispatch grant is
not equivalent: a reservation may already exist and must not be assumed gone.

## Reconciliation

The bounded internal worklist exposes held operations by account and age,
including whether the operation crossed the dispatch fence. This age is the
reservation's creation timestamp, not evidence of completion. No timer
releases funds. Existing exact receipt verification and pre-dispatch refusal
rules are unchanged. The provider-bound lane remains unresolved until a
trusted provider-specific terminal verifier is enrolled; no missing amount is
coerced to zero. Unknown post-dispatch attempts must not be retried or
rerouted merely because their observation expired.

This foundation does not implement multi-provider failover, live credential
selection, provider balance fetch, or a global cost guarantee for legacy
routes. Any activation requires verified account enrollment, explicit SQL role
grants, adapter-specific maximum and receipt proof, and migration/rollback
planning. Existing user billing and existing live request code are untouched.
