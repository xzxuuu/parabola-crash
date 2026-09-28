import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { Keypair, PublicKey, Transaction, TransactionInstruction,
  type Connection } from "@solana/web3.js";
import { SourceOnlyV4AwardSender, assertV4AwardSignedRow,
  bootstrapV4AwardJournal }
  from "../src/referral-v4-award-sender.ts";
import { backupV4AwardJournal }
  from "../src/referral-v4-award-backup.ts";
import { v4AwardWitnessPath }
  from "../src/referral-v4-award-witness.ts";
import { V4AwardScanState }
  from "../src/referral-v4-award-scan-state.ts";
import { base58 } from "../src/referral-v4-sponsor-absence.ts";
import type { SourceOnlyV4AwardKeeper, V4AwardAction }
  from "../src/referral-v4-award-keeper.ts";

const program = new PublicKey("9gVRGtjJ6kcP7d86Xy9ZdfCNqnKyz79PEANBmbqZogcB");
const hash = (name: string) => createHash("sha256").update(name).digest();
const u64 = (value: bigint) => { const bytes = Buffer.alloc(8); bytes.writeBigUInt64LE(value); return bytes; };
function includedAward(raw: Buffer, payer: PublicKey, programId: PublicKey) {
  const tx = Transaction.from(raw);
  assert.ok(tx.signature);
  return { version: "legacy", transaction: {
    signatures: [base58(tx.signature)], message: {
      recentBlockhash: tx.recentBlockhash,
      accountKeys: [
        { pubkey: payer, signer: true, writable: true },
        { pubkey: programId, signer: false, writable: false },
      ],
      instructions: [{ programId, accounts: [payer], data: "1" }],
    },
  }, meta: { err: null, fee: 5_000,
    preBalances: [2_000_000, 1_000_000],
    postBalances: [1_995_000, 1_000_000] } };
}

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "parabola-award-"));
  const journalPath = join(directory, "keeper.sqlite");
  const payer = Keypair.generate();
  const campaignIdHash = hash("award-campaign");
  const escrow = PublicKey.findProgramAddressSync([
    Buffer.from("referral_escrow_v4"), campaignIdHash,
  ], program)[0];
  const epoch = PublicKey.findProgramAddressSync([
    Buffer.from("referral_epoch_v4"), escrow.toBuffer(), u64(0n),
  ], program)[0];
  const id = { programId: program.toBase58(), genesisHash: "localnet-award-sender-identity",
    programDataSha256: "a".repeat(64), idlSha256: "b".repeat(64),
    escrow: escrow.toBase58(), payer: payer.publicKey.toBase58() };
  bootstrapV4AwardJournal(journalPath, id);
  const instruction = new TransactionInstruction({ programId: program,
    keys: [escrow, epoch].map((pubkey) => ({ pubkey,
      isWritable: true, isSigner: false })),
    data: Buffer.concat([hash("global:publish_referral_epoch_v4").subarray(0, 8),
      u64(0n), u64(1_000_000n)]) });
  const action: V4AwardAction = { kind: "publish", epochIndex: 0n,
    expectedPool: 1_000_000n, instruction };
  let prepareCalls = 0;
  let deploymentCalls = 0;
  let height = 400;
  type Receipt = { confirmationStatus: "finalized"; slot: number;
    err: null | object } | null;
  let receipt: Receipt = null;
  let auditReceipt: Receipt | undefined;
  let sends = 0;
  let throwSend = true;
  let floorMismatch = false;
  let noAction = false;
  let archiveHead = 300;
  let firstAvailable = 0;
  let missingSlot: number | null = null;
  let parsedMismatch = false;
  let includeSignature = false;
  const bytes: Buffer[] = [];
  const planner = { program, escrow,
    async prepare(index: bigint, minSlot: number) {
      prepareCalls++;
      assert.equal(index, 0n);
      assert.equal(minSlot, 300);
      return noAction ? null : action;
    },
  } as unknown as Pick<SourceOnlyV4AwardKeeper, "program" | "escrow" | "prepare">;
  const blockhash = Keypair.generate().publicKey.toBase58();
  const archive = new Map<number, { blockhash: string;
    previousBlockhash: string; parentSlot: number;
    blockHeight: number; transactions: unknown[] }>();
  let previous = blockhash;
  for (let slot = 300; slot <= 402; slot++) {
    const current = slot === 300 ? blockhash :
      new PublicKey(hash(`award-block-${slot}`)).toBase58();
    archive.set(slot, { blockhash: current,
      previousBlockhash: previous, parentSlot: slot - 1,
      blockHeight: slot + 99, transactions: [] });
    previous = current;
  }
  const rpc = (endpoint: string, audit = false) => ({ rpcEndpoint: endpoint,
    getLatestBlockhashAndContext: async () => ({ context: { slot: 300 },
      value: { blockhash, lastValidBlockHeight: 500 } }),
    getBalance: async () => 2_000_000,
    getBlockHeight: async () => height,
    getSlot: async () => archiveHead,
    getFirstAvailableBlock: async () => firstAvailable,
    getGenesisHash: async () => id.genesisHash,
    getBlocks: async (from: number, end: number) =>
      [...archive.keys()].filter((slot) => slot >= from &&
        slot <= end && slot <= archiveHead && slot !== missingSlot),
    getBlock: async (slot: number) => {
      const block = archive.get(slot);
      if (!block || slot > archiveHead) return null;
      return { ...block, blockhash: audit && floorMismatch
        ? Keypair.generate().publicKey.toBase58() : block.blockhash };
    },
    getParsedBlock: async (slot: number) => {
      const block = archive.get(slot);
      if (!block || slot > archiveHead) return null;
      return { ...block, blockhash: audit && parsedMismatch && slot === 301
        ? Keypair.generate().publicKey.toBase58() : block.blockhash,
        transactions: includeSignature && slot === 301 && bytes[0]
          ? [includedAward(bytes[0], payer.publicKey, program)] : [] };
    },
    getAccountInfoAndContext: async () => ({ context: { slot: 500 },
      value: null }),
    getSignatureStatuses: async () => ({ context: { slot: 530 },
      value: [audit ? auditReceipt ?? receipt : receipt] }),
  }) as unknown as Connection;
  const providers = [rpc("http://127.0.0.1:8899"),
    rpc("http://127.0.0.1:8898", true)] as const;
  const transport = { async sendRawTransaction(raw: Uint8Array) {
    sends++;
    bytes.push(Buffer.from(raw));
    if (throwSend) throw new Error("RPC timeout after accepting bytes");
    const signature = Transaction.from(Buffer.from(raw)).signature;
    assert.ok(signature);
    return base58(signature);
  } };
  const open = (path = journalPath) => SourceOnlyV4AwardSender.open({
    journalPath: path,
    identity: id, payer, planner, providers, transport,
    assertDeployment: async () => { deploymentCalls++; },
    network: "localnet" });
  const openRecovery = () => SourceOnlyV4AwardSender.openForWitnessRecovery({
    journalPath, identity: id, payer, planner, providers, transport,
    assertDeployment: async () => { deploymentCalls++; },
    network: "localnet" });
  const cleanup = () => rmSync(directory, { recursive: true, force: true });
  return { journalPath, identity: id, open, openRecovery, cleanup, bytes, action,
    setReceipt: (value: typeof receipt) => { receipt = value; },
    setAuditReceipt: (value: typeof receipt) => { auditReceipt = value; },
    setHeight: (value: number) => { height = value; },
    setFloorMismatch: () => { floorMismatch = true; },
    setNoAction: () => { noAction = true; },
    advanceArchive: () => { archiveHead = 402; },
    holdBeforeExpiry: () => { archiveHead = 401; },
    pruneFloor: () => { firstAvailable = 301; },
    omitSlot: (slot: number | null) => { missingSlot = slot; },
    disagreeParsed: () => { parsedMismatch = true; },
    includeSavedSignature: () => { includeSignature = true; },
    allowSend: () => { throwSend = false; },
    counts: () => ({ prepareCalls, deploymentCalls, sends }),
  };
}

