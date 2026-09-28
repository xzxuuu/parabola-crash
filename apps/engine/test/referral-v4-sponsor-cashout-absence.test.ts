import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Keypair, PublicKey, SystemProgram, Transaction,
  type ParsedBlockResponse } from "@solana/web3.js";
import { DEVNET_GENESIS_HASH, DEVNET_PROGRAM_ID } from "../src/cluster.ts";
import { backupV4SponsorJournal } from "../src/referral-v4-sponsor-backup.ts";
import { createV4SponsorBackupKey, encryptV4SponsorJournalBackup,
  restoreV4SponsorJournalBackup }
  from "../src/referral-v4-sponsor-encrypted-backup.ts";
import { V4SponsorLedger, V4_UNBOUND_CAMPAIGN, type V4SponsorLedgerLimits }
  from "../src/referral-v4-sponsor-ledger.ts";
import { proveV4SponsorCashoutAbsent, resolveProvenAbsentV4SponsorCashout,
  auditDurableV4SponsorCashoutAbsenceTranscript }
  from "../src/referral-v4-sponsor-cashout-absence.ts";
import { base58, type V4SponsorAbsenceRpc }
  from "../src/referral-v4-sponsor-absence.ts";
import { V4SponsorWorkerLock }
  from "../src/referral-v4-sponsor-worker-lock.ts";

const sponsor = Keypair.generate();
const program = new PublicKey(DEVNET_PROGRAM_ID);
const loader = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
const [dataAddress] = PublicKey.findProgramAddressSync([program.toBuffer()], loader);
const programAccount = Buffer.alloc(36);
programAccount.writeUInt32LE(2, 0); dataAddress.toBuffer().copy(programAccount, 4);
const programData = Buffer.alloc(48);
programData.writeUInt32LE(3, 0); programData.writeBigUInt64LE(98n, 4);
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const address = () => Keypair.generate().publicKey.toBase58();
const limits: V4SponsorLedgerLimits = {
  rollingDayPermanentLamports: 100_000n,
  outstandingPlayBetRentLamports: 100_000n,
  minimumWalletReserveLamports: 100n,
  uniqueOwnersPerEpoch: 10, uniqueOwnersPerReferrerEpoch: 10,
  ownerActionsPerWindow: 10, referrerActionsPerWindow: 10,
  globalActionsPerWindow: 10, actionWindowMs: 60_000,
  campaigns: { A: { permanentLamports: 100_000n },
    [V4_UNBOUND_CAMPAIGN]: { permanentLamports: 100_000n } },
};
const identity = { genesisHash: DEVNET_GENESIS_HASH, programId: DEVNET_PROGRAM_ID,
  programDataSha256: sha(programData), sponsor: sponsor.publicKey.toBase58() };
type FixtureBlock = ParsedBlockResponse;
type State = { genesis: string; head: number; first: number;
  blocks: Map<number, FixtureBlock>; endpoint: string };
