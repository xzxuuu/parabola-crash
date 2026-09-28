import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { Keypair, PublicKey, Transaction, TransactionInstruction }
  from "@solana/web3.js";
import { bootstrapV4AwardJournal } from "../src/referral-v4-award-sender.ts";
import { advanceV4AwardWitness }
  from "../src/referral-v4-award-witness.ts";
import { base58 } from "../src/referral-v4-sponsor-absence.ts";
import { evaluateV4SponsorRetention, readV4AwardRetentionJournal,
  readV4SponsorRetentionJournal }
  from "../src/referral-v4-sponsor-retention.ts";

const base = { finalizedHeads: [2_000_000, 2_000_004] as const,
  firstAvailableBlocks: [500_000, 600_000] as const,
  pendingFloors: [1_900_000, 1_950_000] as const,
  pendingCloseFloors: [] as (number | null)[],
  warningMarginSlots: 50_000 };

test("retention monitor reports the shallower provider and oldest pending floor", () => {
  const result = evaluateV4SponsorRetention(base);
  assert.equal(result.status, "healthy");
  assert.equal(result.commonFinalizedHead, 2_000_000);
  assert.equal(result.headSkewSlots, 4);
  assert.equal(result.shallowestFirstAvailableBlock, 600_000);
  assert.equal(result.oldestPendingFloor, 1_900_000);
  assert.equal(result.minimumPendingMarginSlots, 1_300_000);
  assert.equal(result.pendingIntentCount, 2);
  assert.equal(result.pendingCloseCount, 0);
  assert.equal(result.pendingCashoutCount, 0);
  assert.equal(result.pendingAwardCount, 0);
});

test("pruned, near-pruned, legacy, and divergent recovery evidence fail distinctly", () => {
  const near = evaluateV4SponsorRetention({ ...base,
    firstAvailableBlocks: [1_840_001, 1_850_001] });
  assert.equal(near.status, "warning");
  assert.ok(near.reasons.includes("pending_floor_near_pruning"));
  const pruned = evaluateV4SponsorRetention({ ...base,
    firstAvailableBlocks: [1_900_001, 1_900_001] });
  assert.equal(pruned.status, "blocked");
  assert.ok(pruned.reasons.includes("pending_floor_pruned"));
  const legacy = evaluateV4SponsorRetention({ ...base,
    pendingFloors: [1_900_000, null] });
  assert.equal(legacy.status, "blocked");
  assert.equal(legacy.legacyPendingIntentCount, 1);
  const close = evaluateV4SponsorRetention({ ...base,
    pendingCloseFloors: [1_800_000] });
  assert.equal(close.status, "healthy");
  assert.equal(close.pendingCloseCount, 1);
  assert.equal(close.oldestPendingFloor, 1_800_000);
  const legacyClose = evaluateV4SponsorRetention({ ...base,
    pendingCloseFloors: [null] });
  assert.equal(legacyClose.status, "blocked");
  assert.ok(legacyClose.reasons.includes("pending_close_has_no_presigning_floor"));
  const cashout = evaluateV4SponsorRetention({ ...base,
    pendingCashoutFloors: [1_700_000] });
  assert.equal(cashout.pendingCashoutCount, 1);
  assert.equal(cashout.oldestPendingFloor, 1_700_000);
  const legacyCashout = evaluateV4SponsorRetention({ ...base,
    pendingCashoutFloors: [null] });
  assert.equal(legacyCashout.status, "blocked");
  assert.ok(legacyCashout.reasons.includes("pending_cashout_has_no_presigning_floor"));
  const award = evaluateV4SponsorRetention({ ...base,
    pendingAwardFloors: [1_700_000] });
  assert.equal(award.pendingAwardCount, 1);
  assert.equal(award.oldestPendingFloor, 1_700_000);
  const prunedAward = evaluateV4SponsorRetention({ ...base,
    firstAvailableBlocks: [1_700_001, 1_700_001],
    pendingFloors: [], pendingAwardFloors: [1_700_000] });
  assert.ok(prunedAward.reasons.includes("pending_floor_pruned"));
  const gap = evaluateV4SponsorRetention({ ...base,
    pendingAwardFloors: [1_700_000], awardWitnessGapCount: 1 });
  assert.equal(gap.status, "blocked");
  assert.ok(gap.reasons.includes("award_witness_gap_unimported"));
  const haltedAward = evaluateV4SponsorRetention({ ...base,
    awardJournalHalted: true });
  assert.equal(haltedAward.status, "blocked");
  assert.ok(haltedAward.reasons.includes("award_journal_halted"));
  const legacyAward = evaluateV4SponsorRetention({ ...base,
    pendingAwardFloors: [null] });
  assert.ok(legacyAward.reasons.includes("pending_award_has_no_presigning_floor"));
  const shallow = evaluateV4SponsorRetention({ ...base,
    firstAvailableBlocks: [1_999_000, 1_999_000], pendingFloors: [] });
  assert.equal(shallow.status, "blocked");
  assert.ok(shallow.reasons.includes("recovery_window_pruned"));
  const stale = evaluateV4SponsorRetention({ ...base,
    finalizedHeads: [2_000_000, 2_000_100] });
  assert.equal(stale.status, "blocked");
  assert.ok(stale.reasons.includes("finalized_heads_diverge"));
  assert.throws(() => evaluateV4SponsorRetention({ ...base,
    pendingFloors: [-1] }), /invalid/);
  assert.throws(() => evaluateV4SponsorRetention({ ...base,
    pendingCloseFloors: [-1] }), /invalid/);
  assert.throws(() => evaluateV4SponsorRetention({ ...base,
    awardWitnessGapCount: 1 }), /invalid/);
});

