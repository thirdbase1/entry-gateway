# Conifer named-model prepaid contract (staged)

Official sources checked December 31, 2026:
[API headers and cap](https://www.conifer.build/docs/gateway/api/),
[Billing](https://www.conifer.build/docs/gateway/billing/), and
[Request receipt schema](https://www.conifer.build/docs/gateway/usage/).

Conifer documents a nanodollar request cap, applied before dispatch at its
worst-case list price; the cap is enforceable on its own provider accounts
but **not** on a workspace's own provider key. A router may pay for passed
answers separately. Consequently this initial contract supports only an
operator-attested prepaid-only workspace (no BYOK), a named model on the
fixed first-party Chat Completions URL, and plain bounded text input. It
does not support routers, arbitrary tools, stateful responses or other
protocols. The provider sends its own request ID and posts a terminal receipt
containing actual prepaid debit. The contract does not estimate that debit
from configured rates, usage aliases, response headers or zero-filling.

The server-owned enrollment must establish actual account/key mapping,
prepaid-only configuration, exact model membership, credential/transport
generation, and a positive maximum accepted by Conifer. The private witness
fields are not independent verification of workspace configuration. A
workspace configuration change invalidates enrollment. The initial customer
charge is explicitly provider-pass-through, not an implicit margin policy.
The cap is not a charge and excludes top-up/payment overhead.

The native runtime must project the branded contract only, set exactly
the documented cap and attempt-scoped idempotency headers, grant dispatch
once through the provider-bound lane, authenticate the actual response
URL/headers, and durably bind its returned request ID to the exact attempt
before reading the fixed GET receipt endpoint. It must confirm that binding
again (SQL lookup) before posting any settlement. Do not resend any POST
after a dispatch grant or ambiguous provider result. Missing request IDs,
missing rows, cancellations, lost or estimated outcomes retain their hold.

Receipt validation is intentionally restrictive: completed HTTP 200,
prepaid, named model, same key and request ID, standard tier, explicit
nonestimated usage, no discount, no unpriced meters or recorded fallback
attempts, only known token meters with explicit cache-write variant if
present, line-level nearest-nanodollar arithmetic, exact line totals and
input/output partition, and positive posted debit no larger than the enforced cap.
Any unsupported valid provider receipt remains unresolved for independent
reconciliation; explicit zero debit also remains held until its separate contract is established. Do not promote absent counters to zero. Read receipt bodies
are frozen and bound to the exact attempt and quote in the trusted adapter
instance, not accepted from a client or arbitrary object.

The pure contract and local mocked GET tests have no provider credentials,
live API call, production data, deployment or autonomous retry. Its
activation requires the reviewed native runtime integration and an exact
provider-bound terminal settlement function after migration 0009; ordinary
claim/grant/settle cannot authorize this lane.

Run `node --test v2-conifer-named-prepaid-contract.test.js` locally.