test("award scan checkpoint can advance while the sender owns its journal", async () => {
  const f = fixture();
  let sender: ReturnType<typeof f.open> | null = null;
  let scan: V4AwardScanState | null = null;
  try {
    sender = f.open();
    scan = new V4AwardScanState(f.journalPath, f.identity);
    assert.equal((await sender.runOnce(0n)).kind, "submission_unknown");
    scan.save(37n);
    assert.equal(scan.load(), 37n);
    scan.close(); scan = null;
    await sender.close(); sender = null;
    sender = f.open();
    scan = new V4AwardScanState(f.journalPath, f.identity);
    assert.equal(scan.load(), 37n);
  } finally {
    scan?.close();
    await sender?.close();
    f.cleanup();
  }
});

test("award sender saves one signature before an ambiguous send and retries exact bytes after restart",
  async () => {
    const f = fixture();
    try {
      const first = f.open();
      const unknown = await first.runOnce(0n);
      assert.equal(unknown.kind, "submission_unknown");
      assert.equal(f.counts().prepareCalls, 1);
      const db = new DatabaseSync(f.journalPath, { readOnly: true });
      try {
        assert.deepEqual({ ...db.prepare(`SELECT finalized_floor_slot,
          finalized_floor_height,finalized_floor_hash FROM award_attempts`)
          .get() }, { finalized_floor_slot: 300,
          finalized_floor_height: 399,
          finalized_floor_hash: Transaction.from(f.bytes[0]).recentBlockhash });
      } finally { db.close(); }
      await first.close();
      f.allowSend();
      const restarted = f.open();
      const retry = await restarted.runOnce(0n);
      assert.equal(retry.kind, "submitted");
      assert.equal(retry.signature, unknown.signature);
      assert.equal(f.counts().prepareCalls, 1,
        "restart must not sign a second award while the first is unresolved");
      assert.deepEqual(f.bytes[1], f.bytes[0]);
      f.setReceipt({ confirmationStatus: "finalized", slot: 450, err: null });
      const settled = await restarted.runOnce(0n);
      assert.equal(settled.kind, "finalized_success");
      assert.equal(settled.signature, unknown.signature);
      assert.equal(f.counts().sends, 2);
      await restarted.close();
    } finally { f.cleanup(); }
  });

