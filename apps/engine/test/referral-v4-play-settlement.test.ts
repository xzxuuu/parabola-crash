import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { Keypair, PublicKey, type AccountInfo, type Connection } from "@solana/web3.js";
import {
  PLAY_BET_V4_ACCOUNT_BYTES, OWNER_EPOCH_VOLUME_V4_ACCOUNT_BYTES,
  REFERRAL_EPOCH_V4_ACCOUNT_BYTES, REFERRAL_ESCROW_V4_ACCOUNT_BYTES,
  SourceOnlyReferralV4SettlementAdapter, decodePlayBetV4,
} from "../src/referral-v4-settlement.ts";

const disc = (scope: string, name: string) => createHash("sha256")
  .update(`${scope}:${name}`).digest().subarray(0, 8);
const u64 = (value: bigint) => { const bytes = Buffer.alloc(8); bytes.writeBigUInt64LE(value); return bytes; };
const u128 = (value: bigint) => Buffer.concat([u64(value & ((1n << 64n) - 1n)), u64(value >> 64n)]);
const account = (program: PublicKey, data: Buffer): AccountInfo<Buffer> => ({
  data, executable: false, owner: program, lamports: 1_000_000, rentEpoch: 0,
});

function fixture() {
  const program = Keypair.generate().publicKey;
  const player = Keypair.generate().publicKey;
  const delegate = Keypair.generate().publicKey;
  const sponsor = Keypair.generate().publicKey;
  const referrer = Keypair.generate().publicKey;
  const [vault] = PublicKey.findProgramAddressSync([Buffer.from("vault")], program);
  const [guard] = PublicKey.findProgramAddressSync([Buffer.from("exit_guard"), vault.toBuffer()], program);
  const [round] = PublicKey.findProgramAddressSync([Buffer.from("round"), u64(7n)], program);
  const [play, playBump] = PublicKey.findProgramAddressSync([Buffer.from("play"), player.toBuffer()], program);
  const [bet, betBump] = PublicKey.findProgramAddressSync([
    Buffer.from("play_bet_v4"), round.toBuffer(), player.toBuffer(),
  ], program);
  const campaignHash = Buffer.alloc(32, 31);
  const [escrow] = PublicKey.findProgramAddressSync([
    Buffer.from("referral_escrow_v4"), campaignHash,
  ], program);
  const [epoch] = PublicKey.findProgramAddressSync([
    Buffer.from("referral_epoch_v4"), escrow.toBuffer(), u64(0n),
  ], program);
  const [owner] = PublicKey.findProgramAddressSync([
    Buffer.from("referral_owner_epoch_v4"), escrow.toBuffer(), u64(0n), player.toBuffer(),
  ], program);
  const stake = 10_000_000n;
  const betData = Buffer.alloc(PLAY_BET_V4_ACCOUNT_BYTES);
  disc("account", "PlayBetV4").copy(betData);
  round.toBuffer().copy(betData, 8);
  player.toBuffer().copy(betData, 40);
  delegate.toBuffer().copy(betData, 72);
  sponsor.toBuffer().copy(betData, 104);
  referrer.toBuffer().copy(betData, 136);
  escrow.toBuffer().copy(betData, 168);
  epoch.toBuffer().copy(betData, 200);
  u64(stake).copy(betData, 232);
  betData.writeUInt32LE(20_000, 240);
  u64(20_000_000n).copy(betData, 244);
  betData.writeUInt32LE(12_000, 252);
  u64(108n).copy(betData, 256);
  u64(105n).copy(betData, 264);
  u64(100_000n).copy(betData, 280);
  betData[297] = betBump;
  const roundData = Buffer.alloc(191);
  disc("account", "Round").copy(roundData);
  vault.toBuffer().copy(roundData, 8);
  u64(7n).copy(roundData, 40);
  roundData.writeUInt32LE(15_000, 160);
  roundData[189] = 1;
  const escrowData = Buffer.alloc(REFERRAL_ESCROW_V4_ACCOUNT_BYTES);
  disc("account", "ReferralEscrowV4").copy(escrowData);
  vault.toBuffer().copy(escrowData, 8);
  campaignHash.copy(escrowData, 104);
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
  const playData = Buffer.alloc(81);
  disc("account", "PlayAccount").copy(playData);
  player.toBuffer().copy(playData, 8);
  playData[80] = playBump;
  const rows = new Map([
    [round.toBase58(), account(program, roundData)],
    [bet.toBase58(), account(program, betData)],
    [play.toBase58(), account(program, playData)],
    [escrow.toBase58(), account(program, escrowData)],
    [epoch.toBase58(), account(program, epochData)],
    [owner.toBase58(), account(program, ownerData)],
  ]);
  const scans: unknown[] = [];
  const connection = {
    async getProgramAccounts(_program: PublicKey, config: unknown) {
      scans.push(config);
      return [{ pubkey: bet, account: rows.get(bet.toBase58())! }];
    },
    async getMultipleAccountsInfoAndContext(addresses: PublicKey[], config: { minContextSlot?: number }) {
      assert.ok(config.minContextSlot === undefined || config.minContextSlot <= 500);
      return { context: { slot: 500 }, value: addresses.map((address) => rows.get(address.toBase58()) ?? null) };
    },
    async sendTransaction() { throw new Error("source adapter must not send"); },
  } as unknown as Connection;
  const adapter = new SourceOnlyReferralV4SettlementAdapter(connection, program);
  return { program, player, delegate, sponsor, referrer, vault, guard, round, play,
    bet, escrow, epoch, owner, stake, betData, roundData, ownerData, playData,
    rows, scans, adapter };
}

