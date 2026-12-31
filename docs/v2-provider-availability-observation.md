# Dormant provider error observation adapter

This pure adapter classifies a bounded, complete **direct provider HTTP error
receipt** into scoped health evidence for future requests. It is not an
account-balance API, a pricing source, an accounting verifier, or permission to
retry a dispatched request. It performs no I/O and updates no state.

The adapter must be deliberately enrolled by a trusted operator/transport using
the actual first-party product account, exact immutable route ID and revision,
provider account digest and credential generation digest. The transport must
prove the receipt was issued by that bound upstream attempt (no redirects,
client body, proxy, synthesized local or partial stream error). The observation
is not cryptographically authenticated by this pure helper. The control plane
must independently match attempt ownership and authoritative account scope and
use the existing availability revision CAS. The helper does not grant an
available state, auto-pause an account, or settle a hold. Auth and permission
errors may be route-, key- or resource-specific; don't propagate them to unrelated
routes. Even explicit billing errors give no actual numerical balance.

## Documented distinctions

Official sources inspected December 31, 2026:

| Direct product | Evidence accepted | Unknown or narrower |
| --- | --- | --- |
| [OpenAI API errors](https://developers.openai.com/api/docs/guides/error-codes) | Matching HTTP 429 and exact credit balance, spend/usage cap, or rate codes | Bare 429 or broad insufficient-quota type is not a balance reading. |
| [Anthropic Messages errors](https://platform.claude.com/docs/en/api/errors) | 402 with billing type, 401/403 with auth/permission type; 429 with explicit enforced spend limit or schema compile rate code | Billing problem does not mean depleted credit; undifferentiated 429 may be a spend cap. |
| [Google RPC errors](https://google.aip.dev/193) and [Gemini troubleshooting](https://ai.google.dev/gemini-api/docs/troubleshooting) | Matching canonical 401/403 and RPC status | GenerateContent uses a different envelope from [Interactions API errors](https://aistudio.google.com/docs/api-errors); 429 RESOURCE_EXHAUSTED remains unknown here. |
| [DeepSeek first-party API errors](https://api-docs.deepseek.com/quick_start/error_codes/) | Documented 402 depleted balance, 401 authentication, 429 rate constraint in direct JSON receipt without a conflicting or unverified machine discriminator | A third-party DeepSeek model provider is not this product. |
| [Fireworks Nexus](https://docs.fireworks.ai/nexus/harnesses/cursor) | Enrolled Nexus plan 402 usage limit in complete direct JSON receipt without a conflicting or unverified machine discriminator | A cap is not an exact prepaid balance; the docs do not establish an equivalent mapping for every generic Fireworks endpoint. |

The existing example Marin route labels the model provider "deepseek" while
the actual endpoint is fabric.marin.io. It cannot enroll in the direct
DeepSeek profile. Conifer and undocumented third-party compatible gateways
have no profile here. Proxy-reported errors, arbitrary message text,
ambiguous statuses, conflicting code/type, unsupported product, malformed
JSON and HTTP 200 stream errors are deliberately not promoted into account
availability evidence. Only bounded integer delta-seconds are returned as
retry timing observations, not an automatic retry instruction.

The receipt returns no raw error text, headers, credential values, response
URL, actual balance or cost. Every result explicitly has unknown charge and
dispatch and `allowRetry:false`. The health consumer must preserve explicit
`disposition:"unknown"`; do not substitute a generic HTTP 429 classifier.
The existing accounting/dispatch fence still prohibits fallback after
dispatch grant, even on an apparently clear billing error.

## Offline proof

`node --test v2-provider-availability-observation.test.js` exercises exact
bindings and status/code pairs, ambiguous errors, malformed and stale scope,
wrong origin/path/model, redirects and untrusted request inputs, bounded
response parsing, no message leakage or retry authority, and 10,000
deterministic status/code cases. No provider calls or account data required.
