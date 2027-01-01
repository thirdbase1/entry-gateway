# Future same-tenant, multi-account Gateway cohort

**Design and local proof only.** The current v2 Worker, database executor,
isolated role facade and private operator route proposal still authorize one
provider account per exact cohort. Keep the dark canary and migrations
0006–0017 unchanged. The new local test uses separate synthetic roles and a
read-only fixture schema; it is not a migration or dispatch implementation.

## Why the current role cannot just accept an account list

The existing `gw_v2_api.role_binding` primary key is the database login,
with one scope, one provider account and one publication authority. Runtime
startup verifies that exact scope/account cohort. The Worker authority loader
also rejects more than one provider account. Claim and receipt APIs use
the opaque provider account and original credential/transport generations,
but their current role authorization relies on the single-account boundary.
The logical model compiler and durable keyed publication history already
support multiple route witnesses; that does not itself grant multi-account
spend or settle authority.

Replacing that boundary with a list in the Worker, expanding SQL permissions,
or selecting accounts from user input would permit an account with no exact
enrollment to spend against a scope. It would also lose the distinction
between current admission and a previously granted, uncertain attempt.

### Recommended authority shape

Use one isolated runtime/reconciler login pair for one tenant scope and one
publication authority, and a private bounded account relation inside the
ledger. This has lower connection/role overhead than one login and executor
per route/account (the existing bounded Neon HTTP executor needs no new
per-route persistent connection pool), and avoids the much riskier model of one universal runtime
login accepting arbitrary tenant scopes. A separate tenant is a separate
principal/cohort; never accept a request-provided scope as the authority.

A future reviewed migration would introduce new relations and exact facade
functions, not edit the already installed single-account roles or reuse
their generic grants.

- **Cohort subject:** fixed authenticated database login, explicit role
  kind, tenant scope and publication authority. No wildcard account or
  scope, nullable authorization fields, delegable administration or
  cross-tenant role membership. One runtime and one reconciler authority
  per cohort, with separately designed credential rotation/revocation.
- **Account enrollment:** exact `(scope, publication authority, provider
  account, enrollment lifetime)`. The ledger owns a noncycling lifetime
  allocator; replacement never revives a retired lifetime. One active
  enrollment per account in the same cohort. Bound the number of enrolled
  accounts/routes. The existing account cap stays a global physical-account
  counter, while the existing scope budget protects the customer's combined
  spend. Do not infer either cap from configuration or provider balance.
- **Current route enrollment:** exact enrollment lifetime and publication
  revision, binding revision, snapshot ID, route UUID/revision, account,
  credential generation, transport generation, both keyed commitments,
  compiler-derived route/revision/tariff digests, protocol, reviewed
  receipt/contract identity, expected provider key ID and attested maximum
  cost. Match an immutable route witness under the current keyed publication
  head; a retired route, wrong generation, stale head, duplicate grant or
  unapproved authority is ineligible. The route witness is not a raw secret
  or a grant. Request-specific quote validation remains unchanged.

Today only the reviewed named, prepaid, exact Conifer text contract has
the complete staged receipt semantics. Different provider accounts under
the same logical model are possible only after separately attested
contracts and caps. Different provider implementations, pricing meters,
BYOK, routers and non-text protocols require their own reviewed contract
before authorization. No generic price/receipt inference, arbitrary endpoint,
credential reference or account supplied by an HTTP client.

New account registration is an audited private operator action, distinct
from model routing policy. Future role enrollment and publication must
commit their exact compatible state through bounded operator transactions.
Disabling an account can stop new claims/grants without discarding existing
operations. A credential or transport rotation creates a new generation
and exact route/publication witness; old generations cannot be reused.

## Admission and accounting protocol

Retain the current one-statement ledger accounting functions and logical
operation fence. A future narrow claim facade validates the actual subject,
exact active account lifetime, current HMAC publication/route witness and
exact quoted route/contract. It must atomically pin the original enrollment
and publication identity on each admitted operation; no retroactive
attachment to older rows. Recheck this original identity and current
admission eligibility before any durable dispatch grant. An uncertain
grant cannot be treated as refusal.

A proposed lock order is publication head shared lock, enrollment row,
provider account, scope, then operation. The existing account→scope
accounting functions retain their order. A future enrollment or publication
writer must obey the same head/enrollment/account order, with no account
or scope holder subsequently waiting on the head. Prove this under real
concurrency before shipping. No additional pre-model network round trip
is required: the exact enrollment check and operation pin can be part of
the same bounded SQL facade transaction.

A new request may consider an explicitly allowed compatible same-model
sibling only after an independently proven local pre-claim exclusion with
no hold, no dispatch and no provider effects. Customer/scope budget
denial, duplicate/conflict, uncertain outcome, downstream commit,
unverified amount, tool effect or post-grant interruption is **not** a
fallback grant. Keep the exact logical operation fence across accounts.

For already granted operations, settlement authorization must refer to
the immutable original claim pin instead of a mutable current route.
Reconciliation may remain possible after admission was paused or a route
rotated, using the exact historically attested credential/transport
generation, provider account, bound provider request ID, contract, quote
and positive posted receipt. Do not use a new credential or route to
repair an unknown old charge. Separate disable-new-work authority from
retained reconciliation and explicit role revocation. Current receipt
hash uniqueness conservatively rejects a repeated provider receipt across
accounts; keep holds unresolved on that collision. A provider-specific
receipt namespace change requires its own documented contract and
idempotency proof, not a guessed relaxation. Never release an uncertain
hold by timeout or retry an already granted request.

## What the local fixture proves, and what it does not

