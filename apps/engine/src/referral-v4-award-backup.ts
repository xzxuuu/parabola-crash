import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, createReadStream, fsyncSync,
  linkSync, lstatSync, mkdtempSync, openSync, closeSync, realpathSync,
  rmSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { PublicKey } from "@solana/web3.js";
import { auditV4AwardAbsence, type V4AwardAbsenceRow }
  from "./referral-v4-award-absence.ts";
import { assertV4AwardSignedRow, type V4AwardSenderIdentity }
  from "./referral-v4-award-sender.ts";
import { assertV4AwardWitness } from "./referral-v4-award-witness.ts";

export type V4AwardBackupResult = Readonly<{
  sha256: string; bytes: number; pendingAttempts: number;
  provenAbsences: number; transcriptBlocks: number;
}>;
type Counts = Omit<V4AwardBackupResult, "sha256" | "bytes">;
const SHA = /^[0-9a-f]{64}$/;

function privateDirectory(path: string): void {
  const item = lstatSync(path);
  if (!item.isDirectory() || item.isSymbolicLink() ||
      (item.mode & 0o077) !== 0) {
    throw new Error("V4 award backup directory must be owner-only");
  }
}
function privateRegular(path: string): void {
  const item = lstatSync(path);
  privateDirectory(dirname(path));
  if (!item.isFile() || item.isSymbolicLink() || item.nlink !== 1 ||
      (item.mode & 0o077) !== 0 ||
      realpathSync(path) !== join(realpathSync(dirname(path)), basename(path))) {
    throw new Error("V4 award backup requires an owner-only regular journal");
  }
}
function identity(db: DatabaseSync): V4AwardSenderIdentity {
  const rows = db.prepare("SELECT identity FROM award_meta").all() as
    Array<{ identity: string }>;
  if (rows.length !== 1) throw new Error("V4 award backup identity is missing");
  let parsed: V4AwardSenderIdentity;
  try { parsed = JSON.parse(rows[0].identity) as V4AwardSenderIdentity; }
  catch { throw new Error("V4 award backup identity is invalid"); }
  if (!parsed || !SHA.test(parsed.programDataSha256) ||
      !SHA.test(parsed.idlSha256) ||
      typeof parsed.genesisHash !== "string" ||
      parsed.genesisHash.length < 16 ||
      [parsed.programId, parsed.escrow, parsed.payer].some((value) => {
        try { return new PublicKey(value).toBase58() !== value; }
        catch { return true; }
      })) {
    throw new Error("V4 award backup identity is invalid");
  }
  return parsed;
}
function inspect(db: DatabaseSync): Counts {
  const check = db.prepare("PRAGMA quick_check").all() as
    Array<{ quick_check: string }>;
  if (check.length !== 1 || check[0]?.quick_check !== "ok") {
    throw new Error("V4 award backup SQLite integrity failed");
  }
  const savedIdentity = identity(db);
  const attempts = db.prepare("SELECT * FROM award_attempts")
    .all() as V4AwardAbsenceRow[];
  let pending = 0;
  let absent = 0;
  for (const row of attempts) {
    assertV4AwardSignedRow(row, savedIdentity);
    const absenceFields = [row.absence_digest,
      row.absence_terminal_slot, row.absence_terminal_height];
    const finalizedSlot = row.finalized_slot;
    if (row.status === "pending") {
      pending++;
      if (finalizedSlot !== null || absenceFields.some((value) => value !== null)) {
        throw new Error("V4 award backup pending attempt has terminal fields");
      }
    } else if (row.status === "proven_absent") {
      absent++;
      if (finalizedSlot !== null || !SHA.test(row.absence_digest ?? "") ||
          !Number.isSafeInteger(row.absence_terminal_slot) ||
          !Number.isSafeInteger(row.absence_terminal_height)) {
        throw new Error("V4 award backup absence terminal is invalid");
      }
      auditV4AwardAbsence(db, row.signature, savedIdentity);
    } else if (row.status === "finalized_success" ||
               row.status === "finalized_failure") {
      if (!Number.isSafeInteger(finalizedSlot) ||
          absenceFields.some((value) => value !== null)) {
        throw new Error("V4 award backup receipt terminal is invalid");
      }
    } else {
      throw new Error("V4 award backup attempt status is invalid");
    }
  }
  if (pending > 1) throw new Error("V4 award backup has multiple pending signatures");
  const headers = db.prepare(`SELECT signature,block_count FROM
    award_absence_transcripts`).all() as Array<{
      signature: string; block_count: number }>;
  const blocks = db.prepare(`SELECT signature,COUNT(*) AS count FROM
    award_absence_blocks GROUP BY signature`).all() as Array<{
      signature: string; count: number }>;
  if (headers.length !== absent || blocks.length !== absent ||
      headers.some((header) => !blocks.some((block) =>
        block.signature === header.signature &&
        block.count === header.block_count))) {
    throw new Error("V4 award backup transcript rows are incomplete");
  }
  return { pendingAttempts: pending, provenAbsences: absent,
    transcriptBlocks: blocks.reduce((sum, block) => sum + block.count, 0) };
}

