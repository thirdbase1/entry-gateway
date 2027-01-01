# Staged typed operator route proposal

This module fills the source-only gap between the existing redacted
full-replacement route draft and the independently trusted durable publication
authority. It does not add an endpoint or modify the Worker, provider
credentials, user enrollment, account budgets, receipt rules or dispatch.

The private operator supplies:

- an authenticated server-owned principal with both route read and write
  scopes (not a browser payload);
- the current and independently approved candidate sources, both issued by
  the code-reviewed Worker contract/bounds loader, using its existing
  private config validation without reading provider secrets;
- the existing durable publication authority for the same authority and
  commitment key ID;
- an exact typed mutation referencing the route UUID, logical model and
  expected publication/binding revisions.

The staged validator recognizes three operations:

- `set-policy`: one route's enabled status, priority and weight may change;
  the private registry and all contract data stay unchanged.
- `add-approved-route`: a new route UUID at revision one, independently
  approved for an existing logical model, with exact reviewed prepaid
  receipt contract and cap. Existing routes' private metadata and policy
  stay unchanged. The current isolated role can only authorize one
  provider account; adding a route across a different account is rejected.
- `rotate-approved-credential`: one route's approved credential generation,
  opaque key reference, expected key identity and independently reviewed
  attestation change. Because the reference is part of transport identity,
  the transport generation must advance as well. Endpoint, model, rates,
  capabilities, request bounds, maximum provider cost and charge/receipt
  policy stay unchanged. A shared-binding bulk rotation or endpoint change
  is intentionally not accepted by this narrow operation.

Structural contract changes advance the binding revision by one and every
retained route revision by one, because the existing keyed publisher binds
the entire private operator policy into each route witness. Any unrelated
configuration change, changed enrollment, account/scope, alias or request
bound is refused. This validator cannot mint spending authority.

The validator runs the existing trusted publication compiler on current
and next candidate sequentially. It then uses the existing durable
`restore` method to confirm the current committed head and HMAC witness
under the exact authority and commitment key. No publication or SQL write
is issued. An ambiguous/stale head refuses the proposal. Returned fields
are redacted operation, operator identity and revision/snapshot metadata.
An in-process weak association binds the result to the exact two validated
source objects, since a public snapshot ID alone does not necessarily
commit every private cap or attestation. Neither a copied result nor another
structurally valid source matches that association.

This is validation only, not publication permission. A future separately
authenticated private control-plane consumer must revalidate the exact inputs
and use the existing durable compare-and-swap publisher. The durable
historical route/generation checks remain necessary for retired identities
not present in the current head. A proposal may become stale immediately
after readback. No automatic publication, retry after effect, provider
failover, runtime activation, alternate public API or credential access is
provided. Independent provider funding/receipt/bounds attestations remain
prerequisites; the reviewed current contract is Conifer named-model prepaid
text only, not generic multi-vendor settlement. Distinct provider-account
routing requires separate explicit multi-cohort ledger and role design.

Local tests use the actual reviewed contract factory and trusted publication
compiler; the optional native PostgreSQL test uses a separate publisher
login and exact isolated facade to verify read-only proposals and stale
head rejection. All route IDs, account/credential generations and attestations
are synthetic. No hosted database or provider calls are used.
