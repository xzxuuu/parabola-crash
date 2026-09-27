import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { ComputeBudgetProgram, Keypair, PublicKey, SystemProgram,
  Transaction, TransactionInstruction, TransactionMessage, VersionedTransaction,
  type AccountMeta } from "@solana/web3.js";
import { inspectV4SponsorPlacement, reserveInspectedV4SponsorPlacement,
  type V4SponsorPlacementQuote } from "../src/referral-v4-sponsor-gateway.ts";
import { V4SponsorLedger } from "../src/referral-v4-sponsor-ledger.ts";

const hash = (data: Uint8Array | string) => createHash("sha256").update(data).digest("hex");
const randomAddress = () => Keypair.generate().publicKey.toBase58();
const program = Keypair.generate().publicKey;
const sponsor = Keypair.generate();
const delegate = Keypair.generate();
const owner = Keypair.generate().publicKey;
const referrer = Keypair.generate().publicKey;
const roundId = 8n;
const epochIndex = 2n;
const campaignIdHash = createHash("sha256").update("test campaign").digest();
const stake = 10_000_000n;
const target = 20_000;
const disc = createHash("sha256").update("global:place_referral_play_bet_v4")
  .digest().subarray(0, 8);
const metadata = [
  ["vault", true, false], ["round", true, false], ["play", true, false],
  ["session", true, false], ["router", false, false], ["escrow", true, false],
  ["epoch", true, false], ["binding", false, false], ["referrer", false, false],
  ["owner_volume", true, false], ["play_bet_v4", true, false],
  ["delegate", false, true], ["sponsor", true, true], ["system_program", false, false],
] as const;
const idl = Buffer.from(JSON.stringify({ address: program.toBase58(),
  metadata: { name: "crash_bankroll" },
  instructions: [{ name: "place_referral_play_bet_v4", discriminator: [...disc],
    accounts: metadata.map(([name, writable, signer]) => ({ name, writable, signer,
      ...(name === "system_program" ? { address: SystemProgram.programId.toBase58() } : {}),
    })), args: [{ name: "stake", type: "u64" },
      { name: "max_cashout_bps", type: "u32" }],
  }],
}));
const pins = { genesisHash: randomAddress(), programId: program,
  programDataSha256: "a".repeat(64), idlSha256: hash(idl), idlBytes: idl };
const expected = { sponsor: sponsor.publicKey, owner, referrer,
  delegate: delegate.publicKey, roundId, epochIndex, campaignIdHash,
  stake, maxCashoutBps: target };

