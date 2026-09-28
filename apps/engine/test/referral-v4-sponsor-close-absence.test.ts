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
import { proveV4SponsorCloseAbsent, resolveProvenAbsentV4SponsorClose,
  auditDurableV4SponsorCloseAbsenceTranscript }
  from "../src/referral-v4-sponsor-close-absence.ts";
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
const pin = sha(programData);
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
  programDataSha256: pin, sponsor: sponsor.publicKey.toBase58() };
type FixtureBlock = ParsedBlockResponse;
type State = { genesis: string; head: number; first: number;
  blocks: Map<number, FixtureBlock>; endpoint: string };
function block(slot: number, transactions: FixtureBlock["transactions"] = []): FixtureBlock {
  return { blockhash: new PublicKey(Buffer.alloc(32, slot)).toBase58(),
    previousBlockhash: new PublicKey(Buffer.alloc(32, slot - 1)).toBase58(),
    parentSlot: slot - 1, blockHeight: slot + 100, blockTime: null, transactions };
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
function fixture(path = ":memory:", signed = true,
  routeKind: "referral" | "unbound" = "referral") {
  const ledger = new V4SponsorLedger(path, identity, limits);
  const placement = new Transaction({ feePayer: sponsor.publicKey,
    recentBlockhash: address() });
  placement.add(SystemProgram.transfer({ fromPubkey: sponsor.publicKey,
    toPubkey: Keypair.generate().publicKey, lamports: 1 }));
  const playBetAddress = address();
  const owner = address();
  const placed = ledger.reserve({ routeKind,
    campaign: routeKind === "unbound" ? V4_UNBOUND_CAMPAIGN : "A",
    round: address(), owner,
    referrer: routeKind === "unbound" ? owner : address(),
    epochIndex: routeKind === "unbound" ? 0n : 1n,
    playBetAddress,
    ownerVolumeAddress: routeKind === "unbound" ? playBetAddress : address(),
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
  const closeTx = new Transaction({ feePayer: sponsor.publicKey,
    recentBlockhash: address() });
  closeTx.add({ programId: program,
    data: createHash("sha256").update(routeKind === "unbound"
      ? "global:close_play_bet" : "global:close_referral_play_bet_v4")
      .digest().subarray(0, 8),
    keys: [{ pubkey: new PublicKey(playBetAddress), isSigner: false, isWritable: true },
      { pubkey: sponsor.publicKey, isSigner: true, isWritable: true }] });
  const admitted = ledger.reserveCloseFee({ placementKey: placed.key,
    message: closeTx.serializeMessage(), lastValidBlockHeight: 202n,
    observedSlot: 102n, observedBlockHeight: 201n,
    observedSponsorBalanceLamports: 100_000n, maximumFeeLamports: 5n,
    retentionSlot: 101n, playBetDataSha256: "a".repeat(64),
    finalizedFloorSlot: 100n, finalizedFloorBlockHeight: 200n,
    finalizedFloorBlockhash: block(100).blockhash }, 1_000_002);
  if (signed) {
    closeTx.sign(sponsor);
    ledger.recordSignedClose(admitted.key, closeTx.serialize(),
      { nowMs: 1_000_003, observedBlockHeight: 201n });
  }
  const blocks = new Map<number, FixtureBlock>();
  for (let slot = 100; slot <= 104; slot++) blocks.set(slot, block(slot));
  const one: State = { genesis: DEVNET_GENESIS_HASH, head: 104, first: 99,
    blocks: new Map(blocks), endpoint: "https://primary.example/rpc" };
  const two: State = { ...one, blocks: new Map(blocks),
    endpoint: "https://audit.example/rpc" };
  return { ledger, placed, admitted, closeTx, playBetAddress, one, two,
    prove: () => proveV4SponsorCloseAbsent(ledger, admitted.key, rpc(one), rpc(two)) };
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

test("signed close absence releases only fee after dual expiry proof and replay", async () => {
  const f = fixture();
  try {
    const proof = await f.prove();
    assert.equal(proof.floorSlot, 100);
    assert.equal(proof.throughSlot, 103);
    assert.equal(f.ledger.pendingWalletCommitmentLamports(), 5n);
    assert.throws(() => resolveProvenAbsentV4SponsorClose(f.ledger, { ...proof }, 1_000_004),
      /not certified/);
    resolveProvenAbsentV4SponsorClose(f.ledger, proof, 1_000_004);
    assert.equal(f.ledger.pendingWalletCommitmentLamports(), 0n);
    assert.equal(f.ledger.snapshot(1_000_004).outstandingPlayBetRentLamports, 200n);
    assert.equal(auditDurableV4SponsorCloseAbsenceTranscript(f.ledger,
      f.admitted.key).blockCount, 4);
    f.ledger.clearHaltAfterReconciliation();
    assert.equal(f.ledger.haltReason(), null);
    f.closeTx.recentBlockhash = address();
    const second = f.ledger.reserveCloseFee({ placementKey: f.placed.key,
      message: f.closeTx.serializeMessage(), lastValidBlockHeight: 300n,
      observedSlot: 105n, observedBlockHeight: 204n,
      observedSponsorBalanceLamports: 100_000n, maximumFeeLamports: 5n,
      retentionSlot: 101n, playBetDataSha256: "a".repeat(64),
      finalizedFloorSlot: 104n, finalizedFloorBlockHeight: 204n,
      finalizedFloorBlockhash: block(104).blockhash }, 1_000_005);
    assert.equal(second.attempt, 1);
  } finally { f.ledger.close(); }
});

test("unbound close absence retains legacy PlayBet rent for a later retry", async () => {
  const f = fixture(":memory:", true, "unbound");
  try {
    assert.match(f.admitted.key, /close_play_bet/);
    const proof = await f.prove();
    resolveProvenAbsentV4SponsorClose(f.ledger, proof, 1_000_004);
    assert.equal(f.ledger.snapshot(1_000_004).outstandingPlayBetRentLamports, 200n);
    assert.equal(f.ledger.pendingWalletCommitmentLamports(), 0n);
    assert.equal(auditDurableV4SponsorCloseAbsenceTranscript(f.ledger,
      f.admitted.key).blockCount, 4);
  } finally { f.ledger.close(); }
});

test("unsigned close can resolve absent only from its original floor", async () => {
  const f = fixture(":memory:", false);
  try {
    resolveProvenAbsentV4SponsorClose(f.ledger, await f.prove(), 1_000_004);
    assert.equal(f.ledger.snapshot().pendingIntentCount, 0);
    assert.equal(f.ledger.snapshot().outstandingPlayBetRentLamports, 200n);
    assert.equal(auditDurableV4SponsorCloseAbsenceTranscript(f.ledger,
      f.admitted.key).blockCount, 4);
  } finally { f.ledger.close(); }
});

test("possible failed inclusion, pruned floor, provider gap, and wrong anchor hold close fee", async () => {
  for (const mutate of [
    (f: ReturnType<typeof fixture>) => { f.one.blocks.set(101,
      block(101, [possibleTransaction(f.playBetAddress)]));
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

test("other sponsored bets do not hide the target close, but its saved signature does", async () => {
  const f = fixture();
  try {
    const unrelated = possibleTransaction(address());
    f.one.blocks.set(101, block(101, [unrelated]));
    f.two.blocks.set(101, f.one.blocks.get(101)!);
    assert.equal((await f.prove()).throughSlot, 103);
  } finally { f.ledger.close(); }
  const signed = fixture();
  try {
    const exact = possibleTransaction(address(), base58(signed.closeTx.signature!));
    signed.one.blocks.set(101, block(101, [exact]));
    signed.two.blocks.set(101, signed.one.blocks.get(101)!);
    await assert.rejects(signed.prove(), /possible sponsored close transaction/);
    assert.equal(signed.ledger.pendingWalletCommitmentLamports(), 5n);
  } finally { signed.ledger.close(); }
});

test("a legacy close without a pre-signing floor cannot release its fee", async () => {
  const f = fixture();
  try {
    f.ledger.db.prepare(`UPDATE v4_sponsor_close_intents SET
      finalized_floor_slot=NULL, finalized_floor_block_height=NULL,
      finalized_floor_blockhash=NULL WHERE close_key=?`).run(f.admitted.key);
    assert.equal(f.ledger.snapshot().pendingIntentCount, 1);
    await assert.rejects(f.prove(), /pre-signing floor is missing/);
    assert.equal(f.ledger.pendingWalletCommitmentLamports(), 5n);
    assert.ok(f.ledger.haltReason());
  } finally { f.ledger.close(); }
});

test("close absence transcript survives backup and rejects tampering", async () => {
  const dir = mkdtempSync(join(tmpdir(), "v4-close-absence-"));
  const path = join(dir, "sponsor.sqlite");
  const f = fixture(path);
  try {
    const worker = V4SponsorWorkerLock.acquire(path);
    try {
      const stale = await worker.runExclusive(path, () =>
        proveV4SponsorCloseAbsent(f.ledger, f.admitted.key,
          rpc(f.one), rpc(f.two), worker));
      await worker.runExclusive(path, () => {
        assert.throws(() => resolveProvenAbsentV4SponsorClose(
          f.ledger, stale, 1_000_004, worker), /not certified/);
      });
      assert.equal(f.ledger.pendingWalletCommitmentLamports(), 5n);
      await worker.runExclusive(path, async () => {
        const proof = await proveV4SponsorCloseAbsent(f.ledger, f.admitted.key,
          rpc(f.one), rpc(f.two), worker);
        resolveProvenAbsentV4SponsorClose(f.ledger, proof, 1_000_004, worker);
      });
    } finally { worker.close(); }
    const copy = await backupV4SponsorJournal(path, join(dir, "copy.sqlite"));
    assert.equal(copy.provenCloseAbsences, 1);
    assert.equal(copy.closeTranscriptBlocks, 4);
    const key = join(dir, "backup-key.bin");
    createV4SponsorBackupKey(key);
    const encrypted = await encryptV4SponsorJournalBackup(path,
      join(dir, "archive.pbe"), key);
    assert.equal(encrypted.provenCloseAbsences, 1);
    const restoredSummary = await restoreV4SponsorJournalBackup(
      join(dir, "archive.pbe"), join(dir, "restored.sqlite"), key);
    assert.equal(restoredSummary.provenCloseAbsences, 1);
    const restored = new V4SponsorLedger(join(dir, "restored.sqlite"), identity, limits);
    try {
      assert.equal(auditDurableV4SponsorCloseAbsenceTranscript(restored,
        f.admitted.key).blockCount, 4);
    } finally { restored.close(); }
    f.ledger.close();
    const reopened = new V4SponsorLedger(path, identity, limits);
    try {
      assert.equal(auditDurableV4SponsorCloseAbsenceTranscript(reopened,
        f.admitted.key).blockCount, 4);
      reopened.clearHaltAfterReconciliation();
      reopened.db.prepare(`UPDATE v4_sponsor_close_absence_blocks SET block_json='{}'
        WHERE close_key=? AND sequence=1`).run(f.admitted.key);
      assert.throws(() => reopened.clearHaltAfterReconciliation(), /block bytes/);
      await assert.rejects(backupV4SponsorJournal(path, join(dir, "bad.sqlite")),
        /block bytes/);
    } finally { reopened.close(); }
    assert.throws(() => new V4SponsorLedger(path, identity, limits),
      /block bytes/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