test("expired unknown award signature halts instead of paying with a new signature", async () => {
  const f = fixture();
  try {
    const sender = f.open();
    assert.equal((await sender.runOnce(0n)).kind, "submission_unknown");
    f.setHeight(501);
    await assert.rejects(sender.runOnce(0n), /checked archival absence/);
    assert.equal(f.counts().prepareCalls, 1);
    await sender.close();
    const restarted = f.open();
    await assert.rejects(restarted.runOnce(0n), /requires review/);
    assert.equal(f.counts().sends, 1);
    await restarted.close();
  } finally { f.cleanup(); }
});

test("a changed signed journal transaction is rejected before restart can send", async () => {
  const f = fixture();
  try {
    const sender = f.open();
    assert.equal((await sender.runOnce(0n)).kind, "submission_unknown");
    await sender.close();
    const db = new DatabaseSync(f.journalPath);
    try {
      const saved = db.prepare("SELECT signed_transaction FROM award_attempts")
        .get() as { signed_transaction: Uint8Array };
      const damaged = Buffer.from(saved.signed_transaction);
      damaged[damaged.length - 1] ^= 1;
      db.prepare("UPDATE award_attempts SET signed_transaction=?").run(damaged);
    } finally { db.close(); }
    assert.throws(() => f.open(), /persisted signed award/);
    assert.equal(f.counts().sends, 1);
  } finally { f.cleanup(); }
});

test("award sender refuses a changed planner instruction before signing", async () => {
  const f = fixture();
  try {
    f.action.instruction.keys[0].pubkey = Keypair.generate().publicKey;
    const sender = f.open();
    await assert.rejects(sender.runOnce(0n), /planner instruction differs/);
    assert.equal(f.counts().sends, 0);
    const db = new DatabaseSync(f.journalPath, { readOnly: true });
    try {
      assert.equal((db.prepare("SELECT COUNT(*) AS n FROM award_attempts")
        .get() as { n: number }).n, 0);
    } finally { db.close(); }
    await sender.close();
  } finally { f.cleanup(); }
});