function u64(value: bigint): Buffer {
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64LE(value);
  return bytes;
}
function pda(seed: string, ...parts: Uint8Array[]): PublicKey {
  return PublicKey.findProgramAddressSync([Buffer.from(seed), ...parts], program)[0];
}
function accounts(): AccountMeta[] {
  const vault = pda("vault");
  const round = pda("round", u64(roundId));
  const escrow = pda("referral_escrow_v4", campaignIdHash);
  const keys = [vault, round, pda("play", owner.toBuffer()),
    pda("play_session", owner.toBuffer()), pda("referral_router_v4", vault.toBuffer()),
    escrow, pda("referral_epoch_v4", escrow.toBuffer(), u64(epochIndex)),
    pda("referral_binding", owner.toBuffer()), referrer,
    pda("referral_owner_epoch_v4", escrow.toBuffer(), u64(epochIndex), owner.toBuffer()),
    pda("play_bet_v4", round.toBuffer(), owner.toBuffer()),
    delegate.publicKey, sponsor.publicKey, SystemProgram.programId];
  return keys.map((pubkey, index) => ({ pubkey,
    isWritable: metadata[index]![1], isSigner: metadata[index]![2] }));
}
function instruction(keys = accounts(), data?: Buffer): TransactionInstruction {
  const defaultData = Buffer.alloc(20);
  disc.copy(defaultData);
  defaultData.writeBigUInt64LE(stake, 8);
  defaultData.writeUInt32LE(target, 16);
  return new TransactionInstruction({ programId: program, keys, data: data ?? defaultData });
}
function placement(ix = instruction(), compute: TransactionInstruction[] = []): {
  tx: Transaction; raw: Buffer } {
  const tx = new Transaction({ feePayer: sponsor.publicKey, recentBlockhash: randomAddress() });
  tx.add(...compute, ix);
  tx.partialSign(delegate);
  return { tx, raw: tx.serialize({ requireAllSignatures: false,
    verifySignatures: false }) };
}
function quote(inspected: ReturnType<typeof inspectV4SponsorPlacement>): V4SponsorPlacementQuote {
  return { genesisHash: pins.genesisHash, programDataSha256: pins.programDataSha256,
    idlSha256: pins.idlSha256, observedBlockhash: inspected.recentBlockhash,
    observedSlot: 123n, observedBlockHeight: 500n, lastValidBlockHeight: 600n,
    finalizedFloorSlot: 90n, finalizedFloorBlockHeight: 470n,
    finalizedFloorBlockhash: randomAddress(),
    observedSponsorBalanceLamports: 10_000_000n,
    quotedNetworkFeeLamports: inspected.maximumFeeLamports,
    firstOwnerInEpoch: true,
    ownerRentLamports: 2_000_000n, playBetRentLamports: 2_500_000n,
    round: inspected.round, escrow: inspected.escrow, epoch: inspected.epoch,
    ownerVolume: inspected.ownerVolume, playBet: inspected.playBet,
    owner: inspected.owner, referrer: inspected.referrer, delegate: inspected.delegate };
}
function ledger(campaign: string): V4SponsorLedger {
  return new V4SponsorLedger(":memory:", {
    genesisHash: pins.genesisHash, programId: program.toBase58(),
    programDataSha256: pins.programDataSha256, sponsor: sponsor.publicKey.toBase58(),
  }, {
    rollingDayPermanentLamports: 20_000_000n,
    outstandingPlayBetRentLamports: 20_000_000n,
    minimumWalletReserveLamports: 1_000_000n,
    uniqueOwnersPerEpoch: 5, uniqueOwnersPerReferrerEpoch: 5,
    ownerActionsPerWindow: 5, referrerActionsPerWindow: 5,
    globalActionsPerWindow: 5, actionWindowMs: 60_000,
    campaigns: { [campaign]: { permanentLamports: 20_000_000n } },
  });
}

test("exact V4 placement binds reviewed message and rent quote to one journal reservation", () => {
  const built = placement(instruction(), [
    ComputeBudgetProgram.setComputeUnitLimit({ units: 250_000 }),
    ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 8_000 }),
  ]);
  const inspected = inspectV4SponsorPlacement(built.raw, pins, expected);
  assert.equal(inspected.maximumFeeLamports, 12_000n);
  assert.equal(inspected.ownerVolume, accounts()[9]!.pubkey.toBase58());
  assert.equal(inspected.playBet, accounts()[10]!.pubkey.toBase58());
  const journal = ledger(inspected.escrow);
  try {
    const admission = reserveInspectedV4SponsorPlacement(journal, inspected, quote(inspected), 1_000_000);
    assert.equal(admission.status, "reserved_unsigned");
    assert.equal(admission.messageSha256, hash(inspected.message));
    assert.deepEqual(journal.snapshot(1_000_000), {
      dailyPermanentLamports: 2_012_000n,
      outstandingPlayBetRentLamports: 2_500_000n,
      campaignPermanentLamports: { [inspected.escrow]: 2_012_000n },
      pendingIntentCount: 1, haltReason: null,
    });
    built.tx.partialSign(sponsor);
    const signed = journal.recordSigned(admission.key, built.tx.serialize(),
      { nowMs: 1_000_001, observedBlockHeight: 501n });
    assert.equal(signed.status, "signed");
    assert.deepEqual(journal.exactRetry(admission.key, inspected.message,
      { nowMs: 1_000_002, observedBlockHeight: 501n }).signedTransaction,
      built.tx.serialize());
  } finally { journal.close(); }
});

