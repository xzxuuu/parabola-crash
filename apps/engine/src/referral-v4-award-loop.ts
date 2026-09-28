import type { V4AwardSendResult } from "./referral-v4-award-sender.ts";

/** One bounded keeper batch. Check the current epoch at the beginning of a
 * sweep, then walk every older epoch without a full poll sleep between idle
 * batches. A non-idle result pins the next batch to that exact epoch. */
export async function runV4AwardLoopBatch(input: {
  maximum: bigint;
  cursor: bigint;
  checkCurrentFirst: boolean;
  runOnce: (epochIndex: bigint) => Promise<V4AwardSendResult>;
  shouldStop?: () => boolean;
}): Promise<Readonly<{ cursor: bigint; caughtUp: boolean;
  result: V4AwardSendResult | null }>> {
  const { maximum, runOnce } = input;
  if (maximum < 0n || input.cursor < 0n || maximum > (1n << 64n) - 1n ||
      input.cursor > (1n << 64n) - 1n) {
    throw new Error("V4 award loop epoch is invalid");
  }
  let cursor = input.cursor;
  let checks = 0;
  if (input.shouldStop?.()) {
    return Object.freeze({ cursor, caughtUp: false, result: null });
  }
  if (input.checkCurrentFirst && cursor < maximum) {
    const current = await runOnce(maximum);
    checks++;
    if (current.kind !== "idle") {
      return Object.freeze({ cursor: BigInt(current.epochIndex),
        caughtUp: false, result: current });
    }
  }
  while (cursor <= maximum && checks < 8) {
    if (input.shouldStop?.()) break;
    const epochIndex = cursor;
    const result = await runOnce(epochIndex);
    checks++;
    if (result.kind !== "idle") {
      return Object.freeze({ cursor: BigInt(result.epochIndex),
        caughtUp: false, result });
    }
    cursor++;
  }
  return Object.freeze({ cursor, caughtUp: cursor > maximum, result: null });
}

export const V4_AWARD_CATCHUP_DELAY_MS = 1_000;
