/**
 * Client-disconnect + timeout abort for upstream fetches.
 * Abandoned SSE streams must stop consuming provider tokens.
 *
 * reason() distinguishes WHY the abort fired ("client" disconnect vs
 * "timeout" (per-attempt) vs "deadline" (gateway-wide) vs null while still
 * connected) so proxy() can distinguish a provider timeout from a caller
 * disconnect or an exhausted gateway budget. Neither of the latter should
 * penalize the provider's breaker or upstream-error metrics.
 *
 * DISCONNECT SIGNAL (fixed 2026-12-22): only `res.on("close")` with
 * `res.writableEnded === false` (and `req.on("aborted")`) count as a client
 * disconnect. Node emits `req.close` when the request stream is fully read
 * and destroyed -- which happens on every body-parsed request BEFORE the
 * upstream fetch starts -- so listening on `req.close` aborted healthy
 * upstream calls ("Client disconnected" 502s under concurrent load).
 */
export function createUpstreamAbort({ req, res, requestId, model, protocol, provider, timeoutMs = 120000, gatewayDeadlineAt = Infinity }) {
  const ac = new AbortController();
  let abortReason = null;
  let timeoutId;
  let cleanedUp = false;
  // Decide which absolute limit binds before starting the attempt. Looking at
  // the clock only when the timer fires would mislabel a true provider timeout
  // if the event loop was busy until after both deadlines elapsed.
  const startedAt = Date.now();
  const providerDeadlineAt = startedAt + timeoutMs;
  const gatewayBinds = gatewayDeadlineAt <= providerDeadlineAt;
  const deadlineAt = Math.min(providerDeadlineAt, gatewayDeadlineAt);
  const abortForLimit = () => {
    if (ac.signal.aborted) return;
    clearTimeout(timeoutId);
    abortReason = gatewayBinds ? "deadline" : "timeout";
    ac.abort(new Error(gatewayBinds ? "Gateway request deadline exceeded." : `Upstream timeout after ${timeoutMs}ms`));
  };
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
  if (!ac.signal.aborted) {
    // Node clamps overflowing delays to 1ms. Rearm long timers if a route
    // intentionally has a very large budget instead of spuriously aborting.
    const arm = () => {
      const remaining = deadlineAt - Date.now();
      if (remaining <= 0) abortForLimit();
      else if (Number.isFinite(remaining)) timeoutId = setTimeout(arm, Math.min(remaining, 2_147_483_647));
    };
    arm();
  }
  // A timer callback is not a hard wall-clock guarantee: synchronous JSON
  // validation or ready microtasks may run after the absolute deadline but
  // before the timers phase. Every existing pre-send/pre-read check must
  // enforce the same bound immediately. Keep the earlier binding limit as
  // the first cause; exhausting the total budget later is a separate retry
  // gate, not a reason to rewrite a genuine upstream timeout as a deadline.
  const checkAborted = () => {
    if (!cleanedUp && !ac.signal.aborted) {
      if (req.aborted || (res.destroyed && !res.writableEnded)) onClientClose();
      else if (Date.now() >= deadlineAt) abortForLimit();
    }
    return ac.signal.aborted;
  };
  return {
    signal: ac.signal,
    isAborted: checkAborted,
    reason: () => { checkAborted(); return abortReason; },
    cleanup() {
      cleanedUp = true;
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
