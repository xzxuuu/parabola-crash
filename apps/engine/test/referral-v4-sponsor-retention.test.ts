import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { evaluateV4SponsorRetention, readV4SponsorRetentionJournal }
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