`v2/multi-account-cohort-proof.postgres.test.js` uses a disposable local
native PostgreSQL database, synthetic accounts/scope/credentials and the
existing real compiler, HMAC publication authority and ledger. It creates
a **test-only** separate read-only relation, with two distinct authenticated
fixture roles. Its only executable decision is a boolean eligibility check.
It grants no account claim, settlement, credential resolution or new
runtime authorization.

The fixture proves:

- Exact same-model, two-account compiler output and committed HMAC
  witnesses, while the existing Worker loader still rejects the same
  multi-account configuration.
- The candidate relation reads exact scope/authority/account/lifetime,
  publication, generation, keyed route witness, quote and contract/cap
  identities. Wrong scope/account/authority, malformed or mismatched
  tuple, stale publication, corrupted witness or replaced lifetime is
  denied. Even an explicitly enrolled same physical account under a
  second fixture scope cannot leak eligibility between the two logins.
- Existing runtime and reconciler boundaries are not expanded. The
  fixture roles cannot directly read or mutate enrollment/ledger tables,
  assume ledger owner or execute existing claim; the current runtime
  cannot claim or look up the alternate account.
- Owner-only ledger exercises demonstrate concurrent independent account
  reservations for one scope serialize at the scope budget; exact
  duplicate/conflict across accounts, per-account/account-total
  reservations, exact receipt settlement and conservative cross-account
  receipt collision; uncertain post-grant and wrong-generation operations
  retain their holds.

It does **not** prove a deployable mutation/activation facade, atomic
publication+account-grant transaction, immutable production claim pin,
retained reconciliation authorization, role bootstrap, enrollment
lifetime ACL design, actual private operator credential attestation or
cross-provider receipt authentication. Those are distinct future source
and local database proofs. The test-only relation must never be copied
into a hosted database or installed as a production authorization API.
No production roles, migrations, runtime defaults, provider credentials,
Cloudflare deployment or hosted data are changed here.

## Dormant enrollment identity foundation (0018)

The separate source migration
`0018-v2-multi-account-enrollment-foundation.sql` adds only empty,
owner-only identity relations and guards. It is the first structural step
toward the design, not an activation migration. The existing canary's
byte-pinned 0006–0017 migration set and runtime remain unchanged; do not
add 0018 to a hosted deployment or migration hook without separate review.

- `gw_v2_multi_subjects` records an exact future login name and PostgreSQL
  role OID, role kind, tenant scope and publication authority. Existing
  canary roles cannot be enrolled as future subjects. Future logins use
  distinct `gw_v2_multi_runtime_*` or `gw_v2_multi_reconciler_*` names,
  with no privilege, schema creation, temporary rights, old ledger access
  or inappropriate role memberships at insertion. A managed database
  creator's exact non-inheriting ADMIN-only automatic grant is permitted;
  that is still administrative trust, not application access. An actual
  future activation must independently check the live login/OID and
  role/ACL state again. The relation alone is not authentication.
- `gw_v2_multi_account_enrollments` records exact subject lifetime,
  scope, authority, provider account and credential/transport generations.
  Its composite subject foreign key rejects cross-tenant or cross-authority
  attribution. It does not store provider credentials, route URLs, budgets,
  quote values or receipt data. Existing account and scope budget foreign
  keys require prior separate enrollment but add no credit.
- The dedicated ledger owner allocates noncycling lifetimes across both
  relations. Supplied lifetime/count values are replaced by the guard;
  rollback does not recycle a sequence value. Login name/OID and exact
  subject/account/generation pair cannot be reused within historical rows.
  Identity fields cannot be edited, reactivated, deleted or truncated.
  Role rotation requires a new separately attested login. The trusted
  migration/database owner can still deliberately replace schema objects;
  these are not protections against that administrator.
- Up to 32 active account-generation rows per subject, corresponding to
  the current bounded route envelope. An AFTER row trigger atomically
  updates the single parent counter rather than counting a snapshot after
  a lock. Concurrent READ COMMITTED and REPEATABLE READ writes cannot
  exceed the cap. Retiring a child releases only that identity slot; it
  does not touch financial holds. Retiring a subject blocks additions
  immediately, and existing child rows remain historical; any eventual
  reader must require both subject and child active. Historical rows are
  never silently aged out.
- Strict installation is an actual standalone superuser path; explicit
  managed PostgreSQL 16+ installation repeats the existing database-owner
  temporary ownership-transfer guard. All new tables, sequence and trigger
  functions are owned by the NOLOGIN ledger owner; unexpected default or
  effective ACLs abort transactionally, and existing facade and role
  bindings remain byte-equivalent. No existing or future application role
  receives a grant, no new public or restricted API facade is created,
  and no enrollment row is inserted by the migration.

The optional native PostgreSQL foundation test creates its own disposable
strict and ordinary-managed databases with synthetic login roles, populates
only local fixtures, verifies exact owner/ACL rollback, malformed and
cross-scope identities, duplicate and dropped/recreated login denial,
non-reused lifetime, one-way retirement, actual concurrent caps, and
unchanged prior held/granted operations. It proves that even populated
synthetic enrollment records cannot give an existing runtime or future
fixture login direct table or dispatch rights.

**Remaining prerequisite:** a separately designed private enrollment
operator, current keyed publication/route/contract grant, an immutable
original claim pin, exact current pre-dispatch eligibility checks, retained
reconciliation authorization and the no-fallback-after-effect boundary.
The foundation has none of these mutation/dispatch/receipt permissions
and cannot be used for provider routing until those are independently
proved. No hosted migration, production credential changes or provider
calls are involved.
