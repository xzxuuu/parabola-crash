import assert from "node:assert/strict";
import test from "node:test";
import { Keypair, type Connection } from "@solana/web3.js";
import { sampleV4ArchivalHeaderAgreement }
  from "../src/referral-v4-archival-header.ts";

const blockhash = Keypair.generate().publicKey.toBase58();
const previousBlockhash = Keypair.generate().publicKey.toBase58();
function provider(options: { list?: number[]; hash?: string;
  height?: number | null } = {}): Connection {
  return {
    async getBlocks(start: number, end: number, commitment: string) {
      assert.equal(start, 969);
      assert.equal(end, 1000);
      assert.equal(commitment, "finalized");
      return options.list ?? [990, 998];
    },
    async getBlock(slot: number, config: Record<string, unknown>) {
      assert.equal(slot, 998);
      assert.equal(config.commitment, "finalized");
      assert.equal(config.transactionDetails, "none");
      return { blockhash: options.hash ?? blockhash, previousBlockhash,
        parentSlot: 990, blockHeight: options.height === undefined ? 800 :
          options.height };
    },
  } as unknown as Connection;
}

test("V4 archival health samples one agreed finalized block header", async () => {
  const sample = await sampleV4ArchivalHeaderAgreement(
    [provider(), provider()], [1000, 1001]);
  assert.deepEqual(sample, { slot: 998, blockhash, blockHeight: 800 });
});

test("V4 archival health rejects missing and divergent finalized evidence", async () => {
  await assert.rejects(sampleV4ArchivalHeaderAgreement(
    [provider(), provider({ list: [990] })], [1000, 1000]),
  /block lists disagree/);
  await assert.rejects(sampleV4ArchivalHeaderAgreement(
    [provider(), provider({ hash: Keypair.generate().publicKey.toBase58() })],
    [1000, 1000]), /block headers disagree/);
  await assert.rejects(sampleV4ArchivalHeaderAgreement(
    [provider(), provider({ height: null })], [1000, 1000]),
  /block headers disagree/);
});
