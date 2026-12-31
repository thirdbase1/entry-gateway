# Cross-contract Gateway v2 integration proof (staged)

`v2/durable-route-admission.integration.postgres.test.js` composes the actual
private publication CAS and HMAC witness restore, canonical route compiler,
server-side customer enrollment boundary, durable logical-operation fence,
provider health policy, and existing bounded accounting ledger. The fixture
uses a disposable loopback PostgreSQL database with migrations 0006–0012.
No real provider, credential lookup, network transport or production account
is enrolled. Synthetic provider dispatch and positive receipt verification
are explicitly supplied by the fixture, not by a live adapter contract.

The test verifies exact route/account/credential generation across the
prepared native request and accounting quote. It checks unauthorized and
private-route requests, mismatched publication witnesses, concurrent logical
idempotency across independent restored publishers, the real SQL provider
availability/budget exclusions, and sibling routes sharing one account cap.
Only actual acknowledged settlement permits synthetic successful health
cleanup; local no-dispatch exclusions remain distinct from provider errors.
This test does not establish a real provider's irreversible terminal receipt,
enforceable price maximum, or a distributed health/transport lifecycle.

Before production activation: independently authorize deployment-owned
publication keys/generations and customer enrollments, provision dedicated
ledger scopes and explicit SQL grants, validate a real Worker native ingress
adapter and exact credential binding, prove provider-specific request maxima
and terminal receipt contracts, verify transport ownership/deadlines and
reconciliation across restarts, and prepare an independently reviewed
configuration/migration/canary/rollback plan. Existing Worker, server,
production routes and billing remain unchanged. No automatic migration or
provider selection is enabled by this fixture.
