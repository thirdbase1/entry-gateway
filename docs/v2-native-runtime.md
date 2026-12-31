# Staged native HTTP runtime

The existing Express native language endpoints continue to use the legacy handler unless GATEWAY_V2_RUNTIME_ENABLED is explicitly set to 1. The flag alone does not install any authority: an enabled but uninstalled handler returns 503 and **never** silently falls through to v1. The existing Worker entry and deployed configuration remain unchanged. Trusted bootstrap must explicitly call installGatewayV2NativeRuntime with an explicit upstream allowlist and the following independent dependencies:

- Dedicated, bounded, acknowledged SQL executor for the v2 tables, current authenticated publication source and publication commitment-key authority; no legacy estimated-spend/metrics database fallback.
- Server-owned enrolled inference credential hashes and canonical customer budget scope; actual existing Gateway API key verification and rate limiting remain mandatory. No request JSON selects a customer scope, provider account, native target, credential or billing quote.
- Exact provider contract registry matching selected route/revision/tariff/account/credential and transport generations. Each enrolled contract must provide an enforceable native request maximum and verifiable terminal receipt; no route is automatically enrolled from a catalog price or health observation. Provider-bound lanes that require their own specialized grant/receipt path are not enrolled by the generic adapter.
- Trusted generation-bound credential resolver, server-side token/output bounds, and native protocol contract. Keys are resolved only for the positively granted dispatch and attached to the existing native request headers. The configured upstream host allowlist is checked; redirects are manually rejected without following. The trusted provider contract does not receive a provider API key.
- Reviewed local resource bounds and admission/reconciliation controls for the chosen deployment.

The client sends the native protocol request using its exact public model and a stable Idempotency-Key (16–128 safe characters). Provider fallback is opt-in with X-Entry-Provider-Fallback: 1. Text/plain prompts are not admitted in this first v2 lane. Explicit free-only intent survives selection and requires a genuine zero-bound provider contract, not just zero configured prices.

## Execution

Each authorized request restores the exact current durable publication and compiles its issued witness, then uses existing logical/capability selection and native assembly. The selected candidate handle binds the immutable request, effective tariff, provider and generation. A durable logical operation fence prevents redispatch. The existing bounded accounting engine and store atomically reserve, grant and settle provider/customer amounts. Local health selection and lease claims use existing exact-route policy and do not override durable account availability or budget. There is no default provider contract and no synthetic accounting success in runtime.

Only exact provider_availability/provider_budget results from SQL's pre-insert claim may advance the explicit allowed same-model chain after no dispatch/commit and actual cleanup. Caller budget denial, unknown claim/grant, post-grant provider errors or missing receipts do not continue to another provider or legacy path. An unresolved granted operation retains its hold. Process-local health leases for unresolved effects remain conservatively pending; a bounded map rejects excess state rather than forgetting unresolved work.

The native HTTP and Worker-compatible transport uses the existing native request header builder and response parser. Existing usage observation/merge is diagnostic input to the trusted receipt contract, not proof of provider cost by itself. Native nonstream output is buffered within the configured cap and published only after verified settlement. SSE bytes are framed incrementally with exact LF/CRLF wire preservation and existing outcome parser/backpressure. The staged terminal fence retains the first protocol completion/terminal-usage event and every following raw byte, including DONE, until durable verified settlement. Bare CR, malformed UTF-8/JSON and incomplete trailing events fail closed. Earlier complete content events can be forwarded; unknown accounting or abort never releases the terminal suffix or retries. A distinct post-settlement finalizer emits the bounded exact retained suffix once, then ends the socket. No adapter callback is reopened after dispatch. Provider error bodies/headers are not forwarded, and only the native status/content type is used. No raw credentials or provider error details are logged by this adapter. Operator authority, SQL acknowledgements, provider credential/header fetch and receipt callbacks have bounded awaits; underlying late/never-resolving promises remain locally owned, with a bounded pending set and unresolved financial/health holds. Client abort does not manufacture successful settlement. Async quote callbacks are rejected before grant; synchronous quote/policy/parser functions must remain trusted and synchronous (JavaScript cannot preempt a blocked isolate). The input cap is 256 KiB, response cap defaults to 256 KiB, and shared deadline is bounded. These are per-request limits, not a distributed memory bound.