test("finalized award failure records a halt and never signs the next action", async () => {
  const f = fixture();
  try {
    const sender = f.open();
    assert.equal((await sender.runOnce(0n)).kind, "submission_unknown");
    f.setReceipt({ confirmationStatus: "finalized", slot: 450,
      err: { InstructionError: [0, "Custom"] } });
    assert.equal((await sender.runOnce(0n)).kind, "finalized_failure");
    await assert.rejects(sender.runOnce(0n), /requires review/);
    assert.equal(f.counts().sends, 1);
    await sender.close();
  } finally { f.cleanup(); }
});

test("disagreeing finalized award receipts halt without another broadcast", async () => {
  const f = fixture();
  try {
    const sender = f.open();
    assert.equal((await sender.runOnce(0n)).kind, "submission_unknown");
    f.setReceipt({ confirmationStatus: "finalized", slot: 450, err: null });
    f.setAuditReceipt({ confirmationStatus: "finalized", slot: 451, err: null });
    await assert.rejects(sender.runOnce(0n), /receipts disagree/);
    assert.equal(f.counts().sends, 1);
    await sender.close();
  } finally { f.cleanup(); }
});

test("disagreeing finalized pre-signing floor cannot create a signed award", async () => {
  const f = fixture();
  try {
    f.setFloorMismatch();
    const sender = f.open();
    await assert.rejects(sender.runOnce(0n), /finalized block header/);
    assert.equal(f.counts().sends, 0);
    const db = new DatabaseSync(f.journalPath, { readOnly: true });
    try {
      assert.equal((db.prepare("SELECT COUNT(*) AS n FROM award_attempts")
        .get() as { n: number }).n, 0);
    } finally { db.close(); }
    await sender.close();
  } finally { f.cleanup(); }
});

test("legacy pending award without a pre-signing floor cannot restart", async () => {
  const f = fixture();
  try {
    const sender = f.open();
    assert.equal((await sender.runOnce(0n)).kind, "submission_unknown");
    await sender.close();
    const db = new DatabaseSync(f.journalPath);
    try {
      db.prepare("UPDATE award_attempts SET finalized_floor_slot=NULL")
        .run();
    } finally { db.close(); }
    assert.throws(() => f.open(), /persisted signed award/);
    assert.equal(f.counts().sends, 1);
  } finally { f.cleanup(); }
});

test("expired award recovers only after a complete dual archive and replays on restart", async () => {
  const f = fixture();
  try {
    const sender = f.open();
    const first = await sender.runOnce(0n);
    assert.equal(first.kind, "submission_unknown");
    f.setHeight(501);
    f.advanceArchive();
    await assert.rejects(sender.runOnce(0n), /checked archival absence/);
    const proof = await sender.recoverExpired(first.signature);
    assert.equal(proof.signature, first.signature);
    assert.equal(proof.floorSlot, 300);
    assert.equal(proof.terminalSlot, 402);
    assert.equal(f.counts().sends, 1);
    await sender.close();
    const backup = await backupV4AwardJournal(f.journalPath,
      join(dirname(f.journalPath), "absence-copy.sqlite"));
    assert.equal(backup.provenAbsences, 1);
    assert.equal(backup.transcriptBlocks, 103);
    f.setNoAction();
    const restarted = f.open();
    assert.equal((await restarted.runOnce(0n)).kind, "idle");
    await restarted.close();
    const db = new DatabaseSync(f.journalPath);
    try {
      const saved = db.prepare(`SELECT status,absence_digest FROM award_attempts
        WHERE signature=?`).get(first.signature) as { status: string;
          absence_digest: string };
      assert.equal(saved.status, "proven_absent");
      assert.equal(saved.absence_digest, proof.blockDigest);
      db.prepare(`UPDATE award_absence_blocks SET block_json='{}'
        WHERE signature=? AND sequence=1`).run(first.signature);
    } finally { db.close(); }
    assert.throws(() => f.open(), /transcript failed replay/);
    await assert.rejects(backupV4AwardJournal(f.journalPath,
      join(dirname(f.journalPath), "damaged-copy.sqlite")));
  } finally { f.cleanup(); }
});

