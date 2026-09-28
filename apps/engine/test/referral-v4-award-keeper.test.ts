import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { PublicKey, type AccountInfo, type Connection }
  from "@solana/web3.js";
import { SourceOnlyV4AwardKeeper, assertV4AwardKeeperAbi }
  from "../src/referral-v4-award-keeper.ts";

const idlBytes = readFileSync(new URL("../../../review-candidates/v4-devnet-2026-09-27/crash_bankroll.devnet.json", import.meta.url));
const program = new PublicKey("9gVRGtjJ6kcP7d86Xy9ZdfCNqnKyz79PEANBmbqZogcB");
const campaignHash = Buffer.alloc(32, 7);
const policyHash = Buffer.alloc(32, 8);
const player = new PublicKey("HN4JqfvS4qbA1XyBTcYa9NPyuTxo5BeF75BBLaBGvFDR");
const referrer = new PublicKey("13a4gQmKp2vcgvH2QFniZ65Ui9Wsc9ZSvpikEpsH6i4u");
const disc = (scope: string, name: string) => createHash("sha256")
  .update(`${scope}:${name}`).digest().subarray(0, 8);
const pda = (seed: string, ...parts: Buffer[]) => PublicKey.findProgramAddressSync([
  Buffer.from(seed), ...parts,
], program);
const u64 = (value: bigint) => { const out = Buffer.alloc(8); out.writeBigUInt64LE(value); return out; };
const put64 = (data: Buffer, offset: number, value: bigint) => data.writeBigUInt64LE(value, offset);
const put128 = (data: Buffer, offset: number, value: bigint) => {
  put64(data, offset, value & ((1n << 64n) - 1n));
  put64(data, offset + 8, value >> 64n);
};
const account = (data: Buffer, lamports = 12_000_000): AccountInfo<Buffer> => ({
  owner: program, executable: false, data, lamports, rentEpoch: 0,
});

function fixture() {
  const [vault] = pda("vault");
  const [escrow, escrowBump] = pda("referral_escrow_v4", campaignHash);
  const [epoch, epochBump] = pda("referral_epoch_v4", escrow.toBuffer(), u64(0n));
  const [owner, ownerBump] = pda("referral_owner_epoch_v4", escrow.toBuffer(),
    u64(0n), player.toBuffer());
  const escrowData = Buffer.alloc(318);
  disc("account", "ReferralEscrowV4").copy(escrowData);
  vault.toBuffer().copy(escrowData, 8);
  campaignHash.copy(escrowData, 104);
  policyHash.copy(escrowData, 136);
  put64(escrowData, 168, 100n);
  put64(escrowData, 176, 100n);
  escrowData.writeUInt16LE(100, 184);
  escrowData.writeUInt16LE(10_000, 186);
  put64(escrowData, 188, 10_000_000n);
  put64(escrowData, 204, 1_000_000n);
  put64(escrowData, 212, 2_000_000n);
  put64(escrowData, 220, 100n);
  put64(escrowData, 228, 10_000_000n);
  put64(escrowData, 236, 9_000_000n);
  put64(escrowData, 244, 1_000_000n);
  escrowData[316] = 1;
  escrowData[317] = escrowBump;
  const epochData = Buffer.alloc(204);
  disc("account", "ReferralEpochV4").copy(epochData);
  escrow.toBuffer().copy(epochData, 8);
  put64(epochData, 40, 0n);
  put64(epochData, 48, 199n);
  put128(epochData, 80, 100_000_000n);
  put64(epochData, 96, 1n);
  put128(epochData, 113, 1_000_000n);
  put128(epochData, 129, 1_000_000n);
  put64(epochData, 145, 1_000_000n);
  epochData[201] = 1;
  epochData[203] = epochBump;
  const ownerData = Buffer.alloc(202);
  disc("account", "OwnerEpochVolumeV4").copy(ownerData);
  escrow.toBuffer().copy(ownerData, 8);
  epoch.toBuffer().copy(ownerData, 40);
  player.toBuffer().copy(ownerData, 72);
  referrer.toBuffer().copy(ownerData, 104);
  put128(ownerData, 152, 100_000_000n);
  put128(ownerData, 168, 1_000_000n);
  ownerData[201] = ownerBump;
  const rows = new Map<string, AccountInfo<Buffer>>([
    [escrow.toBase58(), account(escrowData)],
    [epoch.toBase58(), account(epochData)],
  ]);
  let ownerRows = [{ pubkey: owner, account: account(ownerData) }];
  const makeRpc = (mutate?: () => void) => ({
    async getMultipleAccountsInfoAndContext(keys: PublicKey[]) {
      mutate?.();
      return { context: { slot: 300 }, value: keys.map((key) =>
        rows.get(key.toBase58()) ?? null) };
    },
    async getProgramAccounts() {
      mutate?.();
      return { context: { slot: 300 }, value: ownerRows };
    },
  }) as unknown as Connection;
  const providers = [makeRpc(), makeRpc()] as const;
  const keeper = new SourceOnlyV4AwardKeeper({ providers, program,
    idlBytes, campaignIdHash: campaignHash, policyHash });
  const publish = () => {
    put64(escrowData, 244, 0n);
    put64(escrowData, 252, 1_000_000n);
    put64(epochData, 153, 1_000_000n);
    put64(epochData, 161, 1_000_000n);
    const summary = createHash("sha256").update(Buffer.concat([
      Buffer.from("PARABOLA_REFERRAL_V4_SUMMARY_V1"), escrow.toBuffer(),
      u64(0n), u64(199n), policyHash, u64(100_000_000n), u64(0n),
      u64(1_000_000n), u64(0n), u64(1_000_000n), u64(1_000_000n), u64(1n),
    ])).digest();
    summary.copy(epochData, 169);
    epochData[202] = 1;
  };
  const finalize = () => {
    put64(escrowData, 252, 0n);
    put64(escrowData, 260, 1_000_000n);
    put64(epochData, 104, 1n);
    put64(epochData, 161, 0n);
    put64(ownerData, 192, 1_000_000n);
    ownerData[200] = 2;
  };
  const claim = () => {
    put64(escrowData, 260, 0n);
    put64(escrowData, 268, 1_000_000n);
    ownerData[200] = 3;
    rows.get(escrow.toBase58())!.lamports -= 1_000_000;
  };
  return { keeper, escrow, epoch, owner, rows, ownerData, epochData,
    escrowData, publish, finalize, claim,
    hideOwner: () => { ownerRows = []; },
    providerWithMutation: makeRpc };
}

