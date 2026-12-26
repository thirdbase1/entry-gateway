/**
 * Client-disconnect + timeout abort for upstream fetches.
 * Abandoned SSE streams must stop consuming provider tokens.
 *
 * reason() distinguishes WHY the abort fired ("client" disconnect vs
 * "timeout" vs null while still connected) so proxy()'s error handler can
 * classify the failure: a timeout is the provider's fault and counts
 * against its circuit breaker + upstream-error metrics, while a client
 * disconnect is the caller's own choice and must not punish the provider.
 *
 * DISCONNECT SIGNAL (fixed 2026-12-22): only `res.on("close")` with
 * `res.writableEnded === false` (and `req.on("aborted")`) count as a client
 * disconnect. Node emits `req.close` when the request stream is fully read
 * and destroyed -- which happens on every body-parsed request BEFORE the
 * upstream fetch starts -- so listening on `req.close` aborted healthy
 * upstream calls ("Client disconnected" 502s under concurrent load).
 */
export function createUpstreamAbort({ req, res, requestId, model, protocol, provider, timeoutMs = 120000 }) {
  const ac = new AbortController();
  let abortReason = null;
  const timeoutId = setTimeout(
    () => {
      // Abort provenance is immutable: a client disconnect just before the
      // deadline must not become a provider timeout while cleanup is pending.
      if (ac.signal.aborted) return;
      abortReason = "timeout";
      ac.abort(new Error(`Upstream timeout after ${timeoutMs}ms`));
    },
    timeoutMs
  );
  const onClientClose = () => {
    if (!ac.signal.aborted) {
      abortReason = "client";
      clearTimeout(timeoutId);
      console.error(
        JSON.stringify({
          type: "client_disconnect",
          requestId,
          model,
          protocol,
          provider,
        })
      );
      ac.abort(new Error("Client disconnected"));
    }
  };
  // Response closes normally at end of a completed response (writableEnded
  // true) -- that is not a disconnect. Only an early close is.
  const onResClose = () => {
    if (!res.writableEnded) onClientClose();
  };
  const onReqAborted = () => onClientClose();
  req.on("aborted", onReqAborted);
  res.on("close", onResClose);
  // The caller may have disconnected during auth/metrics/route preparation,
  // before these listeners were attached. Check the current state afterwards
  // so a previously emitted event cannot start a fresh upstream request.
  if (req.aborted || (res.destroyed && !res.writableEnded)) onClientClose();
  return {
    signal: ac.signal,
    isAborted: () => ac.signal.aborted,
    reason: () => abortReason,
    cleanup() {
      clearTimeout(timeoutId);
      req.off("aborted", onReqAborted);
      res.off("close", onResClose);
    },
  };
}


/** Wait for a slow client's backpressure without ignoring upstream abort. */
export function waitForResponseDrain(res, signal) {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      res.off("drain", onDrain);
      res.off("close", onClose);
      signal.removeEventListener("abort", onAbort);
    };
    const onDrain = () => {
      cleanup();
      resolve();
    };
    const onAbort = () => {
      cleanup();
      reject(signal.reason ?? new Error("Upstream request aborted"));
    };
    const onClose = () => {
      cleanup();
      reject(signal.reason ?? new Error("Client disconnected"));
    };
    res.once("drain", onDrain);
    res.once("close", onClose);
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
    else if (res.destroyed && !res.writableEnded) onClose();
  });
}
