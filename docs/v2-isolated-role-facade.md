# Staged dedicated database roles — isolated Conifer canary

This is not a production migration or general multi-tenant role service.
Migration 0016 follows 0006–0015 in a dedicated clean database. It neither
creates login roles nor stores passwords. Only a separately authorized
operator provisions exactly four DB roles: `gw_v2_ledger_owner` (NOLOGIN),
`gw_v2_runtime`, `gw_v2_publisher`, `gw_v2_reconciler` (distinct logins).
All are non-superuser, no role creation/database creation/replication or RLS
bypass, with no memberships in either direction; no database/schema creation
or temporary table privileges. The operator/database owner must remove the
default PUBLIC TEMP privilege **only on the isolated database**, ensure
public schema creation is restricted to trusted database/schema ownership, and the database and preexisting ledger object owners are the explicit migration session owner or the dedicated ledger owner,
and provision required CONNECT access. No broad role grants or sharing with
the existing metrics/application DB. Use native authenticated role login,
not SET ROLE via a more privileged shared connection.

The migration installs narrow SECURITY DEFINER wrappers in a new protected
schema, owned by a non-login service role, with fixed pg_catalog search path,
qualified underlying names and no caller-supplied dynamic SQL. The original
ledger functions remain invoker functions. Runtime gets no direct ledger
table read/write, admin/publisher role binding, DDL or underlying function
execution. Publisher gets exact publication CAS and restore. Reconciler gets
only exact known generation-marked lookup and settlement, no new claim,
grant, bind, provider POST or generic terminal settlement. Ledger owner
access remains narrowly confined to named ledger relations and function
dependencies. The migration rejects unsafe role configuration, preexisting untrusted ownership (including owners who could self-grant), unrelated default/explicit ACLs, and mismatched effective wrapper grants; deployment must independently ensure no later grant drift or ownership
change. Role creation/passwords/resource names are external provisioning.

The operator enrolls a single canonical scope and provider account for each
runtime/reconciler login, plus the publication authority. Publisher binds a
single authority. A missing binding fails closed. The actual runtime reads its exact authority/scope/provider-account binding through a runtime-only zero-argument facade before reading the commitment key or installing the runtime. The private operator source must declare one canonical scope and one provider account matching that exact binding; multiple rotated bearer digests may share the same scope. Scope/account checks
before claim and exact stored operation checks before lookup/grant/settlement
are enforced at the DB boundary. Runtime cannot use the obsolete generic
claim/grant or old non-reconcilable Conifer claim. This does not authenticate
provider receipts inside PostgreSQL: the trusted runtime/reconciler verifies
the provider's receipt before calling SQL, which verifies the durable exact
receipt identity, amount and caps. A compromised service principal could
still misuse its own authorized cohort; this is not a claim that one shared
runtime login isolates multiple customers.

`isolated-role-statements.js` maps the existing statement vocabulary to the
facade after ordinary bounded parameter validation, before the Neon request.
The original result metadata, shape/identity validation and request-owned
timeout/cancellation logic remain unchanged. The Worker gate now requires
`GATEWAY_V2_DATABASE_ROLE_MODE=isolated-conifer-runtime-v1` before reading the
dedicated `GATEWAY_V2_DATABASE_URL`. Its exact role username is
`gw_v2_runtime`; the executor accepts only an explicit reviewed Neon endpoint
and no arbitrary URL options. No env path selects the disposable invoker
test transport. The separately authorized operator process uses explicit
`isolated-conifer-publisher-v1` / `isolated-conifer-reconciler-v1` modes and
separate matching role login URLs, never Worker runtime secrets. Each mode
has a fixed statement allowlist before any transport. Generic/old statements,
wrong roles, missing role mode, or invalid connections reject without
falling back to public SQL or metrics.

Use a separate protected canary Worker with one dedicated inference caller
and dedicated test scope/provider account, no public production route/DNS
promotion. Existing v1 deployment remains untouched. Gate actual private
authority config, committed exact publication, independent auth, approved
Conifer prepaid-only credential and provider-bound receipt. Do not turn on a
deployment-wide v2 native gate for general production users. Stop ingress
on rollback but retain ledger and unresolved claims; never manufacture a
refund or retry in legacy. The external operator's role grants, independent
provider evidence, live managed Neon endpoint and limited canary spend are
not included in this source proof.

The disposable PostgreSQL fixture uses actual separate non-owner login
connections and rejects unsafe default TEMP privileges/owner role membership,
direct reads/writes/DDL, an actual preexisting runtime-owned ledger relation, adverse default EXECUTE privileges with transaction rollback, cross-authority publication/restore, cross-scope or
account operations, generic grants and cap overflow. Synthetic exact
receipt binding/settlement remains idempotent, and another pre-existing scope stays unchanged. The bounded Neon driver wire is exercised over a loopback fixture proxy to actual distinct PostgreSQL login connections, and actual production-entry Workerd synthetic canary verifies missing mode/wrong role fail closed, default off, successful generation-bound settlement and duplicate refusal.