/** Consistent SQLite online snapshot. Both staged copy and throwaway restore
 * are inspected before publication. The destination is never overwritten. */
async function snapshotAwardJournal(sourcePath: string,
  destinationPath: string, requireWitness: boolean):
  Promise<V4AwardBackupResult> {
  const sourceInput = resolve(sourcePath);
  privateRegular(sourceInput);
  const source = realpathSync(sourceInput);
  const requested = resolve(destinationPath);
  privateDirectory(dirname(requested));
  const parent = realpathSync(dirname(requested));
  const destination = join(parent, basename(requested));
  if (source === destination) {
    throw new Error("V4 award backup source and destination are equal");
  }
  const staging = mkdtempSync(join(parent, ".v4-award-backup-"));
  const snapshot = join(staging, "journal.sqlite");
  const rehearsal = join(staging, "rehearsal.sqlite");
  let sourceDb: DatabaseSync | undefined;
  let snapshotDb: DatabaseSync | undefined;
  let rehearsalDb: DatabaseSync | undefined;
  try {
    sourceDb = new DatabaseSync(source, { readOnly: true });
    if (requireWitness) {
      assertV4AwardWitness(source, identity(sourceDb), sourceDb);
    }
    await backup(sourceDb, snapshot, { rate: 1_000 });
    sourceDb.close(); sourceDb = undefined;
    chmodSync(snapshot, 0o600);
    privateRegular(snapshot);
    snapshotDb = new DatabaseSync(snapshot, { readOnly: true });
    const summary = inspect(snapshotDb);
    if (requireWitness) {
      assertV4AwardWitness(source, identity(snapshotDb), snapshotDb);
    }
    snapshotDb.close(); snapshotDb = undefined;
    copyFileSync(snapshot, rehearsal);
    chmodSync(rehearsal, 0o600);
    rehearsalDb = new DatabaseSync(rehearsal, { readOnly: true });
    const restored = inspect(rehearsalDb);
    if (requireWitness) {
      assertV4AwardWitness(source, identity(rehearsalDb), rehearsalDb);
    }
    rehearsalDb.close(); rehearsalDb = undefined;
    if (JSON.stringify(summary) !== JSON.stringify(restored)) {
      throw new Error("V4 award backup restore rehearsal differs");
    }
    const bytes = statSync(snapshot).size;
    const digest = createHash("sha256");
    for await (const chunk of createReadStream(snapshot)) digest.update(chunk);
    const sha256 = digest.digest("hex");
    const fd = openSync(snapshot, "r");
    try { fsyncSync(fd); } finally { closeSync(fd); }
    linkSync(snapshot, destination);
    const directory = openSync(parent, "r");
    try { fsyncSync(directory); } finally { closeSync(directory); }
    return Object.freeze({ sha256, bytes, ...summary });
  } finally {
    rehearsalDb?.close(); snapshotDb?.close(); sourceDb?.close();
    rmSync(staging, { recursive: true, force: true });
  }
}

export function backupV4AwardJournal(sourcePath: string,
  destinationPath: string): Promise<V4AwardBackupResult> {
  return snapshotAwardJournal(sourcePath, destinationPath, true);
}

/** Only for a plaintext image already authenticated by the encrypted
 * wrapper. The restored journal remains unable to sign until a separately
 * preserved current witness is supplied and matched on sender startup. */
export function restoreAuthenticatedV4AwardJournalImage(sourcePath: string,
  destinationPath: string): Promise<V4AwardBackupResult> {
  return snapshotAwardJournal(sourcePath, destinationPath, false);
}