function block(slot: number, transactions: FixtureBlock["transactions"] = []): FixtureBlock {
  return { blockhash: new PublicKey(Buffer.alloc(32, slot)).toBase58(),
    previousBlockhash: new PublicKey(Buffer.alloc(32, slot - 1)).toBase58(),
    parentSlot: slot - 1, blockHeight: slot + 100,
    blockTime: null, transactions };
}
function rpc(state: State): V4SponsorAbsenceRpc {
  return { rpcEndpoint: state.endpoint,
    async getGenesisHash() { return state.genesis; },
    async getSlot() { return state.head; },
    async getFirstAvailableBlock() { return state.first; },
    async getBlocks(start: number, end: number) {
      return [...state.blocks.keys()].filter((slot) => slot >= start && slot <= end)
        .sort((a, b) => a - b);
    },
    async getParsedBlock(slot: number) { return state.blocks.get(slot) ?? null; },
    async getAccountInfoAndContext(key: PublicKey) {
      const bytes = key.equals(program) ? programAccount :
        key.equals(dataAddress) ? programData : null;
      return { context: { slot: state.head }, value: bytes === null ? null : {
        data: Buffer.from(bytes), executable: key.equals(program), owner: loader,
        lamports: 10_000, rentEpoch: 0,
      } };
    },
  } as unknown as V4SponsorAbsenceRpc;
}
function cashoutTx(round: PublicKey, owner: PublicKey, bet: PublicKey,
  routeKind: "referral" | "unbound" = "referral") {
  const delegate = Keypair.generate();
  const [session] = PublicKey.findProgramAddressSync([
    Buffer.from("play_session"), owner.toBuffer(),
  ], program);
  const tx = new Transaction({ feePayer: sponsor.publicKey, recentBlockhash: address() });
  tx.add({ programId: program,
    data: createHash("sha256").update(routeKind === "unbound"
      ? "global:request_play_cashout" : "global:request_referral_play_cashout_v4")
      .digest().subarray(0, 8),
    keys: [
      { pubkey: round, isSigner: false, isWritable: false },
      { pubkey: bet, isSigner: false, isWritable: true },
      { pubkey: session, isSigner: false, isWritable: false },
      { pubkey: delegate.publicKey, isSigner: true, isWritable: false },
      { pubkey: sponsor.publicKey, isSigner: true, isWritable: true },
    ] });
  tx.partialSign(delegate);
  return tx;
}
function fixture(path = ":memory:", signed = true,
  routeKind: "referral" | "unbound" = "referral") {
  const ledger = new V4SponsorLedger(path, identity, limits);
  const round = new PublicKey(address());
  const owner = new PublicKey(address());
  const [bet] = PublicKey.findProgramAddressSync([
    Buffer.from(routeKind === "unbound" ? "play_bet" : "play_bet_v4"),
    round.toBuffer(), owner.toBuffer(),
  ], program);
  const placement = new Transaction({ feePayer: sponsor.publicKey,
    recentBlockhash: address() });
  placement.add(SystemProgram.transfer({ fromPubkey: sponsor.publicKey,
    toPubkey: Keypair.generate().publicKey, lamports: 1 }));
  const placed = ledger.reserve({ routeKind,
    campaign: routeKind === "unbound" ? V4_UNBOUND_CAMPAIGN : "A",
    round: round.toBase58(), owner: owner.toBase58(),
    referrer: routeKind === "unbound" ? owner.toBase58() : address(),
    epochIndex: routeKind === "unbound" ? 0n : 1n,
    playBetAddress: bet.toBase58(),
    ownerVolumeAddress: routeKind === "unbound" ? bet.toBase58() : address(),
    message: placement.serializeMessage(), lastValidBlockHeight: 90n,
    firstOwnerInEpoch: routeKind === "referral",
    ownerRentLamports: routeKind === "unbound" ? 0n : 100n,
    playBetRentLamports: 200n, maximumFeeLamports: 10n,
    observedSponsorBalanceLamports: 100_000n, observedSlot: 50n,
    observedBlockHeight: 80n }, 1_000_000);
  placement.sign(sponsor);
  const placedSigned = ledger.recordSigned(placed.key, placement.serialize(),
    { nowMs: 1_000_001, observedBlockHeight: 81n });
  ledger.recordFinalizedSuccess(placed.key, { signatureHex: placedSigned.signatureHex!,
    finalizedSlot: 95n, sponsorPreLamports: 100_000n,
    sponsorPostLamports: routeKind === "unbound" ? 99_792n : 99_692n,
    feeLamports: 8n,
    ownerRentLamports: routeKind === "unbound" ? 0n : 100n,
    playBetRentLamports: 200n });
  const tx = cashoutTx(round, owner, bet, routeKind);
  const admitted = ledger.reserveCashoutFee({ placementKey: placed.key,
    delegateSignedTransaction: tx.serialize({ requireAllSignatures: false }),
    lastValidBlockHeight: 222n, observedSlot: 102n,
    observedBlockHeight: 201n, observedSponsorBalanceLamports: 100_000n,
    maximumFeeLamports: 5n, finalizedFloorSlot: 100n,
    finalizedFloorBlockHeight: 200n,
    finalizedFloorBlockhash: block(100).blockhash }, 1_000_002);
  if (signed) {
    tx.partialSign(sponsor);
    ledger.recordSignedCashout(admitted.key, tx.serialize(),
      { nowMs: 1_000_003, observedBlockHeight: 201n });
  }
  const blocks = new Map<number, FixtureBlock>();
  for (let slot = 100; slot <= 124; slot++) blocks.set(slot, block(slot));
  const one: State = { genesis: DEVNET_GENESIS_HASH, head: 124, first: 99,
    blocks: new Map(blocks), endpoint: "https://primary.example/rpc" };
  const two: State = { ...one, blocks: new Map(blocks),
    endpoint: "https://audit.example/rpc" };
  return { ledger, placed, admitted, tx, round, owner, bet, one, two,
    prove: () => proveV4SponsorCashoutAbsent(ledger, admitted.key, rpc(one), rpc(two)) };
}
function possibleTransaction(playBetAddress: string, signature = "2".repeat(87)):
  FixtureBlock["transactions"][number] {
  return { transaction: { signatures: [signature], message: {
    recentBlockhash: address(), accountKeys: [
      { pubkey: sponsor.publicKey, signer: true, writable: true },
      { pubkey: program, signer: false, writable: false },
      { pubkey: new PublicKey(playBetAddress), signer: false, writable: true },
    ], instructions: [{ programId: program,
      accounts: [sponsor.publicKey, new PublicKey(playBetAddress)], data: "1" }],
  } }, meta: { err: { InstructionError: [0, "Custom"] }, fee: 5000,
    preBalances: [100_000, 0, 200], postBalances: [95_000, 0, 200] },
  } as unknown as FixtureBlock["transactions"][number];
}

