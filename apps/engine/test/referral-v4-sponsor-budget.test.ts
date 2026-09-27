import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { Keypair, PublicKey, type Connection } from "@solana/web3.js";
import { assertV4PlaySponsorBudget, quoteV4PlaySponsorRent,
  type V4PlaySponsorBudget } from "../src/referral-v4-sponsor-budget.ts";
import { OWNER_EPOCH_VOLUME_V4_ACCOUNT_BYTES, PLAY_BET_V4_ACCOUNT_BYTES }
  from "../src/referral-v4-settlement.ts";

const u64 = (value: bigint) => { const bytes = Buffer.alloc(8); bytes.writeBigUInt64LE(value); return bytes; };

test("V4 Play quote counts temporary bet rent plus first-owner permanent receipt rent", async () => {
  const program = Keypair.generate().publicKey;
  const escrow = Keypair.generate().publicKey;
  const epoch = Keypair.generate().publicKey;
  const player = Keypair.generate().publicKey;
  const [owner, bump] = PublicKey.findProgramAddressSync([
    Buffer.from("referral_owner_epoch_v4"), escrow.toBuffer(), u64(3n), player.toBuffer(),
  ], program);
  const data = Buffer.alloc(OWNER_EPOCH_VOLUME_V4_ACCOUNT_BYTES);
  createHash("sha256").update("account:OwnerEpochVolumeV4").digest().subarray(0, 8).copy(data);
  escrow.toBuffer().copy(data, 8);
  epoch.toBuffer().copy(data, 40);
  player.toBuffer().copy(data, 72);
  data[201] = bump;
  let existing = false;
  const connection = {
    async getMinimumBalanceForRentExemption(size: number) {
      if (size === PLAY_BET_V4_ACCOUNT_BYTES) return 2_000_000;
      assert.equal(size, OWNER_EPOCH_VOLUME_V4_ACCOUNT_BYTES);
      return 1_500_000;
    },
    async getAccountInfo(address: PublicKey) {
      assert.ok(address.equals(owner));
      return existing ? { owner: program, data, executable: false, lamports: 1_500_000, rentEpoch: 0 } : null;
    },
  } as unknown as Connection;
  const first = await quoteV4PlaySponsorRent(connection, program, escrow, epoch, 3n, player);
  assert.equal(first.grossRentLamports, 3_500_000n);
  assert.equal(first.firstOwnerEpochRentLamports, 1_500_000n);
  const budget: V4PlaySponsorBudget = {
    maxDailyGrossRentLamports: 5_000_000n, usedDailyGrossRentLamports: 0n,
    maxCampaignGrossRentLamports: 10_000_000n, usedCampaignGrossRentLamports: 0n,
    maxOutstandingRentLamports: 5_000_000n, outstandingRentLamports: 0n,
    maxUniqueOwnersPerEpoch: 1, admittedUniqueOwnersThisEpoch: 0,
  };
  assert.throws(() => assertV4PlaySponsorBudget(first, undefined), /budget is required/);
  const admitted = assertV4PlaySponsorBudget(first, budget);
  assert.equal(admitted.usedDailyGrossRentLamports, 3_500_000n);
  assert.equal(admitted.outstandingRentLamports, 2_000_000n);
  assert.equal(admitted.admittedUniqueOwnersThisEpoch, 1);
  assert.throws(() => assertV4PlaySponsorBudget(first, admitted), /budget cap/);

  existing = true;
  const subsequent = await quoteV4PlaySponsorRent(connection, program, escrow, epoch, 3n, player);
  assert.equal(subsequent.grossRentLamports, 2_000_000n);
  assert.equal(subsequent.firstOwnerEpochRentLamports, 0n);
  assert.throws(() => assertV4PlaySponsorBudget(subsequent, admitted), /budget cap/);
});

test("V4 Play sponsor quote rejects a malformed existing owner receipt", async () => {
  const program = Keypair.generate().publicKey;
  const escrow = Keypair.generate().publicKey;
  const epoch = Keypair.generate().publicKey;
  const player = Keypair.generate().publicKey;
  const connection = {
    async getMinimumBalanceForRentExemption() { return 100_000; },
    async getAccountInfo() {
      return { owner: Keypair.generate().publicKey, data: Buffer.alloc(OWNER_EPOCH_VOLUME_V4_ACCOUNT_BYTES),
        executable: false, lamports: 100_000, rentEpoch: 0 };
    },
  } as unknown as Connection;
  await assert.rejects(quoteV4PlaySponsorRent(connection, program, escrow, epoch, 0n, player),
    /not a canonical/);
});