## Validation and remaining activation gates

The local HTTP test runs the real Express endpoints, actual v2 publication and account/operation SQL, actual native request/response path, and a loopback mocked OpenAI-compatible upstream. It verifies default v1 routing, enabled-but-uninstalled refusal, enrolled key and idempotency checks, explicit fallback only for paused/exhausted providers with no reservations, nonstream and SSE settlement, eight concurrent duplicate contenders (one dispatch), provider error/redirect/unknown stream holds without fallback, and mutated native binding rejected on durable restore. Synthetic receipt authority is intentionally not a live provider proof. The raw SSE terminal fence tests all four native protocols with byte-by-byte fragmented frames, CRLF, malformed/truncated/abort and misleading event metadata. An optional locally installed actual AI SDK decoder fixture verifies successful finish only after settlement, and unknown receipt produces error without successful finish; composed HTTP for every protocol and actual Workerd lifecycle still require deployment qualification.

The v2 HTTP adapter is deliberately dormant. Real native provider-enforceable maxima and authenticated receipt contracts (including any provider-specific grant), a dedicated least-privilege DB role and migration rollout, deployed trusted credential/publication registry, health/ingress distributed ownership, generation-bound credential readback and worker admission/pinning across publication transitions remain prerequisites. Old compiled tables may be used only for already admitted pinned work; a live publisher/worker must enforce that lifecycle. A new feature flag alone cannot establish these conditions. No current Worker config, production database, provider account or credential was changed.

Run `GATEWAY_V2_FIXTURE_PORT=<isolated loopback PG port> GATEWAY_V2_FIXTURE_DRIVER=<local test driver> node --test v2/native-http.postgres.test.js`. Existing legacy `node --test nonstream-response.test.js` remains unchanged.

For actual SDK decoding, additionally set GATEWAY_V2_FIXTURE_AI_SDK_DIR to an already authorized local node_modules containing ai and @ai-sdk/openai. No SDK dependency is installed or downloaded by the test. Raw fence tests: node --test v2/sse-settlement-fence.test.js.

Independent local proof: `v2/native-http-neon.postgres.test.js` repeats the same installed Express/SDK fixture with the real bounded Neon HTTP driver, via a test-only strict loopback wire bridge to disposable PostgreSQL. Under eight simultaneous contenders the four-slot executor may explicitly refuse an unconfirmed admission with 503; this is not counted as a durable duplicate, and at most one dispatch is observed. The original direct SQL run still requires seven confirmed duplicates. `v2/native-runtime-workerd.test.js` builds the actual existing Worker via Wrangler dry-run only and tests default legacy routing, enabled-but-uninstalled 503 and invalid auth in actual Workerd, with zero synthetic outbound requests. This proves the dark gate, **not** installed Worker streaming, which still requires separate deployment qualification. All provider HTTP and receipt evidence in the installed-runtime fixture is synthetic; no live contract or enrollment is inferred.

### Optional shared provider concurrency

Migration 0013 adds an operator-configured `unresolved_operation_cap` on each
canonical provider account. NULL preserves the earlier count-unlimited behavior;
financial caps and availability still apply. Set and verify explicit positive
caps before enabling the staged runtime. It counts existing **held** operations
(including zero-price requests and pre-grant reservations), under the same
account → customer scope locks used by claim and receipt settlement. It does
not derive capacity from a provider model alias, request timeout, local breaker
or process availability. Lowering a cap does not cancel already granted work.

A confirmed capacity denial occurs before inserting an operation or hold. It
is nevertheless conservative non-retryable in this runtime; callers cannot
force a new route or replay the admitted logical operation. Only independently
verified terminal accounting transitions release that operation's capacity.
Unknown receipts and ambiguous claims retain occupancy, even after restart or
arbitrary age. Operator reconciliation must use existing exact receipt/fence
authority, never expire rows just to recover capacity.

This counts unresolved accounting attempts per enrolled account, not actual
concurrent upstream executions, global process heap, or tenant ingress. Local
health and callback ownership remain per process/isolate. Provider availability
CAS remains the durable eligibility authority; circuit state and probe
observations are advisory only. The native runtime now also bounds the await
of the trusted inference authentication callback. A full weighted memory gate
requires ownership of parsing, every abandoned callback and the actual sink
terminal; this patch does not claim or enable that protection.

