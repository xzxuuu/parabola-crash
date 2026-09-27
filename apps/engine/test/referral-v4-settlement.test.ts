import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { Keypair, PublicKey, type AccountInfo, type Connection } from "@solana/web3.js";
import {
  BET_V4_ACCOUNT_BYTES, OWNER_EPOCH_VOLUME_V4_ACCOUNT_BYTES,
  REFERRAL_EPOCH_V4_ACCOUNT_BYTES, REFERRAL_ESCROW_V4_ACCOUNT_BYTES,
  SourceOnlyReferralV4SettlementAdapter, decodeBetV4,
} from "../src/referral-v4-settlement.ts";

const disc = (scope: string, name: string) => createHash("sha256")
  .update(`${scope}:${name}`).digest().subarray(0, 8);
const u64 = (value: bigint) => { const data = Buffer.alloc(8); data.writeBigUInt64LE(value); return data; };
const u128 = (value: bigint) => Buffer.concat([u64(value & ((1n << 64n) - 1n)), u64(value >> 64n)]);
const account = (program: PublicKey, data: Buffer): AccountInfo<Buffer> => ({
  data, executable: false, owner: program, lamports: 1_000_000, rentEpoch: 0,
});

function fixture() {
  const program = Keypair.generate().publicKey;
  const player = Keypair.generate().publicKey;
  const referrer = Keypair.generate().publicKey;
  const [vault] = PublicKey.findProgramAddressSync([Buffer.from("vault")], program);
  const [guard] = PublicKey.findProgramAddressSync([Buffer.from("exit_guard"), vault.toBuffer()], program);
  const [round] = PublicKey.findProgramAddressSync([Buffer.from("round"), u64(7n)], program);
  const [bet, betBump] = PublicKey.findProgramAddressSync([
    Buffer.from("bet_v4"), round.toBuffer(), player.toBuffer(), u64(3n),
  ], program);
  const campaignIdHash = Buffer.alloc(32, 33);
  const [escrow] = PublicKey.findProgramAddressSync([
    Buffer.from("referral_escrow_v4"), campaignIdHash,
  ], program);
  const [epoch] = PublicKey.findProgramAddressSync([
    Buffer.from("referral_epoch_v4"), escrow.toBuffer(), u64(0n),
  ], program);
  const [owner, ownerBump] = PublicKey.findProgramAddressSync([
    Buffer.from("referral_owner_epoch_v4"), escrow.toBuffer(), u64(0n), player.toBuffer(),
  ], program);
  const stake = 10_000_000n;
  const betData = Buffer.alloc(BET_V4_ACCOUNT_BYTES);
  disc("account", "BetV4").copy(betData);
  round.toBuffer().copy(betData, 8);
  player.toBuffer().copy(betData, 40);
  referrer.toBuffer().copy(betData, 72);
  escrow.toBuffer().copy(betData, 104);
  epoch.toBuffer().copy(betData, 136);
  u64(3n).copy(betData, 168);
  u64(stake).copy(betData, 176);
  betData.writeUInt32LE(20_000, 184);
  u64(20_000_000n).copy(betData, 188);
  betData.writeUInt32LE(12_000, 196);
  u64(108n).copy(betData, 200);
  u64(105n).copy(betData, 208);
  u64(100_000n).copy(betData, 224);
  betData[233] = betBump;

  const roundData = Buffer.alloc(191);
  disc("account", "Round").copy(roundData);
  vault.toBuffer().copy(roundData, 8);
  u64(7n).copy(roundData, 40);
  roundData.writeUInt32LE(15_000, 160);
  roundData[189] = 1;

  const escrowData = Buffer.alloc(REFERRAL_ESCROW_V4_ACCOUNT_BYTES);
  disc("account", "ReferralEscrowV4").copy(escrowData);
  vault.toBuffer().copy(escrowData, 8);
  campaignIdHash.copy(escrowData, 104);
  u64(100n).copy(escrowData, 168);
  u64(20n).copy(escrowData, 176);
  escrowData.writeUInt16LE(100, 184);
  escrowData[316] = 1;

  const epochData = Buffer.alloc(REFERRAL_EPOCH_V4_ACCOUNT_BYTES);
  disc("account", "ReferralEpochV4").copy(epochData);
  escrow.toBuffer().copy(epochData, 8);
  u64(119n).copy(epochData, 48);
  u64(1n).copy(epochData, 56);
  u128(stake).copy(epochData, 64);

  const ownerData = Buffer.alloc(OWNER_EPOCH_VOLUME_V4_ACCOUNT_BYTES);
  disc("account", "OwnerEpochVolumeV4").copy(ownerData);
  escrow.toBuffer().copy(ownerData, 8);
  epoch.toBuffer().copy(ownerData, 40);
  player.toBuffer().copy(ownerData, 72);
  referrer.toBuffer().copy(ownerData, 104);
  u128(stake).copy(ownerData, 136);
  u64(1n).copy(ownerData, 184);
  ownerData[201] = ownerBump;

  const rows = new Map([
    [round.toBase58(), account(program, roundData)],
    [bet.toBase58(), account(program, betData)],
    [escrow.toBase58(), account(program, escrowData)],
    [epoch.toBase58(), account(program, epochData)],
    [owner.toBase58(), account(program, ownerData)],
  ]);
  const scans: unknown[] = [];
  const reads: string[][] = [];
  let sends = 0;
  const connection = {
    async getProgramAccounts(_program: PublicKey, config: unknown) {
      scans.push(config);
      return [{ pubkey: bet, account: rows.get(bet.toBase58())! }];
    },
    async getMultipleAccountsInfoAndContext(addresses: PublicKey[], config: { minContextSlot?: number }) {
      reads.push(addresses.map((address) => address.toBase58()));
      assert.ok(config.minContextSlot === undefined || config.minContextSlot <= 500);
      return { context: { slot: 500 }, value: addresses.map((address) => rows.get(address.toBase58()) ?? null) };
    },
    async sendTransaction() { sends++; throw new Error("must never send"); },
  } as unknown as Connection;
  const adapter = new SourceOnlyReferralV4SettlementAdapter(connection, program);
  return { program, player, referrer, vault, guard, round, bet, escrow, epoch, owner, stake,
    betData, roundData, escrowData, epochData, ownerData, rows, scans, reads,
    adapter, sentCount: () => sends };
}

