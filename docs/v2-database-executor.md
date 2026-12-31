# Staged v2 database executor (Node and Worker)

The existing HTTP gateway's metrics and circuit-breaker storage uses the
installed `@neondatabase/serverless` 1.1.0 HTTP driver. That store is deliberately
fail-open and is not a financial, publication or logical-operation authority.
The separate dormant v2 executor uses the same driver but never reuses its URL,
role, in-memory fallback, or cached spend estimate.

`createV2DatabaseExecutorFromBindings(env)` returns null without reading the
dedicated URL unless `GATEWAY_V2_DATABASE_ENABLED=1` is explicitly set. With the database gate enabled it requires `GATEWAY_V2_DATABASE_ROLE_MODE=isolated-conifer-runtime-v1` before reading the URL; the URI must name `gw_v2_runtime` on a reviewed Neon endpoint. It never selects the invoker transport through bindings. The
operator must provision `GATEWAY_V2_DATABASE_URL` for a dedicated restricted
v2 PostgreSQL role and the staged schema, separate from the metrics credential.
The role-specific facade and separate publisher/reconciler modes are described in [isolated role facade](v2-isolated-role-facade.md). An exact duplicate metrics URL is rejected; distinct URL strings alone are
not proof of independent role grants. Optional query timeout is
`GATEWAY_V2_DATABASE_QUERY_TIMEOUT_MS` (100–10,000 ms, default 3,000), and
per-executor in-flight limit is `GATEWAY_V2_DATABASE_MAX_INFLIGHT` (1–4, default
4). Construction is pure; create one executor per trusted isolate/runtime
configuration and issue each query only inside the current request context.
The factory does not mount an HTTP route or activate v2 inference.

The exact statement vocabulary is shared by the existing accounting store,
logical-operation fence and publication adapter. Arbitrary SQL, sparse or accessor-backed arrays, custom iterators and
extra own properties, malformed or oversized publication witness lists,
and unexpected result rows fail closed. Arrays are copied by bounded own
data indexes, not caller-specified iteration. Exact Neon field names, SQL
type IDs, counts, per-statement status enums and identity-bound result
shapes are validated before handing results to the existing store. The dedicated role must have only required function/lookup access and
must set server-side statement/lock timeouts; the transport timeout alone does
not prove PostgreSQL canceled or rolled back an already transmitted statement.
Each Neon HTTP query is independently committed, never part of an unconfirmed
ambient transaction. The publisher's one JSONB parameter is encoded as JSON
text (Neon's JS-array encoding is a PostgreSQL array, not a JSON array).

A fresh abort signal and deadline apply to every operation, independent of
client disconnect. No retry occurs after an ambiguous acknowledgment. The
underlying driver promise is assimilated exactly once (the Neon query thenable
executes on assimilation). If a transport ignores abort, its in-flight slot
remains reserved until actual completion, even if the caller already received
an unknown result. This is a local limit, not a global query budget. The SQL
functions retain durable logical, publication and spend state on uncertainty.
Only the fixed SQL result shapes are admitted; the driver's own HTTP JSON
parsing occurs before the local result-size check, so this does not claim an
independent network-response memory bound.

## Worker compatibility and local proof

The pinned Worker uses `cloudflare:node` `httpServerHandler` with the current
compatibility date. Actual Workerd rejected `fetch` redirect mode `error`
without an extra compatibility flag; the executor uses `manual`, which
prevents automatic redirects and makes the driver reject a 3xx instead. No
new Worker flag is required. The existing metrics global fetch wrapper can
impose an additional earlier timeout; the dedicated executor still supplies
its own fresh signal and never invokes metrics fallback.

Local tests exercised:

- Actual Neon driver, exact fixed SQL vocabulary, typed JSONB wire encoding,
  fresh timeout, one assimilation, and conservative slot ownership when
  synthetic transport ignores abort.
- Actual Neon HTTP wire over a loopback fixture proxy to disposable PostgreSQL:
  publication/restore, durable logical fence lost positive commit acknowledgment,
  accounting claim/grant/lookup/idempotent settlement. This proves query shape
  and actual SQL behavior, not the managed Neon proxy itself.
- Actual pinned Workerd Node bridge with synthetic outbound only, actual Neon
  driver and existing metrics timeout wrapper: successful claim, denied
  arbitrary SQL, no redirected request, deadline refusal and recovery. The
  fixture has no external destinations or real credentials. Existing Worker
  entry locally bundles with Wrangler dry-run; no deployment is performed.

Official references: [Neon serverless driver](https://neon.com/docs/serverless/serverless-driver),
[Neon driver configuration](https://neon.com/docs/serverless/serverless-driver-configuration),
[Cloudflare Node HTTP bridge](https://developers.cloudflare.com/workers/runtime-apis/nodejs/http/),
[Cloudflare request context](https://developers.cloudflare.com/workers/runtime-apis/context/),
[Cloudflare platform limits](https://developers.cloudflare.com/workers/platform/limits/).

Production prerequisites remain: dedicated role/ledger and tested managed
Neon endpoint, secure key and binding enrollment, committed publication
readback, provider-specific enforced quote and authenticated receipt proof,
actual runtime request/response ownership and authorized rollout. `waitUntil`
may extend a request for a bounded time; it does not manufacture database
commit, provider settlement, or durable reconciliation. No production schema,
credential provisioning, role grants, route activation or Worker deployment
is included.
