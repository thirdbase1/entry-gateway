# Staged durable route publication witness

The private route compiler remains the sole canonical validator of published
admin routes and the independently trusted provider-binding registry. Its
process-local issuer can reject native route drift, but does not itself
establish cross-process publication authority. The staged 0012 migration adds
an explicit operator-enrolled publication head, immutable revision history,
and opaque per-route witness history. It does not store native transport fields,
plaintext credential references or values, request data or unkeyed hashes of
private metadata. A dedicated, operator-provisioned 32-byte commitment key
produces domain-separated private HMACs over the compiler's already captured,
canonical nonsecret native binding and transport metadata. The dedicated key
must be stable across publisher restarts; it is never stored in the ledger or
used as a provider API key. Explicit operator enrollment stores an opaque key
identity and per-authority key-check HMAC, so even an empty publication cannot
silently rehydrate under a different key. Commitment key rotation requires a
separately reviewed re-attestation migration; no rotation API is installed.

The internal adapter invokes the actual private compiler issuer with an
independently authenticated control-plane actor and immutable binding registry.
It only returns the issued publication witness after a positive committed SQL
CAS on both expected publication and binding revisions. Publication advances
one revision at a time; binding revision stays unchanged for a compatible
publication or advances by one. Missing enrollment, malformed input, stale or
conflicting revisions, and unknown commit acknowledgment fail closed. On
anything other than a confirmed publication, a locally mutated issuer is
poisoned and cannot return another witness. The query executor must commit
before acknowledging, not rely on an open ambient transaction. JSON witness
parameters must be bound as a JSON array, not a doubly encoded string.

Route history is retained even when a route is removed. Its last route
revision cannot regress. Changes in account, credential generation, transport
generation or route revision require a strictly newer route **and** binding
revision. An account change also requires a new credential generation. A changed canonical transport commitment additionally requires a new transport
generation, even if both revisions advanced. A rotated credential/transport generation may not be reused for that same route;
rollback uses new opaque generations, not historical identity replay. Unchanged
route witnesses may be retained across an admin-only publication. The stored
witness is only required metadata, not an actual provider credential or route
health claim.

A separate trusted instance can restore the current committed witness only by
reconstructing the exact canonical publication from the independently trusted
registry and matching its publication revision, binding revision, snapshot ID
and every route witness (including private keyed commitments) against one database read. This is configuration
restore, not provider dispatch or billing authorization. An old restored
snapshot is not proof it is still the active generation; live activation needs
separate admission fencing and authorized publication/registry access.

**Important boundary:** keyed commitments catch native URL, model, credential
reference and policy drift after restart even if opaque generation identities
were reused. They do not attest the actual secret value at a provider; that
remains independently bound to its immutable credential generation by the
trusted deployment secret manager. The commitment key and private registry
must remain authenticated and protected; the SQL metadata cannot repair a
compromised publisher or fabricate provider authorization.
No credential store, registry service, key rotation API, Worker transport,
HTTP route, SQL runtime-role grant or production migration is installed.
Existing logical-operation and financial admission authorities are unchanged.

The real local PostgreSQL test combines the final compiler issuer and durable
adapter with synthetic nonsecret binding profiles. It covers cross-instance CAS,
revision rollback, removed-route ABA, same-process drift, malformed witness
rollback, lost commit acknowledgment and exact restart restore. It makes no
provider calls and does not establish production publication or dispatch.
