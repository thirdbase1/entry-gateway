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
      abortReason = "timeout";
      ac.abort(new Error(`Upstream timeout after ${timeoutMs}ms`));
    },
    timeoutMs
  );
  const onClientClose = () => {
    if (!ac.signal.aborted) {
      abortReason = "client";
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
