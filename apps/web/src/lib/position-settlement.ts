/** Describes an unresolved on-chain bet without implying that a request already won. */
export function positionSettlement(input: {
  roundState: number;
  requestedBps: number;
  crashBps: number | null;
  stakeLamports: string;
}): {
  status: "unrevealed" | "win" | "loss" | "refund" | "unknown";
  payoutLamports: string | null;
} {
  if (input.roundState === 0) return { status: "unrevealed", payoutLamports: null };
  if (input.roundState === 2) {
    const payout = BigInt(input.stakeLamports) * BigInt(input.requestedBps || 10_000) / 10_000n;
    return { status: "refund", payoutLamports: payout.toString() };
  }
  if (input.roundState === 1 && input.crashBps !== null && Number.isSafeInteger(input.crashBps)) {
    if (input.requestedBps > 0 && input.requestedBps <= input.crashBps) {
      const payout = BigInt(input.stakeLamports) * BigInt(input.requestedBps) / 10_000n;
      return { status: "win", payoutLamports: payout.toString() };
    }
    return { status: "loss", payoutLamports: "0" };
  }
  return { status: "unknown", payoutLamports: null };
}
