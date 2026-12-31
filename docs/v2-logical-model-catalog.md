# Logical model catalog (dormant)

`v2/logical-model-catalog.js` validates an already-parsed operator JSON object
and builds a private, immutable route snapshot. It is **not** read by any
existing server, environment loader or public endpoint. It does not change
existing routing, pricing, fallback, credentials or billing.

A canonical client-facing model may have multiple exact native provider routes.
Aliases refer to the entire model's chain for the requested native protocol,
not to a vendor model name or an individual provider account. Provider route
UUIDs are internal identifiers; UUID-shaped names (case-insensitive) are reserved and cannot be public model IDs or aliases.
A provider's exact wire model name is `upstreamModel`. Keep route UUIDs stable
and increment `revision` when the provider binding or request policy changes.

```json
{
  "version": 1,
  "models": [{
    "id": "example-model",
    "aliases": ["example"],
    "routes": [{
      "routeId": "12345678-1234-1234-1234-123456789abc",
      "revision": 1,
      "provider": "provider-a",
      "protocol": "openai-chat",
      "upstreamBaseURL": "https://provider-a.example.invalid/v1",
      "upstreamModel": "vendor/model-name",
      "upstreamApiKeyEnv": "PROVIDER_A_API_KEY",
      "enabled": true,
      "priority": 10,
      "weight": 2,
      "cost": {"input": 1, "output": 2, "cache_read": 0.1},
      "health": {"circuitScope": "a", "maxFailureCount": 3, "cooldownMs": 30000},
      "budget": {"scope": "a", "maxAttemptCostNanoUsd": "10000000", "maxConcurrent": 4},
      "context_window": 100000,
      "v2Capabilities": {"version": 1, "adapterId": "native-openai-chat-v1", "maxOutputTokens": 4096, "stream": true, "tools": true, "toolChoice": true, "parallelTools": true, "imageInput": false, "cache": ["openai-prompt-key"]}
    }]
  }]
}
```

- Lower priority sorts first (default 100); ties preserve catalog order. Weight
  is a positive integer (default 1), **metadata only**, not weighted selection.
- Health and budget scopes are opaque operator labels, not live health state,
  account identities or proof of available money. The optional cost ceiling is
  canonical integer nano-USD, bounded by signed 64-bit maximum, and is not an
  admission reservation or an independently verified provider spend bound.
- `v2Capabilities` is the shared private native declaration, validated by
  `provider-capability-declaration.js`; omitted means unknown and ineligible
  for native capability admission. Adapter, output/context bounds, booleans
  and protocol-specific cache modes are validated together. This declaration
  does not prove actual provider capability, and an admin projection cannot
  enroll a private route.
- Disable a single exact route with `enabled: false`; it remains in private
  configuration for inspection but is omitted from selected candidates.
- Explicit `:free` request semantics remain those of `createRouteRegistry`:
  native free suffix and configured zero rates (including applicable cache
  obligations), no paid fallback. These are configured rates, not a promise
  about actual provider invoices. Missing rate evidence still needs accounting.
- Numeric rates (flat, context tier and time overrides) are zero or between
  $0.000000001 and $1,000,000 per million tokens. Billing multipliers are zero
  or 0.000001–1,000; time multipliers must be positive in that same range.
  These strict defensive bounds avoid numeric overflow/underflow in composing
  rates, but are neither an exact integer billing quote nor proof of cost.
- Unknown fields, malformed pricing or routing fields, duplicate route UUIDs
  and duplicate exact provider targets (including disabled ones), duplicate
  logical IDs and ambiguous public aliases in one protocol refuse the whole
  versioned catalog. Alias reuse across different protocols remains supported.
  Images and decision/Snap routes are deliberately outside this language catalog.
  Credential **names** are internal references, never credential values.
  The parser does not inspect or load the environment. Never expose its private
  route objects through a user-facing catalog or response.

`catalogFromLegacyRoutes(configured, discovered)` preserves the existing flat
catalog/registry behavior (including stable priority, legacy deduplication,
defaults, exact aliases, and free-route restrictions). It does not invent
versioned UUIDs, health, compatibility or budget evidence. Legacy entries with
features not present in the versioned schema remain on their existing path;
there is no automatic migration. A future raw JSON config loader must reject
repeated JSON object keys before constructing an object (this parser validates
already-parsed JSON, whose duplicate object keys cannot be recovered).

Run `node --test v2-logical-model-catalog.test.js`. All fixtures are synthetic
or repository-owned catalog examples. No provider requests are made.
