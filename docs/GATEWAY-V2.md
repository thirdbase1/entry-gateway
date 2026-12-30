# Gateway v2 (staged development)

The current production entry points stay unchanged. V2 is being built in the same repository, using the existing authenticated native-protocol proxy and provider implementations while the core is separated into testable modules. The local v2 entry is deliberately restricted to test processes; it is not a deployable replacement.

## First slice

`v2/route-registry.js` builds an immutable configuration snapshot. Distinct credential bindings remain distinct routes, aliases are scoped to their native protocol, and priority ordering is stable. Explicit `:free` requests may select only configured zero-price routes with a native free identifier, never a paid fallback. This is a configured-price rule, not a promise about unexpected provider charges. Opaque route identity is tied to the exact snapshot rather than to a mutable model alias.

Run legacy and v2 against the same loopback fixtures:

```sh
npm ci
node --test --test-concurrency=1 v2-route-registry.test.js
node gateway-v2-conformance.mjs ./server.js 1000 32
node gateway-v2-conformance.mjs ./v2/local-server.js 1000 32
node gateway-v2-conformance.mjs ./v2/local-server.js 1000 64
```

The local entry rejects non-loopback routes, redirects and paid media/decision lanes. The harness discards inherited configuration and refuses non-loopback network requests. It exercises native payloads and streaming, pre-commit fallback, explicit free restrictions, incomplete streams, cancellation, cache/usage accounting, and bounded concurrent requests. Results characterize a synthetic single-process environment, not production capacity or provider invoices.

[Staged v2 accounting contract](v2-accounting.md) covers exact receipts and atomic per-scope reservations. No generic language route is enrolled.

The local v2 response-forwarding module preserves native wire bytes, tracks partial usage and terminal SSE state, and bounds buffered JSON output to 32 MiB per response (not a total process-memory bound). Provider authentication, dispatch, billing and fallback still use the existing gateway boundary.

## Next gates

- Validate the modular native response transport, then extract provider request construction without changing authentication or provider semantics.
- Enforce immutable admission quotes, durable bounded reservations and authenticated receipts for providers with verifiable contracts. Unmeasurable spend stays unresolved rather than being represented as zero.
- Test provider adapters and Worker/Node versions under equal workloads. Require measured regressions to be resolved before a controlled canary and retain a rollback path.

Do not label experimental routes as generally available, advertise model IDs as guaranteed prices, or enable a paid feature based on synthetic load numbers. Versioned release notes should distinguish deployed behavior from staged source. Historical development and security records remain dated and are not current product claims.