test("signed cashout absence releases fee only after checked expiry and replay", async () => {
  const f = fixture();
  try {
    const proof = await f.prove();
    assert.equal(proof.floorSlot, 100);
    assert.equal(proof.throughSlot, 123);
    assert.equal(f.ledger.pendingWalletCommitmentLamports(), 5n);
    assert.throws(() => resolveProvenAbsentV4SponsorCashout(f.ledger,
      { ...proof }, 1_000_004), /not certified/);
    resolveProvenAbsentV4SponsorCashout(f.ledger, proof, 1_000_004);
    assert.equal(f.ledger.pendingWalletCommitmentLamports(), 0n);
    assert.equal(f.ledger.snapshot(1_000_004).outstandingPlayBetRentLamports, 200n);
    assert.equal(auditDurableV4SponsorCashoutAbsenceTranscript(f.ledger,
      f.admitted.key).blockCount, 24);
    f.ledger.clearHaltAfterReconciliation();
    assert.equal(f.ledger.haltReason(), null);
    const next = cashoutTx(f.round, f.owner, f.bet);
    const second = f.ledger.reserveCashoutFee({ placementKey: f.placed.key,
      delegateSignedTransaction: next.serialize({ requireAllSignatures: false }),
      lastValidBlockHeight: 300n, observedSlot: 125n,
      observedBlockHeight: 225n, observedSponsorBalanceLamports: 100_000n,
      maximumFeeLamports: 5n, finalizedFloorSlot: 124n,
      finalizedFloorBlockHeight: 224n,
      finalizedFloorBlockhash: block(124).blockhash }, 1_000_005);
    assert.equal(second.attempt, 1);
  } finally { f.ledger.close(); }
});

test("unbound cashout absence burns the saved action and retains the wager", async () => {
  const f = fixture(":memory:", true, "unbound");
  try {
    assert.match(f.admitted.key, /request_play_cashout/);
    const proof = await f.prove();
    resolveProvenAbsentV4SponsorCashout(f.ledger, proof, 1_000_004);
    assert.equal(f.ledger.pendingWalletCommitmentLamports(), 0n);
    assert.equal(f.ledger.snapshot(1_000_004).outstandingPlayBetRentLamports, 200n);
    assert.equal(auditDurableV4SponsorCashoutAbsenceTranscript(f.ledger,
      f.admitted.key).blockCount, 24);
  } finally { f.ledger.close(); }
});

test("unsigned cashout can resolve only from its original pre-signing floor", async () => {
  const f = fixture(":memory:", false);
  try {
    resolveProvenAbsentV4SponsorCashout(f.ledger, await f.prove(), 1_000_004);
    assert.equal(f.ledger.snapshot().pendingIntentCount, 0);
    assert.equal(f.ledger.snapshot().outstandingPlayBetRentLamports, 200n);
  } finally { f.ledger.close(); }
});