test("source-only V4 scanner uses exact account filters and canonical BetV4 PDA", async () => {
  const f = fixture();
  assert.equal(decodeBetV4(f.betData).referrer.toBase58(), f.referrer.toBase58());
  const bets = await f.adapter.scanUnsettled("7", 1, "450");
  assert.deepEqual(bets, [{ kind: "referral-v4", address: f.bet.toBase58(), roundId: "7",
    player: f.player.toBase58(), nonce: "3" }]);
  const config = f.scans[0] as { minContextSlot: number;
    filters: Array<{ dataSize?: number; memcmp?: { offset: number; bytes: string } }> };
  assert.equal(config.minContextSlot, 450);
  assert.equal(config.filters[0].dataSize, BET_V4_ACCOUNT_BYTES);
  assert.deepEqual(config.filters[1].memcmp, { offset: 8, bytes: f.round.toBase58() });
  assert.deepEqual(config.filters[2].memcmp, { offset: 232, bytes: "1" });
  assert.equal(f.sentCount(), 0);
});

test("V4 checked payout quotes winners, losers, and cancelled refunds without sending", async () => {
  const f = fixture();
  const bets = await f.adapter.scanUnsettled("7", 1);
  const winner = await f.adapter.prepare("7", bets, "settle", "450");
  assert.equal(winner[0].expectedPayoutLamports, 12_000_000n);
  assert.equal(winner[0].instruction.data.toString("hex"),
    Buffer.concat([disc("global", "settle_referral_bet_v4"), u64(12_000_000n)]).toString("hex"));
  assert.deepEqual(winner[0].instruction.keys.map((entry) => entry.pubkey.toBase58()),
    [f.vault, f.guard, f.round, f.bet, f.escrow, f.epoch, f.owner, f.player]
      .map((entry) => entry.toBase58()));
  assert.ok(winner[0].instruction.keys.every((entry) => !entry.isSigner && entry.isWritable));
  assert.deepEqual(f.reads.map((keys) => keys.length), [2, 2, 1]);

  f.roundData.writeUInt32LE(11_000, 160);
  const loser = await f.adapter.prepare("7", bets, "settle");
  assert.equal(loser[0].expectedPayoutLamports, 0n);
  assert.equal(loser[0].instruction.data.subarray(8).readBigUInt64LE(), 0n);

  f.roundData[189] = 2;
  const refunded = await f.adapter.prepare("7", bets, "refund");
  assert.equal(refunded[0].expectedPayoutLamports, 12_000_000n);
  assert.deepEqual(refunded[0].instruction.data, disc("global", "refund_referral_bet_v4"));
  f.betData.writeUInt32LE(0, 196);
  u64(0n).copy(f.betData, 200);
  const unrequested = await f.adapter.prepare("7", bets, "refund");
  assert.equal(unrequested[0].expectedPayoutLamports, f.stake);
  assert.equal(f.sentCount(), 0);
  assert.equal("send" in f.adapter, false);
  assert.equal("sendMany" in f.adapter, false);
});

test("V4 preparation rejects malformed account bytes, PDA links, and missing owner counters", async () => {
  const f = fixture();
  const bets = await f.adapter.scanUnsettled("7", 1);
  f.rows.set(f.bet.toBase58(), account(f.program, f.betData.subarray(0, -1)));
  await assert.rejects(f.adapter.prepare("7", bets, "settle"), /BetV4.*length/);
  f.rows.set(f.bet.toBase58(), account(f.program, f.betData));
  f.epochData[8] ^= 1;
  await assert.rejects(f.adapter.prepare("7", bets, "settle"), /cohort metadata/);
  f.epochData[8] ^= 1;
  f.ownerData[104] ^= 1;
  await assert.rejects(f.adapter.prepare("7", bets, "settle"), /owner\/epoch terminal counters/);
  f.ownerData[104] ^= 1;
  u128(0n).copy(f.ownerData, 136);
  await assert.rejects(f.adapter.prepare("7", bets, "settle"), /owner\/epoch terminal counters/);
  assert.equal(f.sentCount(), 0);
});

test("V4 adapter rejects wrong round phase, changed bet, and unsupported batch shapes", async () => {
  const f = fixture();
  const bets = await f.adapter.scanUnsettled("7", 1);
  await assert.rejects(f.adapter.prepare("7", bets, "refund"), /round phase changed/);
  await assert.rejects(f.adapter.prepare("7", [bets[0], bets[0]], "settle"), /duplicate/);
  await assert.rejects(f.adapter.prepare("7", [], "settle"), /1\.\.4/);
  f.betData[233] ^= 1;
  await assert.rejects(f.adapter.prepare("7", bets, "settle"), /bet changed/);
  assert.equal(f.sentCount(), 0);
});