test("included award signature cannot be proven absent", async () => {
  const f = fixture();
  try {
    const sender = f.open();
    const first = await sender.runOnce(0n);
    assert.ok(first.kind !== "idle");
    f.setHeight(501); f.advanceArchive(); f.includeSavedSignature();
    await assert.rejects(sender.runOnce(0n), /checked archival absence/);
    await assert.rejects(sender.recoverExpired(first.signature), /was included/);
    assert.equal(f.counts().sends, 1);
    await assert.rejects(sender.runOnce(0n), /requires review/);
    await sender.close();
  } finally { f.cleanup(); }
});

test("pruned or disagreeing award archives keep the journal halted", async () => {
  for (const fault of ["pruned", "missing", "disagree"] as const) {
    const f = fixture();
    try {
      const sender = f.open();
      const first = await sender.runOnce(0n);
      assert.ok(first.kind !== "idle");
      f.setHeight(501); f.advanceArchive();
      await assert.rejects(sender.runOnce(0n), /checked archival absence/);
      if (fault === "pruned") f.pruneFloor();
      if (fault === "missing") f.omitSlot(301);
      if (fault === "disagree") f.disagreeParsed();
      await assert.rejects(sender.recoverExpired(first.signature),
        /V4 award absence/);
      assert.equal(f.counts().sends, 1);
      await assert.rejects(sender.runOnce(0n), /requires review/);
      await sender.close();
    } finally { f.cleanup(); }
  }
});

test("a late dual finalized receipt resolves an expiry halt without an absence proof", async () => {
  const f = fixture();
  try {
    const sender = f.open();
    const first = await sender.runOnce(0n);
    assert.ok(first.kind !== "idle");
    f.setHeight(501);
    await assert.rejects(sender.runOnce(0n), /checked archival absence/);
    await assert.rejects(sender.reconcileHaltedReceipt(first.signature),
      /dual finalized receipt is unavailable/);
    f.setReceipt({ confirmationStatus: "finalized", slot: 301, err: null });
    const resolved = await sender.reconcileHaltedReceipt(first.signature);
    assert.equal(resolved.kind, "finalized_success");
    assert.equal(f.counts().sends, 1);
    f.setNoAction();
    assert.equal((await sender.runOnce(0n)).kind, "idle");
    await sender.close();
  } finally { f.cleanup(); }
});

test("archive that has not reached blockhash expiry cannot release an award", async () => {
  const f = fixture();
  try {
    const sender = f.open();
    const first = await sender.runOnce(0n);
    assert.ok(first.kind !== "idle");
    f.setHeight(501); f.holdBeforeExpiry();
    await assert.rejects(sender.runOnce(0n), /checked archival absence/);
    await assert.rejects(sender.recoverExpired(first.signature),
      /did not reach blockhash expiry/);
    assert.equal(f.counts().sends, 1);
    await sender.close();
  } finally { f.cleanup(); }
});

test("a failed archival scan can resume without creating another award signature", async () => {
  const f = fixture();
  try {
    const sender = f.open();
    const first = await sender.runOnce(0n);
    assert.ok(first.kind !== "idle");
    f.setHeight(501); f.advanceArchive(); f.omitSlot(301);
    await assert.rejects(sender.runOnce(0n), /checked archival absence/);
    await assert.rejects(sender.recoverExpired(first.signature),
      /V4 award absence/);
    f.omitSlot(null);
    const proof = await sender.recoverExpired(first.signature);
    assert.equal(proof.signature, first.signature);
    assert.equal(f.counts().sends, 1);
    await sender.close();
  } finally { f.cleanup(); }
});

