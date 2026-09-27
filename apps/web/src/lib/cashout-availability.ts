/** Availability uses only the on-chain bet/round and an RPC slot, never an engine signal. */
export function isCashoutWindowOpen(bet: {
  roundState: number;
  requestedBps: number;
  maxCashoutBps?: number;
  startSlot: string;
  endSlot: string;
}, rpcSlot: string | null): boolean {
  if (bet.roundState !== 0 || bet.requestedBps !== 0) return false;
  // A temporarily unavailable slot read should not let an engine suppress the wallet action.
  // The program's Clock.slot remains the final authority when the transaction executes.
  if (rpcSlot === null) return true;
  try {
    const slot = BigInt(rpcSlot);
    const start = BigInt(bet.startSlot);
    if (slot <= start || slot > BigInt(bet.endSlot)) return false;
    if (bet.maxCashoutBps !== undefined) {
      const elapsed = slot - start;
      const quote = 10_000n + 100n * elapsed + 3n * elapsed * elapsed;
      if (quote > BigInt(bet.maxCashoutBps)) return false;
    }
    return true;
  } catch { return false; }
}