test("PlayBetV4 scan and checked payout use exact source ABI without a signer or send", async () => {
  const f = fixture();
  const decoded = decodePlayBetV4(f.betData);
  assert.equal(decoded.player.toBase58(), f.player.toBase58());
  assert.equal(decoded.delegate.toBase58(), f.delegate.toBase58());
  assert.equal(decoded.rentPayer.toBase58(), f.sponsor.toBase58());
  const bets = await f.adapter.scanUnsettledPlay("7", 1, "450");
  assert.deepEqual(bets, [{ kind: "referral-play-v4", address: f.bet.toBase58(),
    roundId: "7", player: f.player.toBase58() }]);
  assert.deepEqual((f.scans[0] as { filters: unknown[] }).filters, [
    { dataSize: PLAY_BET_V4_ACCOUNT_BYTES },
    { memcmp: { offset: 8, bytes: f.round.toBase58() } },
    { memcmp: { offset: 296, bytes: "1" } },
  ]);
  const settled = await f.adapter.preparePlay("7", bets, "settle", "450");
  assert.equal(settled[0].expectedPayoutLamports, 12_000_000n);
  assert.deepEqual(settled[0].instruction.data,
    Buffer.concat([disc("global", "settle_referral_play_bet_v4"), u64(12_000_000n)]));
  assert.deepEqual(settled[0].instruction.keys.map((item) => item.pubkey.toBase58()),
    [f.vault, f.guard, f.round, f.bet, f.play, f.escrow, f.epoch, f.owner]
      .map((item) => item.toBase58()));
  assert.ok(settled[0].instruction.keys.every((item) => !item.isSigner && item.isWritable));
  f.roundData[189] = 2;
  const refunded = await f.adapter.preparePlay("7", bets, "refund");
  assert.equal(refunded[0].expectedPayoutLamports, 12_000_000n);
  assert.deepEqual(refunded[0].instruction.data, disc("global", "refund_referral_play_bet_v4"));
  assert.equal("send" in f.adapter, false);
  assert.equal("sendMany" in f.adapter, false);
});

test("PlayBetV4 preparation fails closed on changed owner, cohort, and malformed account", async () => {
  const f = fixture();
  const bets = await f.adapter.scanUnsettledPlay("7", 1);
  f.playData[8] ^= 1;
  await assert.rejects(f.adapter.preparePlay("7", bets, "settle"), /payout account differs/);
  f.playData[8] ^= 1;
  f.betData[200] ^= 1;
  await assert.rejects(f.adapter.preparePlay("7", bets, "settle"), /ReferralEpochV4|cohort metadata/);
  f.betData[200] ^= 1;
  f.rows.set(f.bet.toBase58(), account(f.program, f.betData.subarray(0, -1)));
  await assert.rejects(f.adapter.preparePlay("7", bets, "settle"), /PlayBetV4.*length/);
  assert.throws(() => decodePlayBetV4(f.betData.subarray(0, -1)), /length/);
});