test("earlier award journal status constraint migrates without losing a pending signature", async () => {
  const f = fixture();
  try {
    const sender = f.open();
    const first = await sender.runOnce(0n);
    assert.ok(first.kind !== "idle");
    await sender.close();
    const db = new DatabaseSync(f.journalPath);
    try {
      const sql = (db.prepare(`SELECT sql FROM sqlite_master WHERE
        type='table' AND name='award_attempts'`).get() as { sql: string }).sql;
      db.exec("BEGIN IMMEDIATE");
      db.exec(sql.replace("CREATE TABLE award_attempts (",
        "CREATE TABLE award_attempts_legacy (")
        .replace(",'proven_absent'", ""));
      db.exec(`INSERT INTO award_attempts_legacy SELECT * FROM award_attempts`);
      db.exec("DROP TABLE award_attempts");
      db.exec("ALTER TABLE award_attempts_legacy RENAME TO award_attempts");
      db.exec("COMMIT");
    } finally { db.close(); }
    const migrated = f.open();
    const retry = await migrated.runOnce(0n);
    assert.ok(retry.kind !== "idle");
    assert.equal(retry.signature, first.signature);
    assert.equal(f.counts().prepareCalls, 1);
    await migrated.close();
  } finally { f.cleanup(); }
});

test("missing independent award witness halts before another signature", async () => {
  const f = fixture();
  try {
    const sender = f.open();
    assert.equal((await sender.runOnce(0n)).kind, "submission_unknown");
    await sender.close();
    rmSync(v4AwardWitnessPath(f.journalPath));
    assert.throws(() => f.open(), /witness differs/);
    await assert.rejects(backupV4AwardJournal(f.journalPath,
      join(dirname(f.journalPath), "unwitnessed.sqlite")));
    assert.equal(f.counts().sends, 1);
  } finally { f.cleanup(); }
});

test("an older restored award snapshot cannot sign against the current witness", async () => {
  const f = fixture();
  try {
    const stale = join(dirname(f.journalPath), "older.sqlite");
    await backupV4AwardJournal(f.journalPath, stale);
    const sender = f.open();
    assert.equal((await sender.runOnce(0n)).kind, "submission_unknown");
    await sender.close();
    copyFileSync(v4AwardWitnessPath(f.journalPath),
      v4AwardWitnessPath(stale));
    chmodSync(v4AwardWitnessPath(stale), 0o600);
    assert.throws(() => f.open(stale), /witness differs/);
    await assert.rejects(backupV4AwardJournal(stale,
      join(dirname(stale), "stale-copy.sqlite")));
    assert.equal(f.counts().sends, 1);
  } finally { f.cleanup(); }
});

test("witness ahead after a failed SQLite commit halts without broadcast", async () => {
  const f = fixture();
  try {
    const db = new DatabaseSync(f.journalPath);
    try { db.exec(`CREATE TRIGGER reject_award BEFORE INSERT ON award_attempts
      BEGIN SELECT RAISE(ABORT, 'injected commit failure'); END`); }
    finally { db.close(); }
    const sender = f.open();
    await assert.rejects(sender.runOnce(0n),
      /witness advanced without journal commit/);
    assert.equal(f.counts().sends, 0);
    await sender.close();
    assert.throws(() => f.open(), /witness differs/);
    await assert.rejects(backupV4AwardJournal(f.journalPath,
      join(dirname(f.journalPath), "ahead-copy.sqlite")));
  } finally { f.cleanup(); }
});

test("witness crash gap imports exact bytes without broadcast and reconciles receipt", async () => {
  const f = fixture();
  try {
    const db = new DatabaseSync(f.journalPath);
    db.exec(`CREATE TRIGGER reject_award BEFORE INSERT ON award_attempts
      BEGIN SELECT RAISE(ABORT, 'injected commit failure'); END`);
    db.close();
    const sender = f.open();
    await assert.rejects(sender.runOnce(0n), /witness advanced/);
    await sender.close();
    const repair = new DatabaseSync(f.journalPath);
    repair.exec("DROP TRIGGER reject_award");
    repair.close();
    const recovery = f.openRecovery();
    await assert.rejects(recovery.runOnce(0n), /cannot run normal awards/);
    const imported = await recovery.importWitnessGap();
    assert.equal(f.counts().sends, 0);
    await assert.rejects(recovery.runOnce(0n), /cannot run normal awards/);
    f.setReceipt({ confirmationStatus: "finalized", slot: 301, err: null });
    const resolved = await recovery.reconcileHaltedReceipt(imported.signature);
    assert.equal(resolved.kind, "finalized_success");
    await recovery.close();
    const reopened = f.open();
    f.setNoAction();
    assert.equal((await reopened.runOnce(0n)).kind, "idle");
    assert.equal(f.counts().sends, 0);
    await reopened.close();
  } finally { f.cleanup(); }
});

