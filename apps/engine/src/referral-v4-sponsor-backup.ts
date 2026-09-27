import { createHash } from "node:crypto";
import { copyFileSync, createReadStream, lstatSync, mkdtempSync,
  realpathSync, rmSync, statSync, chmodSync, linkSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { auditDurableV4SponsorAbsenceTranscript }
  from "./referral-v4-sponsor-absence.ts";
import { auditDurableV4SponsorCloseAbsenceTranscript }
  from "./referral-v4-sponsor-close-absence.ts";
import { auditDurableV4SponsorCashoutAbsenceTranscript }
  from "./referral-v4-sponsor-cashout-absence.ts";
import { V4SponsorLedger, type V4SponsorLedgerIdentity,
  type V4SponsorLedgerLimits } from "./referral-v4-sponsor-ledger.ts";

/** Source-only, local snapshot utility. It does not authorize recovery, sign,
 * send, or import the live V2 engine. Move the resulting file to an encrypted
 * off-host store under a separate operational procedure. */
export type V4SponsorBackupResult = Readonly<{
  sha256: string; bytes: number; pendingIntents: number;
  provenAbsences: number; transcriptBlocks: number;
  provenCloseAbsences: number; closeTranscriptBlocks: number;
  provenCashoutAbsences: number; cashoutTranscriptBlocks: number;
}>;

function checkedFile(path: string): void {
  const entry = lstatSync(path);
  if (!entry.isFile() || entry.isSymbolicLink() || (entry.mode & 0o077) !== 0) {
    throw new Error("V4 sponsor backup requires an owner-only regular source file");
  }
}

function inspect(db: DatabaseSync): Omit<V4SponsorBackupResult, "sha256" | "bytes"> {
  const check = db.prepare("PRAGMA quick_check").all() as Array<{ quick_check: string }>;
  if (check.length !== 1 || check[0]?.quick_check !== "ok") {
    throw new Error("V4 sponsor backup failed SQLite integrity check");
  }
  const meta = db.prepare("SELECT COUNT(*) AS count FROM v4_sponsor_meta").get() as {
    count: number };
  if (meta.count !== 1) throw new Error("V4 sponsor backup has no unique journal identity");
  const pending = db.prepare(`SELECT COUNT(*) AS count FROM v4_sponsor_intents
    WHERE status IN ('reserved_unsigned','signed')`).get() as { count: number };
  const pendingClose = db.prepare(`SELECT COUNT(*) AS count FROM v4_sponsor_close_intents
    WHERE status IN ('reserved_unsigned','signed')`).get() as { count: number };
  const pendingCashout = db.prepare(`SELECT COUNT(*) AS count FROM v4_sponsor_cashout_intents
    WHERE status IN ('reserved_unsigned','signed')`).get() as { count: number };
  const absent = db.prepare(`SELECT COUNT(*) AS count FROM v4_sponsor_intents
    WHERE status='proven_absent'`).get() as { count: number };
  const hasTranscriptTables = (db.prepare(`SELECT COUNT(*) AS count FROM sqlite_master
    WHERE type='table' AND name IN ('v4_sponsor_absence_transcripts',
      'v4_sponsor_absence_transcript_blocks')`).get() as { count: number }).count;
  if (hasTranscriptTables !== 0 && hasTranscriptTables !== 2) {
    throw new Error("V4 sponsor backup has partial absence transcript schema");
  }
  const headers = hasTranscriptTables === 2
    ? db.prepare(`SELECT COUNT(*) AS count,
        COALESCE(SUM(block_count),0) AS blocks FROM v4_sponsor_absence_transcripts`)
      .get() as { count: number; blocks: number }
    : { count: 0, blocks: 0 };
  const blocks = hasTranscriptTables === 2
    ? db.prepare(`SELECT COUNT(*) AS count
        FROM v4_sponsor_absence_transcript_blocks`).get() as { count: number }
    : { count: 0 };
  const invalid = hasTranscriptTables === 2
    ? db.prepare(`SELECT COUNT(*) AS count
    FROM v4_sponsor_absence_transcripts AS t
    LEFT JOIN v4_sponsor_intents AS i ON i.intent_key=t.intent_key
    WHERE i.status IS NULL OR i.status!='proven_absent' OR t.block_count<2 OR
      t.block_count!=(SELECT COUNT(*) FROM v4_sponsor_absence_transcript_blocks AS b
        WHERE b.intent_key=t.intent_key)`).get() as { count: number }
    : { count: 0 };
  if (headers.count !== absent.count || headers.blocks !== blocks.count ||
      invalid.count !== 0) {
    throw new Error("V4 sponsor backup lacks complete absence transcript rows");
  }
  const closeAbsent = (db.prepare(`SELECT COUNT(*) AS count FROM v4_sponsor_close_intents
    WHERE status='proven_absent'`).get() as { count: number }).count;
  const closeTables = (db.prepare(`SELECT COUNT(*) AS count FROM sqlite_master
    WHERE type='table' AND name IN ('v4_sponsor_close_absence_transcripts',
      'v4_sponsor_close_absence_blocks')`).get() as { count: number }).count;
  if (closeTables !== 0 && closeTables !== 2) {
    throw new Error("V4 sponsor backup has partial close absence schema");
  }
  const closeHeaders = closeTables === 2
    ? db.prepare(`SELECT COUNT(*) AS count, COALESCE(SUM(block_count),0) AS blocks
      FROM v4_sponsor_close_absence_transcripts`).get() as { count: number; blocks: number }
    : { count: 0, blocks: 0 };
  const closeBlocks = closeTables === 2
    ? (db.prepare("SELECT COUNT(*) AS count FROM v4_sponsor_close_absence_blocks")
      .get() as { count: number }).count : 0;
  const invalidClose = closeTables === 2
    ? (db.prepare(`SELECT COUNT(*) AS count
      FROM v4_sponsor_close_absence_transcripts AS t
      LEFT JOIN v4_sponsor_close_intents AS c ON c.close_key=t.close_key
      WHERE c.status IS NULL OR c.status!='proven_absent' OR t.block_count<2 OR
        t.block_count!=(SELECT COUNT(*) FROM v4_sponsor_close_absence_blocks AS b
          WHERE b.close_key=t.close_key)`).get() as { count: number }).count : 0;
  if (closeHeaders.count !== closeAbsent || closeHeaders.blocks !== closeBlocks ||
      invalidClose !== 0) {
    throw new Error("V4 sponsor backup lacks complete close absence transcript rows");
  }
  const cashoutAbsent = (db.prepare(`SELECT COUNT(*) AS count FROM v4_sponsor_cashout_intents
    WHERE status='proven_absent'`).get() as { count: number }).count;
  const cashoutTables = (db.prepare(`SELECT COUNT(*) AS count FROM sqlite_master
    WHERE type='table' AND name IN ('v4_sponsor_cashout_absence_transcripts',
      'v4_sponsor_cashout_absence_blocks')`).get() as { count: number }).count;
  if (cashoutTables !== 0 && cashoutTables !== 2) {
    throw new Error("V4 sponsor backup has partial cashout absence schema");
  }
  const cashoutHeaders = cashoutTables === 2
    ? db.prepare(`SELECT COUNT(*) AS count, COALESCE(SUM(block_count),0) AS blocks
      FROM v4_sponsor_cashout_absence_transcripts`).get() as { count: number; blocks: number }
    : { count: 0, blocks: 0 };
  const cashoutBlocks = cashoutTables === 2
    ? (db.prepare("SELECT COUNT(*) AS count FROM v4_sponsor_cashout_absence_blocks")
      .get() as { count: number }).count : 0;
  const invalidCashout = cashoutTables === 2
    ? (db.prepare(`SELECT COUNT(*) AS count
      FROM v4_sponsor_cashout_absence_transcripts AS t
      LEFT JOIN v4_sponsor_cashout_intents AS c ON c.cashout_key=t.cashout_key
      WHERE c.status IS NULL OR c.status!='proven_absent' OR t.block_count<2 OR
        t.block_count!=(SELECT COUNT(*) FROM v4_sponsor_cashout_absence_blocks AS b
          WHERE b.cashout_key=t.cashout_key)`).get() as { count: number }).count : 0;
  if (cashoutHeaders.count !== cashoutAbsent ||
      cashoutHeaders.blocks !== cashoutBlocks || invalidCashout !== 0) {
    throw new Error("V4 sponsor backup lacks complete cashout absence transcript rows");
  }
  return { pendingIntents: pending.count + pendingClose.count + pendingCashout.count,
    provenAbsences: absent.count, transcriptBlocks: blocks.count,
    provenCloseAbsences: closeAbsent, closeTranscriptBlocks: closeBlocks,
    provenCashoutAbsences: cashoutAbsent, cashoutTranscriptBlocks: cashoutBlocks };
}

function replayOnThrowawayCopy(stagedFile: string, staging: string,
  savedSettings: string): void {
  const parsed = JSON.parse(savedSettings) as {
    identity: V4SponsorLedgerIdentity;
    limits: Omit<V4SponsorLedgerLimits,
      "rollingDayPermanentLamports" | "outstandingPlayBetRentLamports" |
      "minimumWalletReserveLamports" | "campaigns"> & {
        rollingDayPermanentLamports: string;
        outstandingPlayBetRentLamports: string;
        minimumWalletReserveLamports: string;
        campaigns: Array<[string, string]>;
      };
  };
  if (!parsed || !parsed.identity || !parsed.limits ||
      !Array.isArray(parsed.limits.campaigns)) {
    throw new Error("V4 sponsor backup has invalid saved policy");
  }
  const limits: V4SponsorLedgerLimits = {
    ...parsed.limits,
    rollingDayPermanentLamports: BigInt(parsed.limits.rollingDayPermanentLamports),
    outstandingPlayBetRentLamports: BigInt(parsed.limits.outstandingPlayBetRentLamports),
    minimumWalletReserveLamports: BigInt(parsed.limits.minimumWalletReserveLamports),
    campaigns: Object.fromEntries(parsed.limits.campaigns.map(([id, value]) =>
      [id, { permanentLamports: BigInt(value) }])),
  };
  const validationFile = join(staging, "validation.sqlite");
  copyFileSync(stagedFile, validationFile);
  chmodSync(validationFile, 0o600);
  const ledger = new V4SponsorLedger(validationFile, parsed.identity, limits);
  try {
    const absences = ledger.db.prepare(`SELECT intent_key FROM v4_sponsor_intents
      WHERE status='proven_absent' ORDER BY intent_key`)
      .all() as Array<{ intent_key: string }>;
    for (const row of absences) {
      auditDurableV4SponsorAbsenceTranscript(ledger, row.intent_key);
    }
    const closeAbsences = ledger.db.prepare(`SELECT close_key FROM v4_sponsor_close_intents
      WHERE status='proven_absent' ORDER BY close_key`)
      .all() as Array<{ close_key: string }>;
    for (const row of closeAbsences) {
      auditDurableV4SponsorCloseAbsenceTranscript(ledger, row.close_key);
    }
    const cashoutAbsences = ledger.db.prepare(`SELECT cashout_key
      FROM v4_sponsor_cashout_intents WHERE status='proven_absent'
      ORDER BY cashout_key`).all() as Array<{ cashout_key: string }>;
    for (const row of cashoutAbsences) {
      auditDurableV4SponsorCashoutAbsenceTranscript(ledger, row.cashout_key);
    }
  } finally { ledger.close(); }
}

/** SQLite online backup includes committed WAL pages. Stage in a private
 * directory, verify the snapshot, then hard-link it into the requested path
 * without ever replacing an existing backup. */
export async function backupV4SponsorJournal(sourcePath: string,
  destinationPath: string): Promise<V4SponsorBackupResult> {
  const sourceInput = resolve(sourcePath);
  checkedFile(sourceInput);
  const source = realpathSync(sourceInput);
  const requestedDestination = resolve(destinationPath);
  const parent = realpathSync(dirname(requestedDestination));
  const destination = join(parent, basename(requestedDestination));
  if (source === destination) throw new Error("V4 sponsor backup source and destination are equal");
  const staging = mkdtempSync(join(parent, ".v4-sponsor-backup-"));
  const stagedFile = join(staging, "journal.sqlite");
  let sourceDb: DatabaseSync | undefined;
  let backupDb: DatabaseSync | undefined;
  try {
    sourceDb = new DatabaseSync(source, { readOnly: true });
    await backup(sourceDb, stagedFile, { rate: 1_000 });
    sourceDb.close();
    sourceDb = undefined;
    chmodSync(stagedFile, 0o600);
    checkedFile(stagedFile);
    backupDb = new DatabaseSync(stagedFile, { readOnly: true });
    const summary = inspect(backupDb);
    const savedSettings = (backupDb.prepare("SELECT settings FROM v4_sponsor_meta WHERE id=1")
      .get() as { settings: string }).settings;
    backupDb.close();
    backupDb = undefined;
    replayOnThrowawayCopy(stagedFile, staging, savedSettings);
    const bytes = statSync(stagedFile).size;
    const digest = createHash("sha256");
    for await (const chunk of createReadStream(stagedFile)) digest.update(chunk);
    const sha256 = digest.digest("hex");
    // link(2) is atomic and fails with EEXIST; rename(2) would overwrite.
    linkSync(stagedFile, destination);
    return Object.freeze({ sha256, bytes, ...summary });
  } finally {
    backupDb?.close();
    sourceDb?.close();
    rmSync(staging, { recursive: true, force: true });
  }
}
