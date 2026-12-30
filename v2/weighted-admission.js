// Staged local capacity accounting only. A reservation is a conservative
// estimate of owned request/response bytes, not a hard process memory limit.
// Each instance belongs to one process/isolate; no cross-runtime guarantee.
const positive = value => Number.isSafeInteger(value) && value > 0;
const nonnegative = value => Number.isSafeInteger(value) && value >= 0;

export function estimateReservationBytes({
  decodedInputBytes, responseBudgetBytes, inputMultiplier, outputMultiplier, fixedBytes,
}) {
  if (!nonnegative(decodedInputBytes) || !nonnegative(responseBudgetBytes) ||
      !positive(inputMultiplier) || !positive(outputMultiplier) || !nonnegative(fixedBytes)) {
    throw new TypeError("invalid memory reservation inputs");
  }
  const input = decodedInputBytes * inputMultiplier;
  const output = responseBudgetBytes * outputMultiplier;
  const total = input + output + fixedBytes;
  if (!nonnegative(input) || !nonnegative(output) || !positive(total)) {
    throw new RangeError("memory reservation overflow or zero");
  }
  return total;
}

export function createWeightedAdmission({ budgetBytes, maxLeases }) {
  if (!positive(budgetBytes) || !positive(maxLeases)) throw new TypeError("invalid admission budget");
  let used = 0;
  let active = 0;
  let rejected = 0;
  const refuse = () => {
    if (rejected < Number.MAX_SAFE_INTEGER) rejected++;
    return null;
  };
  return Object.freeze({
    tryAcquire(weight) {
      if (!positive(weight)) throw new TypeError("invalid reservation weight");
      if (active >= maxLeases || weight > budgetBytes - used) return refuse();
      used += weight;
      active++;
      let current = weight;
      let live = true;
      return Object.freeze({
        // No async gap between the decision and its counter update. A failed
        // resize keeps the existing reservation; the caller must not proceed.
        tryResize(next) {
          if (!positive(next)) throw new TypeError("invalid reservation weight");
          if (!live) return false;
          const extra = next - current;
          if (extra > budgetBytes - used) {
            refuse();
            return false;
          }
          used += extra;
          current = next;
          return true;
        },
        release() {
          if (!live) return false;
          live = false;
          used -= current;
          active--;
          return true;
        },
        snapshot() {
          return Object.freeze({ active: live, weight: live ? current : 0 });
        },
      });
    },
    snapshot() {
      return Object.freeze({ budgetBytes, maxLeases, usedBytes: used, active, rejected });
    },
  });
}
