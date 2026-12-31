# Protected Gateway v2 canary (staged; not deployed)

Do not enable the v2 native gate on the existing production Worker. The
separate configuration `wrangler.canary.jsonc` targets
`entry-gateway-v2-isolated-canary` instead. It ships with all three deployment
gates off, no account ID, no custom route, no workers.dev or Version URL, no
service bindings to production, no real credentials or site URLs, no CI job,
and no changes to the ordinary production Wrangler configuration. Verify
these settings in the actual Worker dashboard after any authorized upload;
a local dry run does not establish live network reachability.

The only entry point is `POST /v1/chat/completions` without a query string.
The outer canary policy validates the three explicit gates, exact isolated
runtime role mode and one dedicated high-entropy inference bearer before
loading the native Worker. It rejects a multi-key or legacy model discovery,
route, image, decision, metric database/auth or estimated-spend configuration.
The only approved upstream hostname is the named provider hostname already
validated by the reviewed Conifer contract. One local concurrent request,
one ingress lease and one in-flight database request are required; these
local bounds do not replace durable account and customer caps. The existing
server's incidental in-process counters are not cost/receipt admission
authority. There is no legacy provider, generic native route or external
metrics fallback. Unknown/disabled/unavailable cases cannot run paid work
through v1.

## Secure operator steps, only after the independent role review

1. Prepare a **dedicated** managed Neon test database with migrations 0006–0016,
   reviewed ownership/schema/role grants, dedicated role logins, role-side
   timeouts, exact cohort binding, narrow provider/customer nano-USD caps and
   unresolved-operation cap. Verify using the actual non-owner logins;
   do not reuse the Entry production or Gateway metrics role. The runtime
   login must be `gw_v2_runtime`. Publisher and reconciler credentials stay
   outside this Worker. No live role, database or grants are provisioned here.
2. Independently confirm the provider account is prepaid-only, own-provider
   keys disabled, exact named model/key ID, provider's maximum-cost enforcement
   and posted receipt contract, and model-specific text request bounds.
   Use a fresh short-budget canary credential generation, not a legacy key
   copied from production. Store the trusted external evidence privately.
3. Through the selected Cloudflare account's authenticated secret manager
   provision **only on the isolated canary Worker**:
   - `GATEWAY_API_KEYS`: one new high-entropy canary-only inference bearer.
     The authenticated calling service holds the same value privately.
   - `GATEWAY_V2_DATABASE_URL`: dedicated runtime-role URL.
   - Separate `GATEWAY_V2_PUBLICATION_AUTHORITY_ID`,
     `GATEWAY_V2_PUBLICATION_COMMITMENT_KEY_ID`, and
     `GATEWAY_V2_PUBLICATION_COMMITMENT_KEY_HEX`: exact enrolled authority,
     opaque key identity and new 32-byte private HMAC secret.
   - Exact reviewed bounded private `GATEWAY_V2_AUTHORITY_CONFIG_JSON` or
     private manifest/chunks, and one generation-specific provider secret
     binding as described in [operator authority](v2-operator-authority-config.md).
     Keep the cohort scope/account identical to the isolated DB role binding.
     Never export values from the production Worker, put them in version
     control, chat, a plaintext config file, logs, or a public URL.
   - Explicitly supply the exact audited provider hostname in
     `UPSTREAM_HOST_ALLOWLIST`; no broad host list. All legacy settings absent
     or canonical empty lists. Keep the three gates off while provisioning.
4. With the separate publisher role and correct dedicated HMAC key, commit the
   exact private operator publication and restore it from a fresh process.
   Verify the runtime role cannot publish, read other scopes, or perform
   unapproved SQL. The configuration alone does not authorize provider spend.
5. Upload the exact reviewed artifact only to the isolated Worker after explicit
   deployment authorization. Connect it as a service binding on an independently
   authenticated operator-only caller; do not attach to the production gateway,
   expose workers.dev/Version URLs, add a public route, or connect GitHub
   automatic deployments. The caller must not expose an unauthenticated
   forwarding endpoint. Cloudflare Access can protect a separate caller if
   provisioned and verified independently; the target still requires its
   dedicated bearer because Access context is not automatically propagated
   through service bindings. If no protected caller exists, stop here.
6. Explicitly authorize the bounded canary activation and enable all three
   gates on that exact isolated version via private operator configuration.
   Confirm no public routing, role cohort readback, valid-auth success through
   the protected caller, invalid bearer rejection, and a single approved
   bounded generation test only after independent real receipt evidence is
   available. Verify posted provider receipt and exact ledger charge, and
   duplicate operation refusal. Never reuse an old operation identifier to
   dispatch a new provider call. No paid call is included in this staged proof.

Rollback: disable ingress at the protected caller first, then all three
canary gates; disconnect the binding or keep the separate service unreachable.
Preserve the exact release, ledger, private publication history and unresolved
holds for receipt-based reconciliation. Do not reroute failed v2 operations
to v1, delete accounting records, reset caps, or imply a refund without
independent proof. Do not change the existing production Worker or its DNS.

## Local evidence

The pinned Wrangler dry run of the real canary config bundles without a
deployment. The production entry is lazily imported only after the outer
policy permits the exact endpoint. The actual Workerd fixture calls the
isolated service through a separate synthetic service-binding caller (the
target has no direct socket), mocks only the dedicated Neon and named provider
responses, and verifies default closed, wrong bearer/multi-key, missing
mode, legacy config rejection, non-canary endpoint denial, one generation-
bound settled success, hidden provider receipt header, duplicate refusal
and missing-provider-secret refusal. No external provider, hosted database,
or Cloudflare deployment is used. Actual disposable PostgreSQL role/effect
proof is separate.

Official references: [Service bindings](https://developers.cloudflare.com/workers/runtime-apis/bindings/service-bindings/),
[workers.dev routing](https://developers.cloudflare.com/workers/configuration/routing/workers-dev/),
[Version URLs](https://developers.cloudflare.com/workers/versions-and-deployments/version-urls/),
[Workers secrets](https://developers.cloudflare.com/workers/configuration/secrets/).
