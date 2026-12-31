# Staged native provider capability contract

The v2/provider-capability-contract.js module is a dormant, local-only
selection and request-assembly contract for the existing Gateway route
registry. It neither enrolls a provider nor changes the production proxy,
public model catalog, health scoring, admission budgets, billing or
account credentials.

## Logical model versus exact provider route

A caller passes the immutable createRouteRegistry snapshot, the exact
client-facing logical model/alias, wire protocol, native action, already
parsed body, trusted server-side input-token upper bound and output limit, and
trusted quote instant (atMs). A client-supplied token guess does not establish
the upper bound. A known positive output limit must also be present on the
wire; admission will not invent one.

Every candidate needs an explicit operator-enrolled capability record on the
exact route (not inferred from a display name or provider name):

    {
      "v2Capabilities": {
        "version": 1,
        "adapterId": "native-openai-chat-v1",
        "maxOutputTokens": 8192,
        "stream": true,
        "tools": true,
        "toolChoice": true,
        "parallelTools": true,
        "imageInput": true,
        "cache": ["openai-prompt-key", "openai-retention-24h"]
      }
    }

The example is **synthetic**, not a recommended enrollment of any live route.
The existing configured upstreamModel, provider, protocol,
context_window, exact route evidence ID/revision and complete validated
tariff must also exist. Cache support means the given native request directive
can be honored; it is not proof of a cache hit, identical prefix, or discount.

Supported adapter IDs correspond only to the existing native request and
response wire families:

| Client protocol | Adapter ID |
| --- | --- |
| OpenAI Chat Completions | native-openai-chat-v1 |
| OpenAI Responses | native-openai-responses-v1 |
| Anthropic Messages | native-anthropic-messages-v1 |
| Gemini GenerateContent / StreamGenerateContent | native-gemini-generate-v1 |

No cross-wire translation is enrolled. Different providers may serve the same
public model through compatible native routes; an incompatible wire route
cannot be used as a fallback. Stateful upstream handles (such as
previous_response_id, cachedContent, Gemini file references and thinking
signatures), unproven strict tool schemas, built-in web/image generation
tools, unsupported content parts and unknown options are deliberately refused
in this subset. Image input is distinct from the separately implemented image
generation API. Native cache controls and reasoning effort must be supported
by the exact selected route, with mapped budgets satisfying the requested
output bound. Routes with unproven provider-specific transformations, native
state or cache affinity stay unenrolled.

selectCompatibleProviderRoutes returns only priority-ordered compatible
candidates from the same registry snapshot. Exact time-resolved route tariff
and evidence are attached to each candidate; neither a model-level average nor
an alias is a billable route tariff. prepareCapabilityBoundRequest requires
that exact internal candidate and exact original body; it uses the existing
native assembly helper with canonical reasoning, rewrites only the upstream
model/action and supported native normalization, and retains the original
client model separately. Candidates and prepared requests are internal
records and **must not be serialized to clients**. They contain operator
route configuration and upstream endpoints. No URL is fetched by this module.

The current source does not verify real provider semantics, translate
responses, authenticate a worker or durably reserve spend. A separately
reviewed orchestration layer must bind the server token bounds, route and
tariff to admission/accounting, authorize the actual adapter and credentials,
revalidate release/route eligibility and time-sensitive quotes before payload
dispatch, and forbid fallback after an unknown/committed provider effect.
Nothing here changes current production route selection.

## Local evidence

    node --test v2-provider-capability-contract.test.js

Fixtures cover all four exact native protocol families, different upstream
IDs with a stable public model, capability filtering, native reasoning
mapping, exact time tariff selection, request binding, explicit free
restriction, and 1,000 deterministic adversarial selections. Dispatch is a
synthetic counter only. No provider API, real credential or live model call
is involved.