test("witness crash gap requires checked archival absence before another award", async () => {
  const f = fixture();
  try {
    const db = new DatabaseSync(f.journalPath);
    db.exec(`CREATE TRIGGER reject_award BEFORE INSERT ON award_attempts
      BEGIN SELECT RAISE(ABORT, 'injected commit failure'); END`);
    db.close();
    const sender = f.open();
    await assert.rejects(sender.runOnce(0n), /witness advanced/);
    await sender.close();
    const repair = new DatabaseSync(f.journalPath);
    repair.exec("DROP TRIGGER reject_award");
    repair.close();
    const recovery = f.openRecovery();
    const imported = await recovery.importWitnessGap();
    await assert.rejects(recovery.recoverExpired(imported.signature),
      /terminal|expiry|archive/i);
    f.setHeight(600);
    f.advanceArchive();
    const proof = await recovery.recoverExpired(imported.signature);
    assert.equal(proof.signature, imported.signature);
    assert.equal(f.counts().sends, 0);
    await recovery.close();
    const reopened = f.open();
    f.setNoAction();
    assert.equal((await reopened.runOnce(0n)).kind, "idle");
    await reopened.close();
  } finally { f.cleanup(); }
});

test("witness recovery refuses a missing witness or a journal with no gap", async () => {
  const f = fixture();
  try {
    const noGap = f.openRecovery();
    await assert.rejects(noGap.importWitnessGap(), /not eligible/);
    await assert.rejects(noGap.runOnce(0n), /cannot run normal awards/);
    await noGap.close();
    rmSync(v4AwardWitnessPath(f.journalPath));
    assert.throws(() => f.openRecovery(), /witness/);
    assert.equal(f.counts().sends, 0);
  } finally { f.cleanup(); }
});

test("signed award row rejects action metadata absent from the exact instruction", async () => {
  const f = fixture();
  try {
    const sender = f.open();
    assert.equal((await sender.runOnce(0n)).kind, "submission_unknown");
    await sender.close();
    const db = new DatabaseSync(f.journalPath);
    const row = db.prepare("SELECT * FROM award_attempts").get() as
      Parameters<typeof assertV4AwardSignedRow>[0];
    const id = JSON.parse((db.prepare("SELECT identity FROM award_meta")
      .get() as { identity: string }).identity);
    db.close();
    assert.doesNotThrow(() => assertV4AwardSignedRow(row, id));
    assert.throws(() => assertV4AwardSignedRow({ ...row,
      referrer: Keypair.generate().publicKey.toBase58() }, id),
    /noncanonical action fields/);
    assert.throws(() => assertV4AwardSignedRow({ ...row,
      owner: Keypair.generate().publicKey.toBase58() }, id),
    /noncanonical action fields/);
    assert.throws(() => assertV4AwardSignedRow({ ...row,
      expected_pool: null }, id), /noncanonical action fields/);
  } finally { f.cleanup(); }
});

test("witness detects a changed historical finalized award row", async () => {
  const f = fixture();
  try {
    const sender = f.open();
    assert.equal((await sender.runOnce(0n)).kind, "submission_unknown");
    f.setReceipt({ confirmationStatus: "finalized", slot: 301, err: null });
    assert.equal((await sender.runOnce(0n)).kind, "finalized_success");
    await sender.close();
    const db = new DatabaseSync(f.journalPath);
    try { db.prepare(`UPDATE award_attempts SET created_at=created_at+1`)
      .run(); }
    finally { db.close(); }
    assert.throws(() => f.open(), /witness differs/);
    assert.equal(f.counts().sends, 1);
  } finally { f.cleanup(); }
});
