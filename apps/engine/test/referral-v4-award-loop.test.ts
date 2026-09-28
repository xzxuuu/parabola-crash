import assert from "node:assert/strict";
import test from "node:test";
import { runV4AwardLoopBatch, V4_AWARD_CATCHUP_DELAY_MS }
  from "../src/referral-v4-award-loop.ts";

test("award keeper checks current epoch before a long historical catch-up", async () => {
  const visited: bigint[] = [];
  const idle = async (epochIndex: bigint) => {
    visited.push(epochIndex);
    return { kind: "idle" as const, epochIndex: epochIndex.toString() };
  };
  const first = await runV4AwardLoopBatch({ maximum: 1_000n,
    cursor: 0n, checkCurrentFirst: true, runOnce: idle });
  assert.deepEqual(visited, [1_000n, 0n, 1n, 2n, 3n, 4n, 5n, 6n]);
  assert.deepEqual(first, { cursor: 7n, caughtUp: false, result: null });
  const second = await runV4AwardLoopBatch({ maximum: 1_000n,
    cursor: first.cursor, checkCurrentFirst: false, runOnce: idle });
  assert.deepEqual(visited.slice(8), [7n, 8n, 9n, 10n, 11n, 12n, 13n, 14n]);
  assert.equal(second.cursor, 15n);
  assert.ok(V4_AWARD_CATCHUP_DELAY_MS < 30_000);
});

test("award keeper eventually scans every historical epoch and pins an action", async () => {
  const visited = new Set<string>();
  let cursor = 0n;
  let current = true;
  let caughtUp = false;
  for (let batches = 0; batches < 200 && !caughtUp; batches++) {
    const batch = await runV4AwardLoopBatch({ maximum: 1_000n,
      cursor, checkCurrentFirst: current,
      runOnce: async (epochIndex) => {
        visited.add(epochIndex.toString());
        return { kind: "idle", epochIndex: epochIndex.toString() };
      } });
    cursor = batch.cursor;
    caughtUp = batch.caughtUp;
    current = false;
  }
  assert.equal(caughtUp, true);
  assert.equal(visited.size, 1_001);
  assert.equal(cursor, 1_001n);
  const action = await runV4AwardLoopBatch({ maximum: 1_000n,
    cursor: 0n, checkCurrentFirst: true,
    runOnce: async (epochIndex) => epochIndex === 1_000n
      ? { kind: "submitted", epochIndex: "1000", signature: "signed" }
      : { kind: "idle", epochIndex: epochIndex.toString() } });
  assert.equal(action.cursor, 1_000n);
  assert.equal(action.result?.kind, "submitted");
  const followup: bigint[] = [];
  await runV4AwardLoopBatch({ maximum: 1_000n,
    cursor: action.cursor, checkCurrentFirst: false,
    runOnce: async (epochIndex) => {
      followup.push(epochIndex);
      return { kind: "idle", epochIndex: epochIndex.toString() };
    } });
  assert.deepEqual(followup, [1_000n]);
});

test("a globally pending older signature stays on its own epoch", async () => {
  const first = await runV4AwardLoopBatch({ maximum: 1_000n,
    cursor: 0n, checkCurrentFirst: true,
    runOnce: async () => ({ kind: "pending", epochIndex: "32",
      signature: "saved-signature" }) });
  assert.equal(first.cursor, 32n);
  const visited: bigint[] = [];
  await runV4AwardLoopBatch({ maximum: 1_000n,
    cursor: first.cursor, checkCurrentFirst: false,
    runOnce: async (epochIndex) => {
      visited.push(epochIndex);
      return { kind: "pending", epochIndex: epochIndex.toString(),
        signature: "saved-signature" };
    } });
  assert.deepEqual(visited, [32n]);
});

test("award loop stops between RPC checks during shutdown", async () => {
  const visited: bigint[] = [];
  let stopping = false;
  const batch = await runV4AwardLoopBatch({ maximum: 100n,
    cursor: 0n, checkCurrentFirst: false,
    shouldStop: () => stopping,
    runOnce: async (epochIndex) => {
      visited.push(epochIndex);
      stopping = true;
      return { kind: "idle", epochIndex: epochIndex.toString() };
    } });
  assert.deepEqual(visited, [0n]);
  assert.equal(batch.cursor, 1n);
  assert.equal(batch.caughtUp, false);
});
