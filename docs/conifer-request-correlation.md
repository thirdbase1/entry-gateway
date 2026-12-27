# Conifer request correlation

The gateway's own `gw_…` request ID is not a Conifer receipt. Conifer documents
`x-conifer-request-id` on every response (including errors), with a
`req_` prefix and 26-character identifier:
[API response headers](https://www.conifer.build/docs/gateway/api/) and
[errors](https://www.conifer.build/docs/gateway/errors/).

For each contacted route the existing structured `request` /
`upstream_attempt_failed` event now includes its zero-based candidate
`routeIndex`, upstream HTTP status if a response arrived, and the exact
canonical Conifer request ID if it matches the bounded alphanumeric shape.
The existing gateway request ID, provider, model and protocol identify the
request and route. Invalid, missing, duplicate, or unsupported provider
headers yield no upstream ID. In particular, an absent ID or missing
response is not zero cost. No other headers, body fields, credentials,
URLs or account details are added to these events.

This metadata is for operator correlation to the provider's authorized
request/receipt records. It neither asserts a charge nor computes one.
Successful request logs still respect `REQUEST_LOG=false`. Failure logging,
public response headers, the gateway's `502` error schema and routing,
metering, breaker and retry behavior are unchanged. Historical attempts
cannot be retroactively correlated from gateway IDs alone; only actual
provider receipt evidence can establish an upstream charge.
