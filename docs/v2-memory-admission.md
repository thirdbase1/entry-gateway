# Staged weighted memory admission

The pure `v2/weighted-admission.js` gate tracks conservative reserved
request and response bytes in one process or isolate. It has two limits:
estimated bytes and in-flight leases. Reservations are synchronous within
that instance, can be resized before a larger allocation, and release once.
No queue or provider-side action is involved.

This module is not wired into the gateway. It does not enforce a physical
memory limit, a distributed cap, or a provider spend limit.

Before integration:

- Acquire before the native language body parser and before any cache or
  upstream effect. Reserve the configured decoded ingress ceiling for
  unknown lengths, compressed or chunked requests; never use a claimed
  Content-Length as decoded size. Reject unsupported encodings consistently.
- Resize against verified decoded size and the largest reachable output
  branch, including bounded SSE pending data. Refuse with 503 before
  dispatch if expansion is not admitted. Preserve one lease through fallback.
- Retain the reservation while any local parser, authorization or forwarding
  stage still owns data. Client disconnect, timeout, or response completion
  alone is not proof that all owned local data has been released.
- Measure Node and Worker separately; a process budget does not imply a
  Cloudflare isolate budget. The prior local RSS synthetic test found one
  16 MiB input plus 16 MiB output could add roughly 177 MiB RSS. That is
  evidence that raw byte caps understate memory, not a safe production ratio.
  Use lower decode/output limits and separately calibrated multipliers.
- Test real loopback parsing/dispatch refusal, invalid input, 413, unknown
  length, compression, abort timing, stalled stream and slow sinks before
  enabling any runtime.

Run `node --test v2-weighted-admission.test.js` for isolated conservation,
integer overflow, resize, double release, contention and 1,000 seeded
lifecycle scenarios.
