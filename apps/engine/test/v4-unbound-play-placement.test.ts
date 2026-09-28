import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { ComputeBudgetProgram, Keypair, PublicKey, SystemProgram,
  Transaction, TransactionInstruction } from "@solana/web3.js";
import { DEVNET_GENESIS_HASH, DEVNET_PROGRAM_ID } from "../src/cluster.ts";
import { inspectV4UnboundPlacement }
  from "../src/v4-unbound-play-placement.ts";

const idlBytes = readFileSync(new URL(
  "../../web/public/idl/crash_bankroll.v4.candidate.json", import.meta.url));
const programId = new PublicKey(DEVNET_PROGRAM_ID);
const sponsor = Keypair.generate();
const delegate = Keypair.generate();
const owner = Keypair.generate().publicKey;
const roundId = 42n;
const stake = 10_000_000n;
const cap = 20_000;
const pda = (seed: string, ...parts: Uint8Array[]) =>
  PublicKey.findProgramAddressSync([Buffer.from(seed), ...parts], programId)[0];
const roundSeed = Buffer.alloc(8);
roundSeed.writeBigUInt64LE(roundId);
const round = pda("round", roundSeed);
const playBet = pda("play_bet", round.toBuffer(), owner.toBuffer());
const pins = { genesisHash: DEVNET_GENESIS_HASH, programId,
  programDataSha256: "a".repeat(64),
  idlSha256: createHash("sha256").update(idlBytes).digest("hex"), idlBytes };
const expected = { sponsor: sponsor.publicKey, owner, delegate: delegate.publicKey,
  roundId, stake, maxCashoutBps: cap };
const meta = (pubkey: PublicKey, isWritable = false, isSigner = false) =>
  ({ pubkey, isWritable, isSigner });

function transaction(input?: { game?: TransactionInstruction;
  before?: TransactionInstruction[] }): Buffer {
  const data = Buffer.alloc(20);
  createHash("sha256").update("global:place_play_bet")
    .digest().copy(data, 0, 0, 8);
  data.writeBigUInt64LE(stake, 8);
  data.writeUInt32LE(cap, 16);
  const game = input?.game ?? new TransactionInstruction({ programId,
    data, keys: [
      meta(pda("vault"), true), meta(round, true),
      meta(pda("play", owner.toBuffer()), true),
      meta(pda("play_session", owner.toBuffer()), true),
      meta(playBet, true), meta(delegate.publicKey, false, true),
      meta(sponsor.publicKey, true, true), meta(SystemProgram.programId),
    ] });
  const tx = new Transaction({ feePayer: sponsor.publicKey,
    recentBlockhash: Keypair.generate().publicKey.toBase58() });
  tx.add(...(input?.before ?? [ComputeBudgetProgram.setComputeUnitLimit({
    units: 400_000 })]), game);
  tx.partialSign(delegate);
  return tx.serialize({ requireAllSignatures: false, verifySignatures: true });
}

test("V4 unbound placement inspector pins exact legacy PlayBet ABI and signature", () => {
  const raw = transaction();
  const inspected = inspectV4UnboundPlacement(raw, pins, expected);
  assert.equal(inspected.playBet, playBet.toBase58());
  assert.equal(inspected.round, round.toBase58());
  assert.equal(inspected.stake, stake);
  assert.equal(inspected.maximumFeeLamports, 10_000n);
  assert.deepEqual(inspected.message,
    Transaction.from(raw).serializeMessage());
});

test("V4 unbound placement rejects an extra action, changed PDA, and referral instruction", () => {
  const extra = new TransactionInstruction({ programId: SystemProgram.programId,
    data: Buffer.alloc(4), keys: [] });
  assert.throws(() => inspectV4UnboundPlacement(transaction({ before: [extra] }),
    pins, expected), /extra or malformed/);
  const changed = Transaction.from(transaction()).instructions.at(-1)!;
  changed.keys[4] = meta(owner, true);
  assert.throws(() => inspectV4UnboundPlacement(transaction({ game: changed }),
    pins, expected), /canonical PDAs/);
  const referral = Transaction.from(transaction()).instructions.at(-1)!;
  createHash("sha256").update("global:place_referral_play_bet_v4")
    .digest().copy(referral.data, 0, 0, 8);
  assert.throws(() => inspectV4UnboundPlacement(transaction({ game: referral }),
    pins, expected), /only the exact unbound/);
});

test("V4 unbound placement rejects stale IDL and forged delegate bytes", () => {
  assert.throws(() => inspectV4UnboundPlacement(transaction(),
    { ...pins, idlSha256: "b".repeat(64) }, expected), /deployment pins/);
  const raw = transaction();
  raw[110] ^= 1;
  assert.throws(() => inspectV4UnboundPlacement(raw, pins, expected),
    /canonical|malformed/);
});

test("V4 unbound placement bounds priority fees and rejects changed wager intent", () => {
  const expensive = transaction({ before: [
    ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 10_001 }),
  ] });
  assert.throws(() => inspectV4UnboundPlacement(expensive, pins, expected),
    /priority fee exceeds policy/);
  assert.throws(() => inspectV4UnboundPlacement(transaction(), pins,
    { ...expected, stake: stake + 1n }), /only the exact unbound/);
  assert.throws(() => inspectV4UnboundPlacement(transaction(), pins,
    { ...expected, delegate: sponsor.publicKey }), /sponsor, owner, or delegate/);
});