test("award retention reader includes a witness-only crash-gap floor", () => {
  const directory = mkdtempSync(join(tmpdir(), "parabola-award-retention-"));
  const path = join(directory, "award.sqlite");
  try {
    const payer = Keypair.generate();
    const program = Keypair.generate().publicKey;
    const escrow = Keypair.generate().publicKey;
    const identity = { programId: program.toBase58(),
      genesisHash: "retention-localnet-genesis", programDataSha256: "a".repeat(64),
      idlSha256: "b".repeat(64), escrow: escrow.toBase58(),
      payer: payer.publicKey.toBase58() };
    bootstrapV4AwardJournal(path, identity);
    const db = new DatabaseSync(path);
    try {
      assert.deepEqual(readV4AwardRetentionJournal(db, path,
        identity.genesisHash, identity.programId),
      { pendingAwardFloors: [], awardWitnessGapCount: 0,
        awardJournalHalted: false });
      const index = Buffer.alloc(8);
      const epoch = PublicKey.findProgramAddressSync([
        Buffer.from("referral_epoch_v4"), escrow.toBuffer(), index,
      ], program)[0];
      const data = Buffer.concat([createHash("sha256")
        .update("global:publish_referral_epoch_v4").digest().subarray(0, 8),
      index, Buffer.from([1, 0, 0, 0, 0, 0, 0, 0])]);
      const tx = new Transaction({ feePayer: payer.publicKey,
        recentBlockhash: Keypair.generate().publicKey.toBase58() });
      tx.add(new TransactionInstruction({ programId: program,
        keys: [escrow, epoch].map((pubkey) => ({ pubkey, isSigner: false,
          isWritable: true })), data }));
      tx.sign(payer);
      const raw = tx.serialize();
      assert.ok(tx.signature);
      const row = { signature: base58(tx.signature), epoch_index: "0",
        action_kind: "publish" as const, owner: null, referrer: null,
        expected_pool: "1", signed_transaction: raw,
        signed_sha256: createHash("sha256").update(raw).digest("hex"),
        last_valid_block_height: 600, observed_slot: 300,
        finalized_floor_slot: 300, finalized_floor_height: 399,
        finalized_floor_hash: Keypair.generate().publicKey.toBase58(),
        created_at: Date.now() };
      advanceV4AwardWitness(path, identity, db, row);
      assert.deepEqual(readV4AwardRetentionJournal(db, path,
        identity.genesisHash, identity.programId),
      { pendingAwardFloors: [300], awardWitnessGapCount: 1,
        awardJournalHalted: false });
      db.prepare(`INSERT INTO award_attempts(signature,epoch_index,
        action_kind,owner,referrer,expected_pool,status,signed_transaction,
        signed_sha256,last_valid_block_height,observed_slot,
        finalized_floor_slot,finalized_floor_height,finalized_floor_hash,
        created_at) VALUES(?,?,?,?,?,?,'pending',?,?,?,?,?,?,?,?)`).run(
        row.signature, row.epoch_index, row.action_kind, row.owner,
        row.referrer, row.expected_pool, raw, row.signed_sha256,
        row.last_valid_block_height, row.observed_slot,
        row.finalized_floor_slot, row.finalized_floor_height,
        row.finalized_floor_hash, row.created_at);
      assert.deepEqual(readV4AwardRetentionJournal(db, path,
        identity.genesisHash, identity.programId),
      { pendingAwardFloors: [300], awardWitnessGapCount: 0,
        awardJournalHalted: false });
      db.prepare("UPDATE award_meta SET halt_reason='review required' WHERE id=1")
        .run();
      assert.equal(readV4AwardRetentionJournal(db, path,
        identity.genesisHash, identity.programId).awardJournalHalted, true);
      assert.throws(() => readV4AwardRetentionJournal(db, path,
        "wrong", identity.programId), /identity differs/);
    } finally { db.close(); }
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("journal reader preserves legacy placement floors and counts pending closes", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(`CREATE TABLE v4_sponsor_meta (id INTEGER PRIMARY KEY, settings TEXT);
      CREATE TABLE v4_sponsor_intents (status TEXT, finalized_floor_slot TEXT);
      CREATE TABLE v4_sponsor_close_intents (status TEXT, finalized_floor_slot TEXT);
      CREATE TABLE v4_sponsor_cashout_intents (status TEXT, finalized_floor_slot TEXT);`);
    db.prepare("INSERT INTO v4_sponsor_meta VALUES (1, ?)")
      .run(JSON.stringify({ identity: { genesisHash: "G", programId: "P" } }));
    db.exec(`INSERT INTO v4_sponsor_intents VALUES ('signed','1234');
      INSERT INTO v4_sponsor_intents VALUES ('reserved_unsigned',NULL);
      INSERT INTO v4_sponsor_intents VALUES ('finalized_success','10');
      INSERT INTO v4_sponsor_close_intents VALUES ('signed','1000');
      INSERT INTO v4_sponsor_close_intents VALUES ('finalized_failure',NULL);
      INSERT INTO v4_sponsor_cashout_intents VALUES ('signed','900');`);
    assert.deepEqual(readV4SponsorRetentionJournal(db, "G", "P"),
      { pendingFloors: [1_234, null], pendingCloseFloors: [1_000],
        pendingCashoutFloors: [900] });
    assert.throws(() => readV4SponsorRetentionJournal(db, "wrong", "P"), /identity differs/);
    db.exec("UPDATE v4_sponsor_intents SET finalized_floor_slot='1e4' WHERE status='signed'");
    assert.throws(() => readV4SponsorRetentionJournal(db, "G", "P"), /floor is corrupt/);
    db.exec("UPDATE v4_sponsor_intents SET finalized_floor_slot='1234' WHERE status='signed'");
    db.exec("UPDATE v4_sponsor_close_intents SET status='unknown' WHERE status='signed'");
    assert.throws(() => readV4SponsorRetentionJournal(db, "G", "P"), /unknown intent status/);
  } finally { db.close(); }
});