test("rejects extra programs, late compute, duplicate compute and excessive priority fee", () => {
  const transfer = SystemProgram.transfer({ fromPubkey: sponsor.publicKey,
    toPubkey: Keypair.generate().publicKey, lamports: 1 });
  const extra = new Transaction({ feePayer: sponsor.publicKey, recentBlockhash: randomAddress() });
  extra.add(instruction(), transfer);
  extra.partialSign(delegate);
  assert.throws(() => inspectV4SponsorPlacement(extra.serialize({ requireAllSignatures: false,
    verifySignatures: false }), pins, expected), /reviewed Crash program/);
  assert.throws(() => inspectV4SponsorPlacement(placement(instruction(), [transfer]).raw, pins, expected),
    /non-compute instruction/);
  const highPrice = ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 10_001 });
  assert.throws(() => inspectV4SponsorPlacement(placement(instruction(), [highPrice]).raw, pins, expected),
    /priority fee/);
  const units = ComputeBudgetProgram.setComputeUnitLimit({ units: 250_000 });
  assert.throws(() => inspectV4SponsorPlacement(placement(instruction(), [units, units]).raw, pins, expected),
    /duplicate compute/);
  const late = new Transaction({ feePayer: sponsor.publicKey, recentBlockhash: randomAddress() });
  late.add(instruction(), units);
  late.partialSign(delegate);
  assert.throws(() => inspectV4SponsorPlacement(late.serialize({ requireAllSignatures: false,
    verifySignatures: false }), pins, expected), /reviewed Crash program/);
});

test("rejects altered PDA, account order, writable privileges and wager bytes", () => {
  const wrongPda = accounts();
  wrongPda[10] = { ...wrongPda[10]!, pubkey: Keypair.generate().publicKey };
  assert.throws(() => inspectV4SponsorPlacement(placement(instruction(wrongPda)).raw, pins, expected),
    /canonical PDAs/);
  const swapped = accounts();
  [swapped[2], swapped[3]] = [swapped[3]!, swapped[2]!];
  assert.throws(() => inspectV4SponsorPlacement(placement(instruction(swapped)).raw, pins, expected),
    /ordered Crash account/);
  const escalated = accounts();
  escalated[8] = { ...escalated[8]!, isWritable: true };
  assert.throws(() => inspectV4SponsorPlacement(placement(instruction(escalated)).raw, pins, expected),
    /ordered Crash account/);
  const badArgs = Buffer.from(instruction().data);
  badArgs.writeBigUInt64LE(stake + 1n, 8);
  assert.throws(() => inspectV4SponsorPlacement(placement(instruction(accounts(), badArgs)).raw, pins, expected),
    /wager arguments/);
  const trailing = Buffer.concat([instruction().data, Buffer.from([0])]);
  assert.throws(() => inspectV4SponsorPlacement(placement(instruction(accounts(), trailing)).raw, pins, expected),
    /wager arguments/);
});

test("rejects missing delegate authorization, sponsor pre-signing and unreviewed IDL", () => {
  const built = placement();
  const corrupt = Buffer.from(built.raw);
  corrupt[70] ^= 1;
  assert.throws(() => inspectV4SponsorPlacement(corrupt, pins, expected),
    /signatures/);
  built.tx.partialSign(sponsor);
  assert.throws(() => inspectV4SponsorPlacement(built.tx.serialize(), pins, expected),
    /signatures/);
  const valid = placement().raw;
  assert.throws(() => inspectV4SponsorPlacement(valid,
    { ...pins, idlSha256: "0".repeat(64) }, expected), /raw bytes differ/);
  const changedIdl = JSON.parse(idl.toString("utf8")) as {
    instructions: Array<{ accounts: Array<{ writable: boolean }> }> };
  changedIdl.instructions[0]!.accounts[8]!.writable = true;
  const changedBytes = Buffer.from(JSON.stringify(changedIdl));
  assert.throws(() => inspectV4SponsorPlacement(valid,
    { ...pins, idlBytes: changedBytes, idlSha256: hash(changedBytes) }, expected),
  /candidate IDL placement ABI differs/);
  assert.throws(() => inspectV4SponsorPlacement(valid,
    { ...pins, programDataSha256: "bad" }, expected), /ProgramData/);
  assert.throws(() => inspectV4SponsorPlacement(valid, pins,
    { ...expected, delegate: Keypair.generate().publicKey }), /signatures/);
});

