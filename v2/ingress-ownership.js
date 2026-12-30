// Source-only conservative local-v2 lifecycle proof; not wired into server.js.
// An admitted request holds a full configured envelope, not claimed length.
// Caller must await real parser, auth, fallback, upstream cancellation and
// forwarding cleanup in work(), and actual sink terminal ownership in sinkDone.
// Neither a transport event nor a promise timeout can manufacture cleanup.
import { estimateReservationBytes } from "./weighted-admission.js";

export function createIngressOwnership(gate, limits) {
  const fullEnvelope = estimateReservationBytes(limits);
  return Object.freeze({
    acquire() {
      const lease = gate.tryAcquire(fullEnvelope);
      if (!lease) return null;
      let workOwned = true, sinkOwned = true;
      const releaseIfDone = () => {
        if (!workOwned && !sinkOwned) lease.release();
      };
      return Object.freeze({
        finishWork() {
          if (!workOwned) return false;
          workOwned = false;
          releaseIfDone();
          return true;
        },
        finishSink() {
          if (!sinkOwned) return false;
          sinkOwned = false;
          releaseIfDone();
          return true;
        },
        snapshot() {
          return Object.freeze({ workOwned, sinkOwned, reserved: lease.snapshot().weight });
        },
      });
    },
  });
}
