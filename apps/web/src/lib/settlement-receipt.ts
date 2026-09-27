import { positionSettlement } from "./position-settlement.ts";

/** Compare the persisted on-chain payout with the outcome implied by the round. */
export function verifySettledPayout(input: {
  settled: boolean;
  roundState: number;
  crashBps: number | null;
  stakeLamports: string;
  requestedBps: number;
  payoutLamports: string;
}): {
  result: "win" | "loss" | "refund" | "mismatch";
  payoutLamports: string;
  expectedPayoutLamports: string;
} | null {
  if (!input.settled || !/^\d+$/.test(input.payoutLamports)) return null;
  const expected = positionSettlement(input);
  if (expected.payoutLamports === null || expected.status === "unrevealed" || expected.status === "unknown") return null;
  return {
    result: BigInt(input.payoutLamports) === BigInt(expected.payoutLamports) ? expected.status : "mismatch",
    payoutLamports: input.payoutLamports,
    expectedPayoutLamports: expected.payoutLamports,
  };
}