test("versioned placement cannot enter the legacy exact-message admission", () => {
  const message = new TransactionMessage({ payerKey: sponsor.publicKey,
    recentBlockhash: randomAddress(), instructions: [instruction()] }).compileToV0Message();
  const tx = new VersionedTransaction(message);
  tx.sign([delegate]);
  assert.throws(() => inspectV4SponsorPlacement(tx.serialize(), pins, expected),
    /serialized legacy transaction is invalid/);
});

test("mismatched quote or ledger identity cannot reserve sponsor funds", () => {
  const inspected = inspectV4SponsorPlacement(placement().raw, pins, expected);
  const journal = ledger(inspected.escrow);
  try {
    assert.throws(() => reserveInspectedV4SponsorPlacement(journal, inspected,
      { ...quote(inspected), ownerVolume: randomAddress() }, 1_000_000), /ownerVolume/);
    assert.throws(() => reserveInspectedV4SponsorPlacement(journal, inspected,
      { ...quote(inspected), programDataSha256: "b".repeat(64) }, 1_000_000), /identity differ/);
    assert.throws(() => reserveInspectedV4SponsorPlacement(journal, inspected,
      { ...quote(inspected), firstOwnerInEpoch: false }, 1_000_000), /rent is inconsistent/);
    assert.throws(() => reserveInspectedV4SponsorPlacement(journal, inspected,
      { ...quote(inspected), quotedNetworkFeeLamports: inspected.maximumFeeLamports + 1n },
      1_000_000), /network fee quote/);
    assert.equal(journal.snapshot(1_000_000).pendingIntentCount, 0);
  } finally { journal.close(); }
});

test("a forged inspection result or mutated message cannot enter the journal", () => {
  const inspected = inspectV4SponsorPlacement(placement().raw, pins, expected);
  const journal = ledger(inspected.escrow);
  try {
    assert.throws(() => reserveInspectedV4SponsorPlacement(journal,
      { ...inspected }, quote(inspected), 1_000_000), /inspection result is missing/);
    inspected.message[0] ^= 1;
    assert.throws(() => reserveInspectedV4SponsorPlacement(journal, inspected,
      quote(inspected), 1_000_000), /exact message changed/);
    assert.equal(journal.snapshot(1_000_000).pendingIntentCount, 0);
  } finally { journal.close(); }
});

test("journal refuses a damaged delegate signature even after sponsor signing", () => {
  const built = placement();
  const inspected = inspectV4SponsorPlacement(built.raw, pins, expected);
  const journal = ledger(inspected.escrow);
  try {
    const admission = reserveInspectedV4SponsorPlacement(journal, inspected,
      quote(inspected), 1_000_000);
    built.tx.partialSign(sponsor);
    const damaged = Buffer.from(built.tx.serialize());
    // Legacy wire format: compact signature count, sponsor signature,
    // delegate signature. Preserve the message and the sponsor signature.
    assert.equal(damaged[0], 2);
    damaged[66] ^= 1;
    assert.throws(() => journal.recordSigned(admission.key, damaged,
      { nowMs: 1_000_001, observedBlockHeight: 501n }), /signatures do not verify/);
    assert.equal(journal.snapshot(1_000_001).pendingIntentCount, 1);
  } finally { journal.close(); }
});
