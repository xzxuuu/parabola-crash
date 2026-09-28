import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { PublicKey, type AccountInfo, type Connection } from "@solana/web3.js";
import type { V4DeploymentReview } from "./v4-game-activation.ts";
import { readV4ReferralStats } from "./v4-referral-stats.ts";

const program = new PublicKey("9gVRGtjJ6kcP7d86Xy9ZdfCNqnKyz79PEANBmbqZogcB");
const referrer = new PublicKey(Buffer.alloc(32, 11));
const owners = [new PublicKey(Buffer.alloc(32, 12)),
  new PublicKey(Buffer.alloc(32, 13))];
const campaign = Uint8Array.from(Buffer.alloc(32, 21));
const policy = Uint8Array.from(Buffer.alloc(32, 22));
const seeds = (...parts: Uint8Array[]) => PublicKey.findProgramAddressSync(parts, program);
const le64 = (value: bigint) => {
  const data = Buffer.alloc(8); data.writeBigUInt64LE(value); return data;
};
const write64 = (data: Buffer, at: number, value: bigint) =>
  data.writeBigUInt64LE(value, at);
const write128 = (data: Buffer, at: number, value: bigint) => {
  data.writeBigUInt64LE(value & ((1n << 64n) - 1n), at);
  data.writeBigUInt64LE(value >> 64n, at + 8);
};
const account = (data: Buffer): AccountInfo<Buffer> => ({
  data, owner: program, executable: false, lamports: 1_000_000, rentEpoch: 0,
});
function bytes(name: string, size: number, bump: number): Buffer {
  const data = Buffer.alloc(size);
  createHash("sha256").update(`account:${name}`).digest().copy(data, 0, 0, 8);
  data[size - 1] = bump;
  return data;
}

function fixture() {
  const vault = seeds(Buffer.from("vault"))[0];
  const [escrow, escrowBump] = seeds(Buffer.from("referral_escrow_v4"), campaign);
  const [epoch, epochBump] = seeds(Buffer.from("referral_epoch_v4"),
    escrow.toBuffer(), le64(0n));
  const escrowData = bytes("ReferralEscrowV4", 318, escrowBump);
  vault.toBuffer().copy(escrowData, 8);
  Buffer.from(campaign).copy(escrowData, 104);
  Buffer.from(policy).copy(escrowData, 136);
  write64(escrowData, 168, 100n);
  write64(escrowData, 176, 200n);
  escrowData.writeUInt16LE(100, 184);
  escrowData.writeUInt16LE(10_000, 186);
  write64(escrowData, 188, 100n);
  write64(escrowData, 204, 1n);
  write64(escrowData, 212, 100n);
  write64(escrowData, 220, 10n);
  write64(escrowData, 228, 1_000n);
  write64(escrowData, 236, 900n);
  write64(escrowData, 260, 50n);
  write64(escrowData, 268, 50n);
  escrowData[316] = 1;
  const epochData = bytes("ReferralEpochV4", 204, epochBump);
  escrow.toBuffer().copy(epochData, 8);
  write64(epochData, 48, 299n);
  write128(epochData, 80, 100n);
  write64(epochData, 96, 2n);
  write64(epochData, 153, 100n);
  epochData[201] = 1;
  epochData[202] = 1;
  const records = owners.map((owner, index) => {
    const [address, bump] = seeds(Buffer.from("referral_owner_epoch_v4"),
      escrow.toBuffer(), le64(0n), owner.toBuffer());
    const data = bytes("OwnerEpochVolumeV4", 202, bump);
    escrow.toBuffer().copy(data, 8);
    epoch.toBuffer().copy(data, 40);
    owner.toBuffer().copy(data, 72);
    referrer.toBuffer().copy(data, 104);
    write128(data, 152, 50n);
    write128(data, 168, 50n);
    write64(data, 192, 50n);
    data[200] = index === 0 ? 2 : 3;
    return { pubkey: address, account: account(data) };
  });
  const deployment = { review: { programId: program,
    genesisHash: "test-genesis", campaignIdHash: campaign, policyHash: policy },
    finalizedSlot: 400 } as V4DeploymentReview;
  const connection = {
    getGenesisHash: async () => "test-genesis",
    getProgramAccounts: async (_program: PublicKey, config: {
      commitment: string; withContext: boolean;
      filters: Array<{ dataSize?: number; memcmp?: { offset: number; bytes: string } }> }) => {
      assert.equal(config.commitment, "finalized");
      assert.equal(config.withContext, true);
      assert.deepEqual(config.filters, [{ dataSize: 202 },
        { memcmp: { offset: 104, bytes: referrer.toBase58() } }]);
      return { context: { slot: 500 }, value: records };
    },
    getMultipleAccountsInfoAndContext: async (addresses: PublicKey[]) => {
      if (addresses.length === 1 && addresses[0].equals(escrow)) {
        return { context: { slot: 500 }, value: [account(escrowData)] };
      }
      assert.deepEqual(addresses.map((item) => item.toBase58()),
        [epoch.toBase58()]);
      return { context: { slot: 500 }, value: [account(epochData)] };
    },
  } as unknown as Pick<Connection, "getGenesisHash" |
    "getProgramAccounts" | "getMultipleAccountsInfoAndContext">;
  return { connection, deployment, records, escrowData, epochData };
}

test("finalized V4 owner/epoch accounts yield exact paid and claimable referral SOL", async () => {
  const f = fixture();
  const result = await readV4ReferralStats({ connection: f.connection,
    deployment: f.deployment, referrer });
  assert.equal(result.phase, "active");
  assert.equal(result.referredWallets, 2);
  assert.equal(result.cohortRecords, 2);
  assert.equal(result.epochs, 1);
  assert.equal(result.settledVolume, 100n);
  assert.equal(result.claimable, 50n);
  assert.equal(result.paid, 50n);
  assert.equal(result.claimableAwards, 1);
  assert.equal(result.paidAwards, 1);
  assert.equal(result.payableAwards.length, 1);
  assert.equal(result.payableAwards[0]?.address.toBase58(),
    f.records[0]?.pubkey.toBase58());
  assert.equal(result.payableAwards[0]?.owner.toBase58(), owners[0]?.toBase58());
  assert.equal(result.payableAwards[0]?.amount, 50n);
});

test("a V4 referral award that differs from its published formula fails closed", async () => {
  const f = fixture();
  write64(f.records[0]!.account.data, 192, 51n);
  await assert.rejects(readV4ReferralStats({ connection: f.connection,
    deployment: f.deployment, referrer }), /award differs/);
});

test("an account scan racing a later claim cannot overstate unpaid awards", async () => {
  const f = fixture();
  write64(f.escrowData, 260, 0n);
  write64(f.escrowData, 268, 100n);
  await assert.rejects(readV4ReferralStats({ connection: f.connection,
    deployment: f.deployment, referrer }), /exceed current campaign liabilities/);
});

test("a stale scan, foreign account, or wrong campaign never yields a partial total", async () => {
  const f = fixture();
  const stale = { ...f.deployment, finalizedSlot: 501 };
  await assert.rejects(readV4ReferralStats({ connection: f.connection,
    deployment: stale, referrer }), /stale/);
  f.records[0]!.account.owner = owners[0]!;
  await assert.rejects(readV4ReferralStats({ connection: f.connection,
    deployment: f.deployment, referrer }), /foreign/);
  f.records[0]!.account.owner = program;
  f.escrowData[104] ^= 1;
  await assert.rejects(readV4ReferralStats({ connection: f.connection,
    deployment: f.deployment, referrer }), /campaign identity/);
});
