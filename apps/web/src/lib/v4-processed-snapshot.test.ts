import assert from "node:assert/strict";
import test from "node:test";
import { PublicKey, type Connection } from "@solana/web3.js";
import { readFreshV4ProcessedSnapshot }
  from "./v4-processed-snapshot.ts";

const address = new PublicKey("11111111111111111111111111111111");

test("large account response is sampled before the independent tip", async () => {
  let tip = 100;
  let snapshotFinished = false;
  const rpc = {
    getMultipleAccountsInfoAndContext: async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      tip = 104;
      snapshotFinished = true;
      return { context: { slot: 104 }, value: [null] };
    },
    getSlot: async () => {
      assert.ok(snapshotFinished, "a parallel tip could predate ProgramData decoding");
      return tip + 1;
    },
  } as unknown as Pick<Connection,
    "getMultipleAccountsInfoAndContext" | "getSlot">;
  const result = await readFreshV4ProcessedSnapshot(rpc, [address], 2);
  assert.equal(result.snapshot.context.slot, 104);
  assert.equal(result.tip, 105);
});

test("a slow processed bank is reread at the observed slot floor", async () => {
  const floors: Array<number | undefined> = [];
  let reads = 0;
  const rpc = {
    getMultipleAccountsInfoAndContext: async (_keys: unknown, config: {
      minContextSlot?: number }) => {
      floors.push(config.minContextSlot);
      return { context: { slot: reads++ === 0 ? 100 : 105 },
        value: [null] };
    },
    getSlot: async () => reads === 1 ? 105 : 106,
  } as unknown as Pick<Connection,
    "getMultipleAccountsInfoAndContext" | "getSlot">;
  const result = await readFreshV4ProcessedSnapshot(rpc, [address], 2);
  assert.deepEqual(floors, [undefined, 105]);
  assert.equal(result.tip - result.snapshot.context.slot, 1);
});

test("persistently stale accounts fail closed after bounded reads", async () => {
  let reads = 0;
  const rpc = {
    getMultipleAccountsInfoAndContext: async () => {
      reads++;
      return { context: { slot: 100 + reads }, value: [null] };
    },
    getSlot: async () => 110,
  } as unknown as Pick<Connection,
    "getMultipleAccountsInfoAndContext" | "getSlot">;
  await assert.rejects(readFreshV4ProcessedSnapshot(rpc, [address], 2),
    /stale/);
  assert.equal(reads, 3);
});
