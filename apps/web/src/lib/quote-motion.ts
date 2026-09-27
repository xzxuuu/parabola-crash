/**
 * The wallet's cashout quote is discrete and determined by Clock.slot. These
 * helpers draw a continuous *visual estimate* between observed updates.
 * They must never be used to choose a transaction's payable multiplier.
 */

export function curveBpsAtElapsed(elapsedSlots: number, totalSlots: number): number {
  if (!Number.isFinite(elapsedSlots) || !Number.isFinite(totalSlots)) return 10_000;
  const elapsed = Math.max(0, Math.min(Math.max(0, totalSlots), elapsedSlots));
  return Math.min(1_000_000, 10_000 + 100 * elapsed + 3 * elapsed * elapsed);
}

/** Locate a revealed crash level against the discrete on-chain quote schedule. */
export function nearestScheduledElapsed(crashBps: number, totalSlots: number): number {
  if (!Number.isFinite(crashBps) || !Number.isSafeInteger(totalSlots) || totalSlots <= 0) return 0;
  const target = Math.max(10_000, crashBps);
  let low = 0;
  let high = totalSlots;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (curveBpsAtElapsed(mid, totalSlots) < target) low = mid + 1;
    else high = mid;
  }
  const before = Math.max(0, low - 1);
  return Math.abs(curveBpsAtElapsed(before, totalSlots) - target) <= Math.abs(curveBpsAtElapsed(low, totalSlots) - target)
    ? before : low;
}

/** Bridge a normal multi-second engine poll, then stop projecting on a stale feed. */
export function estimatedFlightElapsed(
  observedElapsed: number,
  msSinceObservation: number,
  msPerSlot: number,
  totalSlots: number,
): number {
  const observed = Math.max(0, Math.min(totalSlots, observedElapsed));
  if (!Number.isFinite(msSinceObservation) || !Number.isFinite(msPerSlot) || msPerSlot <= 0) return observed;
  return Math.min(totalSlots, observed + Math.min(10, Math.max(0, msSinceObservation) / msPerSlot));
}

/** Slew forward at a bounded rate, including when an observed tick arrives late. */
export function advanceVisualElapsed(current: number, target: number, frameMs: number, msPerSlot: number): number {
  const from = Math.max(0, Number.isFinite(current) ? current : 0);
  const to = Math.max(from, Number.isFinite(target) ? target : from);
  const duration = Math.max(1, Number.isFinite(msPerSlot) ? msPerSlot : 400);
  const delta = Math.max(0, Number.isFinite(frameMs) ? frameMs : 0);
  return Math.min(to, from + delta / duration * 1.7);
}

/** Smooth out slot-time jitter without letting one delayed RPC poll dominate. */
export function measuredSlotMs(previous: number, elapsedMs: number, slotsAdvanced: number): number {
  if (!Number.isFinite(elapsedMs) || !Number.isFinite(slotsAdvanced) || slotsAdvanced <= 0 || elapsedMs <= 0) return previous;
  const sample = Math.max(300, Math.min(650, elapsedMs / slotsAdvanced));
  return Math.max(300, Math.min(650, previous * 0.72 + sample * 0.28));
}