test("V4 award keeper ABI is pinned to the exact candidate IDL", () => {
  assert.doesNotThrow(() => assertV4AwardKeeperAbi(idlBytes, program));
  const changed = Buffer.from(idlBytes);
  changed[0] ^= 1;
  assert.throws(() => assertV4AwardKeeperAbi(changed, program), /pinned candidate/);
});

test("V4 award keeper prepares only canonical publish, finalize, claim, and release", async () => {
  const f = fixture();
  const published = await f.keeper.prepare(0n);
  assert.equal(published?.kind, "publish");
  assert.equal(published?.expectedPool, 1_000_000n);
  assert.deepEqual(published?.instruction.data, Buffer.concat([
    disc("global", "publish_referral_epoch_v4"), u64(0n), u64(1_000_000n),
  ]));
  assert.deepEqual(published?.instruction.keys.map((key) => key.pubkey.toBase58()),
    [f.escrow, f.epoch].map((key) => key.toBase58()));
  f.publish();
  const finalized = await f.keeper.prepare(0n);
  assert.equal(finalized?.kind, "finalize");
  assert.equal(finalized?.owner?.toBase58(), player.toBase58());
  assert.deepEqual(finalized?.instruction.keys.map((key) => key.pubkey.toBase58()),
    [f.escrow, f.epoch, f.owner].map((key) => key.toBase58()));
  f.finalize();
  const claimed = await f.keeper.prepare(0n);
  assert.equal(claimed?.kind, "claim");
  assert.equal(claimed?.referrer?.toBase58(), referrer.toBase58());
  assert.deepEqual(claimed?.instruction.keys.map((key) => key.pubkey.toBase58()),
    [f.escrow, f.epoch, f.owner, referrer].map((key) => key.toBase58()));
  f.claim();
  assert.equal((await f.keeper.prepare(0n))?.kind, "release");
  f.epochData[112] = 1;
  assert.equal(await f.keeper.prepare(0n), null);
});

test("V4 award keeper rejects incomplete owner scans and forged awards", async () => {
  const f = fixture();
  f.hideOwner();
  await assert.rejects(f.keeper.prepare(0n), /owner scans disagree or are incomplete/);
  const other = fixture();
  other.publish();
  other.finalize();
  put64(other.ownerData, 192, 1_000_001n);
  await assert.rejects(other.keeper.prepare(0n), /award differs/);
});

test("V4 award keeper stops when finalized providers disagree on escrow lamports", async () => {
  const f = fixture();
  const first = f.providerWithMutation();
  const source = f.providerWithMutation();
  const second = {
    async getMultipleAccountsInfoAndContext(keys: PublicKey[]) {
      const result = await source.getMultipleAccountsInfoAndContext(keys,
        { commitment: "finalized" });
      return { ...result, value: result.value.map((item, index) =>
        index === 0 && item ? { ...item, lamports: item.lamports + 1 } : item) };
    },
    getProgramAccounts: (...args: Parameters<Connection["getProgramAccounts"]>) =>
      source.getProgramAccounts(...args),
  } as unknown as Connection;
  const keeper = new SourceOnlyV4AwardKeeper({ providers: [first, second],
    program, idlBytes, campaignIdHash: campaignHash, policyHash });
  await assert.rejects(keeper.prepare(0n), /providers disagree/);
});
