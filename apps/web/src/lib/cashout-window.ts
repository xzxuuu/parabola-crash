import { multiplierAtSlot } from "@crash/fairness";

export type CashoutWindow = {
  firstSlot: string;
  lastSlot: string;
  lastQuoteBps: number;
  eligibleFlightSlots: string;
  totalFlightSlots: string;
};

/** The curve is monotone, so binary search finds the final executable slot for a cap. */
export function cashoutWindow(startSlot: string, endSlot: string, maxCashoutBps: number): CashoutWindow | null {
  if (!Number.isInteger(maxCashoutBps) || maxCashoutBps < 10_103 || maxCashoutBps > 1_000_000) return null;
  try {
    const start = BigInt(startSlot);
    const end = BigInt(endSlot);
    if (start < 0n || end <= start || multiplierAtSlot(start, start + 1n, end) > maxCashoutBps) return null;
    let low = start + 1n;
    let high = end;
    while (low < high) {
      const mid = low + (high - low + 1n) / 2n;
      if (multiplierAtSlot(start, mid, end) <= maxCashoutBps) low = mid;
      else high = mid - 1n;
    }
    return {
      firstSlot: (start + 1n).toString(),
      lastSlot: low.toString(),
      lastQuoteBps: multiplierAtSlot(start, low, end),
      eligibleFlightSlots: (low - start).toString(),
      totalFlightSlots: (end - start).toString(),
    };
  } catch { return null; }
}

/** Distance to the final eligible execution slot; zero means this is the last slot or later. */
export function slotsUntilCashoutCutoff(window: CashoutWindow, observedSlot: string | null): string | null {
  if (observedSlot === null) return null;
  try {
    const current = BigInt(observedSlot);
    const last = BigInt(window.lastSlot);
    return (current >= last ? 0n : last - current).toString();
  } catch { return null; }
}

export function cashoutWindowPhase(window: CashoutWindow, observedSlot: string | null): "unknown" | "before" | "open" | "closed" {
  if (observedSlot === null) return "unknown";
  try {
    const current = BigInt(observedSlot);
    if (current < BigInt(window.firstSlot)) return "before";
    if (current > BigInt(window.lastSlot)) return "closed";
    return "open";
  } catch { return "unknown"; }
}

/**
 * The relay validates at its observed slot plus two, including the bet cap,
 * round end, and session expiry. This is the final slot at which it may accept
 * a sponsored request, not a guarantee of on-chain inclusion by that slot.
 */
export function sponsoredCashoutWindow(
  window: CashoutWindow, sessionExpirySlot: string, margin = 2n,
): CashoutWindow | null {
  try {
    if (margin < 0n) return null;
    const last = [BigInt(window.lastSlot), BigInt(sessionExpirySlot)].reduce((a, b) => a < b ? a : b) - margin;
    if (last < BigInt(window.firstSlot)) return null;
    return { ...window, lastSlot: last.toString() };
  } catch { return null; }
}
