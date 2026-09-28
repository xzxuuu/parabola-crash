import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, rmSync,
  statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { Keypair, PublicKey, Transaction, TransactionInstruction }
  from "@solana/web3.js";
import { backupV4AwardJournal }
  from "../src/referral-v4-award-backup.ts";
import { createV4AwardBackupKey, encryptV4AwardJournalBackup,
  restoreV4AwardJournalBackup }
  from "../src/referral-v4-award-encrypted-backup.ts";
import { bootstrapV4AwardJournal }
  from "../src/referral-v4-award-sender.ts";
import { advanceV4AwardWitness }
  from "../src/referral-v4-award-witness.ts";
import { v4AwardWitnessPath }
  from "../src/referral-v4-award-witness.ts";
import { base58 } from "../src/referral-v4-sponsor-absence.ts";

const hash = (bytes: Uint8Array) => createHash("sha256")
  .update(bytes).digest("hex");
const disc = createHash("sha256").update("global:publish_referral_epoch_v4")
  .digest().subarray(0, 8);
const u64 = (value: bigint) => { const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64LE(value); return bytes; };

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "parabola-award-backup-"));
  const source = join(dir, "award.sqlite");
  const archive = join(dir, "award.pbe");
  const restored = join(dir, "restored.sqlite");
  const key = join(dir, "backup-key.bin");
  const payer = Keypair.generate();
  const program = Keypair.generate().publicKey;
  const escrow = Keypair.generate().publicKey;
  const identity = { programId: program.toBase58(),
    genesisHash: "award-localnet-backup-fixture",
    programDataSha256: "a".repeat(64), idlSha256: "b".repeat(64),
    escrow: escrow.toBase58(), payer: payer.publicKey.toBase58() };
  bootstrapV4AwardJournal(source, identity);
  const addPending = () => {
    const epoch = PublicKey.findProgramAddressSync([
      Buffer.from("referral_epoch_v4"), escrow.toBuffer(), u64(0n),
    ], program)[0];
    const instruction = new TransactionInstruction({ programId: program,
      keys: [escrow, epoch].map((pubkey) => ({ pubkey,
        isWritable: true, isSigner: false })),
      data: Buffer.concat([disc, u64(0n), u64(500n)]) });
    const tx = new Transaction({ feePayer: payer.publicKey,
      recentBlockhash: Keypair.generate().publicKey.toBase58() });
    tx.add(instruction); tx.sign(payer);
    const raw = tx.serialize();
    assert.ok(tx.signature);
    const signature = base58(tx.signature);
    const db = new DatabaseSync(source);
    try {
      db.exec("PRAGMA journal_mode=WAL");
      const floorHash = Keypair.generate().publicKey.toBase58();
      const createdAt = Date.now();
      advanceV4AwardWitness(source, identity, db, {
        signature, epoch_index: "0", action_kind: "publish",
        owner: null, referrer: null, expected_pool: "500",
        signed_transaction: raw, signed_sha256: hash(raw),
        last_valid_block_height: 600, observed_slot: 300,
        finalized_floor_slot: 300, finalized_floor_height: 399,
        finalized_floor_hash: floorHash, created_at: createdAt,
      });
      db.prepare(`INSERT INTO award_attempts(signature,epoch_index,
        action_kind,expected_pool,status,signed_transaction,signed_sha256,
        last_valid_block_height,observed_slot,finalized_floor_slot,
        finalized_floor_height,finalized_floor_hash,created_at)
        VALUES(?,'0','publish','500','pending',?,?,?,?,?,?,?,?)`)
        .run(signature, raw, hash(raw), 600, 300, 300, 399,
          floorHash, createdAt);
    } finally { db.close(); }
    return signature;
  };
  return { dir, source, archive, restored, key, addPending,
    cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test("encrypted award snapshot includes pending WAL row and restores without overwrite", async () => {
  const f = fixture();
  try {
    const signature = f.addPending();
    createV4AwardBackupKey(f.key);
    const saved = await encryptV4AwardJournalBackup(f.source, f.archive, f.key);
    assert.equal(saved.pendingAttempts, 1);
    assert.equal(saved.provenAbsences, 0);
    assert.equal(statSync(f.archive).mode & 0o077, 0);
    assert.equal(hash(readFileSync(f.archive)), saved.encryptedSha256);
    const restored = await restoreV4AwardJournalBackup(f.archive,
      f.restored, f.key);
    assert.equal(restored.sha256, saved.sha256);
    assert.throws(() => statSync(v4AwardWitnessPath(f.restored)), /ENOENT/);
    const db = new DatabaseSync(f.restored, { readOnly: true });
    try {
      assert.equal((db.prepare("SELECT signature FROM award_attempts")
        .get() as { signature: string }).signature, signature);
    } finally { db.close(); }
    await assert.rejects(encryptV4AwardJournalBackup(f.source,
      f.archive, f.key), /EEXIST/);
    await assert.rejects(restoreV4AwardJournalBackup(f.archive,
      f.restored, f.key), /EEXIST/);
    assert.equal(hash(readFileSync(f.archive)), saved.encryptedSha256);
  } finally { f.cleanup(); }
});

test("award restore rejects wrong key and authenticated ciphertext damage", async () => {
  const f = fixture();
  try {
    createV4AwardBackupKey(f.key);
    await encryptV4AwardJournalBackup(f.source, f.archive, f.key);
    const wrong = join(f.dir, "wrong-key.bin");
    createV4AwardBackupKey(wrong);
    await assert.rejects(restoreV4AwardJournalBackup(f.archive,
      f.restored, wrong));
    const damaged = Buffer.from(readFileSync(f.archive));
    damaged[Math.floor(damaged.length / 2)] ^= 1;
    const corruptPath = join(f.dir, "damaged.pbe");
    writeFileSync(corruptPath, damaged, { mode: 0o600 });
    await assert.rejects(restoreV4AwardJournalBackup(corruptPath,
      f.restored, f.key));
    assert.throws(() => statSync(f.restored), /ENOENT/);
  } finally { f.cleanup(); }
});

test("award backup rejects missing absence evidence and altered signed bytes", async () => {
  for (const fault of ["absence", "signature"] as const) {
    const f = fixture();
    try {
      const signature = f.addPending();
      const db = new DatabaseSync(f.source);
      try {
        if (fault === "absence") {
          db.prepare(`UPDATE award_attempts SET status='proven_absent',
            absence_digest=?,absence_terminal_slot=402,
            absence_terminal_height=601 WHERE signature=?`)
            .run("a".repeat(64), signature);
        } else {
          db.prepare(`UPDATE award_attempts SET signed_sha256=?
            WHERE signature=?`).run("f".repeat(64), signature);
        }
      } finally { db.close(); }
      await assert.rejects(backupV4AwardJournal(f.source,
        join(f.dir, "unsafe.sqlite")));
      assert.throws(() => statSync(join(f.dir, "unsafe.sqlite")), /ENOENT/);
    } finally { f.cleanup(); }
  }
});

test("award backup refuses public key file and public source directory", async () => {
  const f = fixture();
  try {
    createV4AwardBackupKey(f.key);
    chmodSync(f.key, 0o644);
    await assert.rejects(encryptV4AwardJournalBackup(f.source,
      f.archive, f.key), /owner-only/);
    chmodSync(f.key, 0o600);
    chmodSync(f.dir, 0o755);
    await assert.rejects(backupV4AwardJournal(f.source,
      join(f.dir, "unsafe.sqlite")), /owner-only/);
  } finally { chmodSync(f.dir, 0o700); f.cleanup(); }
});
