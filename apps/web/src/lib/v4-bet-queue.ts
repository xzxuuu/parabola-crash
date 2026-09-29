/** A queue is consent for exactly one named next round in this tab. It never
 * rolls forward to a later round or survives its five-minute deadline. */
export type OneShotBetQueue = Readonly<{
  roundId: bigint; expiresAtMs: number;
  stakeLamports: bigint; capBps: number;
  /** Exact wallet, delegate, route, and reviewed release that consented. */
  contextKey: string;
}>;

export function decideOneShotBetQueue(input: {
  queue: OneShotBetQueue; nowMs: number; active: boolean;
  currentRoundId: bigint | null; phase: string | null;
  canPlace: boolean; clickSlotsLeft: bigint | null; termsMatch: boolean;
  contextKey: string | null;
}): "wait" | "submit" | "cancel" {
  if (!input.active || !input.termsMatch ||
      input.contextKey !== input.queue.contextKey ||
      input.nowMs >= input.queue.expiresAtMs ||
      input.currentRoundId !== null &&
        input.currentRoundId > input.queue.roundId) return "cancel";
  if (input.currentRoundId !== input.queue.roundId) return "wait";
  if (input.phase === "betting") {
    if (input.canPlace) return "submit";
    return input.clickSlotsLeft !== null && input.clickSlotsLeft <= 0n
      ? "cancel" : "wait";
  }
  return input.phase === "live" || input.phase === "settling" ||
    input.phase === "revealed" || input.phase === "refunded"
    ? "cancel" : "wait";
}