### Staged Conifer named prepaid lane

The native runtime can only select the separately issued Conifer named-model
prepaid contract, never a generic adapter on its canonical gateway host.
It supports the deliberately narrow OpenAI Chat same-wire text lane, fixed
HTTPS endpoint, exact published route/credential/transport generation, and
operator-attested prepaid exclusivity (own-provider keys and routing disabled).
No generic provider amount guarantee follows from this contract. The operator
must independently establish the cap and funding policy for the exact key
and named model before enrollment.

The existing operation fence and account/customer accounting hold both
precede the provider-bound dispatch grant. The actual POST carries the
exact reserved max-cost nanousd header and the issued attempt UUID as its
Idempotency-Key. A provider response must carry the exact authenticated
request/model correlation; the binding SQL commit must be acknowledged
before any native content can leave the runtime. One bounded read-only GET
fetches the official posted receipt. Verification requires exact persisted
scope, attempt, quote, provider account, expected key and request identity,
a receipt object issued by the private parser, and a nonestimated completed
prepaid pass-through debit. The bound settlement is separate from generic
settlement; there is no replay, alternate route or zero-cost inference after a
grant. Native completion stays behind the existing terminal SSE/JSON fence.

A missing, delayed, partial, estimated, incompatible, zero/uncertain or
unverified receipt retains the existing hold; a timed-out GET or ambiguous
binding is not authorization to retry inference. No upstream cost, key or
receipt identifiers are published to clients. This remains disabled unless
the dedicated migration, restricted database role, exact private publication,
independent funding/key attestation and Worker bootstrap are installed and
tested. The fixture only uses loopback HTTP and disposable PostgreSQL, never
a live provider or customer account.

### Native ingress ownership and per-instance envelope

Every explicitly enabled native v2 HTTP route first performs the existing
synchronous bearer authentication/rate guard before even parsing private
operator envelope settings, then reserves the existing
weighted ingress envelope **before** parsing its body. Rejected slow
uploads never own an envelope and their input is promptly closed. The v1 default and
legacy test-only registry path are unchanged. A late enable/disable or
uninstalled/ambiguous Worker authority is refused instead of falling through
to the other runtime. Authentication and existing guards still precede the
first trusted Worker authority initialization.

The estimate reserves the full 256 KiB decoded-input cap and configured
response budget (with conservative input/output multipliers and fixed
overhead). `GATEWAY_V2_NATIVE_INGRESS_MAX_LEASES` defaults to 8;
`GATEWAY_V2_NATIVE_INGRESS_READ_MS` defaults to 10,000. The existing native
response limit defaults to 256 KiB aggregate and can explicitly be raised
(up to 32 MiB) with `GATEWAY_V2_NATIVE_INGRESS_RESPONSE_BYTES`; a smaller
trusted runtime response limit may also be used. Installation refuses a
runtime limit greater than its admitted envelope. The Worker additionally
refuses an envelope estimate above 32 MiB total or more than 16 leases.
Larger responses therefore require appropriately fewer concurrent leases.
This is an explicit staged aggregate response limit, not a claim that
streaming holds the entire aggregate in memory. Existing per-event output
bounds, incremental forwarding and backpressure remain. Oversize input or
output is refused/interrupted, not silently truncated or retried.

The envelope releases only after the actual downstream sink finishes/closes
**and** all request-owned work (including abandoned auth, publication, SQL,
quote, transport, receipt and cancellation callbacks) has completed. The
dedicated Neon executor propagates its already-native underlying I/O promise
to the envelope even after its own timeout race returns. Any alternate
trusted query adapter must provide equivalent actual ownership tracking. Client
disconnect or a timeout is never proof of callback completion. A late
transport response and its actual cancellation remain owned. The durable
operation/account limits still retain unknown spend independently. Worker
waitUntil requests local cleanup lifetime subject to platform limits; no
claim is made that an isolate survives this lifetime or owns other isolates'
requests, that the estimate measures actual heap, or that this provides a
global memory/concurrency cap.
