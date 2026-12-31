# Staged provider health and failover decision contract

This is a **dormant policy foundation**. The production gateway, existing model-level circuit breaker, routing, provider calls and cost accounting are unchanged. The pure module does not fetch, send, charge, store secrets or publish routing decisions. It is not an automatic retry system.

The current fallback handler guards a logical model's chain with one shared breaker. Its threshold can therefore stop a healthy sibling route, including another credential serving the same model. V2 stages a separate health state for an exact route/credential generation, while leaving the existing behavior intact until an integration is verified.

## Outcome classification

A protocol adapter must supply a trusted origin and, when necessary, structured verified provider disposition. Never infer an exhausted account from a message string or accept a client-supplied label.

| Outcome | Health action |
| --- | --- |
| Verified provider account credit exhausted | Cool that route immediately |
| Verified provider credential rejected | Cool that route immediately |
| Provider 429 | Cool that route; respect validated Retry-After |
| Provider 408, 5xx, transport timeout/network error | Count failure; cool at configurable threshold |
| Request validation/verified user-request error | Do not penalize provider |
| Verified local provider_availability or provider_budget exclusion | Do not penalize provider; no provider was admitted |
| Client cancellation, shared gateway deadline or ambiguous failure | Do not penalize provider |

An unqualified provider 401, 402 or 403 is ambiguous, not permission to retry or switch credentials. Only the protocol adapter can establish whether the provider account or request is at fault. No model or route should be described as available merely because a cooldown elapsed.

## Health state and ownership

- Supply an opaque exact route/credential-generation key, not the logical model or provider label alone. A credential rotation creates a new key. Supply a distinct health authority ID when replacing the state authority; do not recycle an authority ID on restart.
- The policy validates bounded thresholds, configured duration and per-route pending limit. An explicit valid provider Retry-After longer than the configured default bound is honored, not shortened.
- Claiming grants a sequence- and generation-bound lease for the current state. A cool route can be probed only after its cooldown, with explicit probe authorization and no unsettled attempts; at most one probe is pending. Merely reaching a deadline does not release a pending lease. Duplicate, wrong-authority and stale-generation settlement cannot alter current health.
- Settlement requires definitive release of that exact attempt. A positive probe result restores health; failed/inconclusive probes cool again. Older concurrent attempts can remove their own lease but cannot reopen a newer generation. Request errors and cancellation of a normal attempt leave health alone. A verified local exclusion does not penalize either a normal attempt or a probe: if a probe lease was claimed first, release it back to its already-due cooldown without extending it.
- Callers must serialize the read/claim/settle transitions against a current authoritative state; this immutable reducer is not shared memory, a database lock, distributed reservation or an idempotent billing ledger. Restart and abandoned attempt recovery require a durable cleanup/provenance design. No automatic probe request is created by the module.

## Failover and exhaustion

The decision chooses the earliest qualified route from the caller's immutable, registry-ranked candidate list. The admission owner must provide the exact request key, configuration snapshot, resolved model/native protocol, free-only intent, verified request ownership, connected caller, deadline, and complete authorized attempt history. Each candidate must independently pass compatibility and budget admission and bind the exact route revision and authority generation. Historical attempts must match that same route intent, revision and authority in the immutable snapshot. The configured-zero-price flag only restricts route selection; it does not prove the provider's invoice.

A new request can select its initial eligible route. After any prior attempt, the caller must explicitly authorize fallback. A different route may be selected only when downstream headers and bytes are uncommitted, no tool effect occurred, and every prior authoritative attempt is released with **verified no charge, no possible provider effects, and a unique durable pre-grant no-dispatch proof**. The previous attempt must never have received a dispatch grant, even if an adapter reports no charge or an apparent provider refusal after the grant. The two SQL pre-admission exclusion statuses, provider_availability and provider_budget, use the local_excluded outcome and pre_admission_excluded proof kind only. An upstream status is not evidence of either. A provider-health failure instead requires a durable_no_dispatch proof. Local exclusions still bind immutable model, protocol, free intent, route revision and authority, but may have failed dynamic eligibility or budget checks; the next candidate must independently pass both checks. A successful, unknown, charged, still-running, cancelled or request-error attempt cannot trigger a fallback. An ambiguous timeout or 429 alone does not prove a non-billable attempt. The selected route cannot already appear in the request history, and the bounded attempt limit is never bypassed. A probe also needs independent authorization at claim time.

If no route qualifies, the result is a generic 503 safe error (reason no_eligible_routes, provider_routes_exhausted, or attempt_budget_exhausted). It contains no upstream credential, provider payload or account-credit details. Once downstream commitment or client connection is uncertain, the decision is close_only: no new response body or provider call. A caller may preserve a sanitized request-specific upstream error when the verified history permits it. An exhausted route never becomes a reason to switch logical model or protocol or use a paid fallback for a free-only request.

The classification and health policy do not grant spending permission. A caller must still acquire exact accounting, memory/ingress and provider-attempt authority before every dispatch, and preserve unresolved provider costs if a prior attempt cannot be reconciled. No automatic retry or refund is implied.

## Verification and integration gates

Run from the repository root:

```sh
node --test v2-provider-health.test.js
```

The synthetic tests cover outcome distinctions, credential isolation, retry-after, pending cleanup, exclusive probe, stale/duplicate authority fencing, free/compatibility/budget scope, 17,496 failover proof combinations, 243 explicit consent and pre-grant dispatch receipt combinations, explicit local exclusion and probe release cases, and 30,000 deterministic health transitions. They use no provider credentials, network, live model calls or production ledger.

Before runtime adoption: implement trusted provider error-code mappings and no-charge/no-effect evidence per native protocol; integrate exact reservation and settlement identity with the authoritative attempt ledger; persist and serialize health transitions across workers; fence stale requests and preserve free intent on the same immutable route snapshot; exercise actual pinned native forwarding, cancellation, partial writes, tool effects, duplicate deliveries, restart and concurrent settlement in isolated tests. Only an independently reviewed canary could establish production behavior.