test("possible inclusion, pruned floor, provider gap, and wrong anchor hold cashout fee", async () => {
  for (const mutate of [
    (f: ReturnType<typeof fixture>) => { f.one.blocks.set(101,
      block(101, [possibleTransaction(f.bet.toBase58())]));
      f.two.blocks.set(101, f.one.blocks.get(101)!); },
    (f: ReturnType<typeof fixture>) => { f.one.first = f.two.first = 101; },
    (f: ReturnType<typeof fixture>) => { f.two.blocks.delete(101); },
    (f: ReturnType<typeof fixture>) => { f.one.blocks.set(100,
      { ...block(100), blockHeight: 199 });
      f.two.blocks.set(100, f.one.blocks.get(100)!); },
  ]) {
    const f = fixture();
    try {
      mutate(f);
      await assert.rejects(f.prove());
      assert.equal(f.ledger.pendingWalletCommitmentLamports(), 5n);
      assert.ok(f.ledger.haltReason());
    } finally { f.ledger.close(); }
  }
});

test("other sponsored bets do not hide target cashout, but its signature does", async () => {
  const f = fixture();
  try {
    const unrelated = possibleTransaction(address());
    f.one.blocks.set(101, block(101, [unrelated]));
    f.two.blocks.set(101, f.one.blocks.get(101)!);
    assert.equal((await f.prove()).throughSlot, 123);
  } finally { f.ledger.close(); }
  const signed = fixture();
  try {
    const exact = possibleTransaction(address(), base58(signed.tx.signature!));
    signed.one.blocks.set(101, block(101, [exact]));
    signed.two.blocks.set(101, signed.one.blocks.get(101)!);
    await assert.rejects(signed.prove(), /possible sponsored cashout transaction/);
    assert.equal(signed.ledger.pendingWalletCommitmentLamports(), 5n);
  } finally { signed.ledger.close(); }
});

test("cashout absence transcript survives backup and rejects tampering", async () => {
  const dir = mkdtempSync(join(tmpdir(), "v4-cashout-absence-"));
  const path = join(dir, "sponsor.sqlite");
  const f = fixture(path);
  try {
    const worker = V4SponsorWorkerLock.acquire(path);
    try {
      const stale = await worker.runExclusive(path, () =>
        proveV4SponsorCashoutAbsent(f.ledger, f.admitted.key,
          rpc(f.one), rpc(f.two), worker));
      await worker.runExclusive(path, () => {
        assert.throws(() => resolveProvenAbsentV4SponsorCashout(
          f.ledger, stale, 1_000_004, worker), /not certified/);
      });
      assert.equal(f.ledger.pendingWalletCommitmentLamports(), 5n);
      await worker.runExclusive(path, async () => {
        const proof = await proveV4SponsorCashoutAbsent(f.ledger, f.admitted.key,
          rpc(f.one), rpc(f.two), worker);
        resolveProvenAbsentV4SponsorCashout(f.ledger, proof, 1_000_004, worker);
      });
    } finally { worker.close(); }
    const copy = await backupV4SponsorJournal(path, join(dir, "copy.sqlite"));
    assert.equal(copy.provenCashoutAbsences, 1);
    assert.equal(copy.cashoutTranscriptBlocks, 24);
    const key = join(dir, "backup-key.bin");
    createV4SponsorBackupKey(key);
    const encrypted = await encryptV4SponsorJournalBackup(path,
      join(dir, "archive.pbe"), key);
    assert.equal(encrypted.provenCashoutAbsences, 1);
    const restoredSummary = await restoreV4SponsorJournalBackup(
      join(dir, "archive.pbe"), join(dir, "restored.sqlite"), key);
    assert.equal(restoredSummary.provenCashoutAbsences, 1);
    const restored = new V4SponsorLedger(join(dir, "restored.sqlite"), identity, limits);
    try {
      assert.equal(auditDurableV4SponsorCashoutAbsenceTranscript(restored,
        f.admitted.key).blockCount, 24);
    } finally { restored.close(); }
    f.ledger.close();
    const reopened = new V4SponsorLedger(path, identity, limits);
    try {
      assert.equal(auditDurableV4SponsorCashoutAbsenceTranscript(reopened,
        f.admitted.key).blockCount, 24);
      reopened.clearHaltAfterReconciliation();
      reopened.db.prepare(`UPDATE v4_sponsor_cashout_absence_blocks SET block_json='{}'
        WHERE cashout_key=? AND sequence=1`).run(f.admitted.key);
      assert.throws(() => reopened.clearHaltAfterReconciliation(), /block bytes/);
      await assert.rejects(backupV4SponsorJournal(path, join(dir, "bad.sqlite")),
        /block bytes/);
    } finally { reopened.close(); }
    assert.throws(() => new V4SponsorLedger(path, identity, limits), /block bytes/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
