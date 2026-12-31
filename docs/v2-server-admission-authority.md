# Staged server admission authority and logical operation fence

The existing HTTP gateway authenticates a configured global inference key set,
then applies an isolate/process-local token bucket and optional estimated-spend
check. It does not attach a canonical v2 customer budget scope to authenticated
requests. Metrics and administrative credentials are separate authorities;
none may imply inference authorization or customer budget access.

The dormant `server-admission-authority.js` boundary requires **both** the
server's independently verified inference bearer and a private enrollment from
credential digest to canonical budget scope. No request field or header may
supply the scope, provider account, credential reference, route plan, quote,
mode, tariff, or fallback permission. Rotated enrolled keys can share the same
logical scope. A compromised or stale enrollment cannot bypass the existing
inference verifier. The raw bearer exists only in the trusted verification
path; it is not retained in the enrollment, compiler callback, response, or
logical-operation ledger. Digests are private server configuration, not public
identities. A deployment must provision high-entropy keys and maintain a
coherent authorized enrollment snapshot; production enrollment/rotation is
not implemented here.

The server resolves the native protocol from the authenticated route and
supplies the deadline, sink and abort signal. The trusted catalog/route
compiler then selects exact routes from its immutable private snapshot and
validates the native request, capabilities and tariff. It obtains customer scope
from this boundary, never from model JSON. This module does not implement a
second compiler or a second spend ledger. The local test supplies a fixed
synthetic plan only.

Migration 0011 adds an immutable durable logical-operation fence to the
existing staged v2 ledger, separate from per-attempt spend reservations. The
operation identifier is hashed in a scope-specific domain; the exact plan
fingerprint is retained. A positive committed insert is the only admission
acknowledgment. Duplicate, conflict, timeout, ambiguous commit, and expired
operations cannot authorize another run. The executor must return only after
its transaction has committed; an open caller transaction is not sufficient.
There is no automatic cleanup, replay, takeover or response recovery. A future
reconciliation policy must preserve ambiguity and cannot infer a refund or
retry from elapsed time. Exact per-attempt accounting claim/grant and receipt
verification remain the sole provider dispatch/spend authority.

## Cloudflare Worker boundary

`worker.js` uses the `cloudflare:node` bridge to the existing Express server,
with `nodejs_compat` and request-scoped `waitUntil`. Neither process-local
admission state nor the Worker invocation's lifetime establishes a distributed
logical-operation lock or durable financial commit. The current metrics path
can degrade to in-memory data; it must not be reused as the fail-open admission
store. A production Worker needs a separately authorized, bounded SQL executor
using a supported Worker transport and the same committed transaction semantics,
plus exact native stream/disconnect ownership guarantees. Settlement must not
inherit the client abort. `waitUntil` is not a substitute for durable receipt
reconciliation or positive commit acknowledgment. No such production binding,
role grant, migration, auth middleware or dispatcher is installed.

The local Node test exercises two independent loopback HTTP instances with
actual synthetic accounting against disposable PostgreSQL, including concurrent
same-scope requests, rotated keys, distinct scopes, conflicting request plans,
and a lost positive database commit acknowledgment. This is not a live Worker
or external provider proof. Apply 0011 only to the isolated staged fixture after
0006–0010 and do not auto-apply it to production.
