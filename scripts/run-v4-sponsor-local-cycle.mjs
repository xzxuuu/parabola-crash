/** Source-only operational cycle for an existing V4 sponsor journal. It
 * snapshots, encrypts, restores to a throwaway path, and separately samples
 * archival retention. It never loads a sponsor signing key or sends a tx. */
import { spawn } from 'node:child_process';
import { lstatSync, mkdtempSync, rmSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { encryptV4SponsorJournalBackup, restoreV4SponsorJournalBackup }
  from '../apps/engine/src/referral-v4-sponsor-encrypted-backup.ts';

const [journalArg, archiveArg, keyArg, ...extra] = process.argv.slice(2);
if (extra.length || !journalArg || !archiveArg || !keyArg ||
    ![journalArg, archiveArg, keyArg].every(isAbsolute)) {
  process.stderr.write('usage: node --experimental-strip-types scripts/run-v4-sponsor-local-cycle.mjs ABSOLUTE_JOURNAL_PATH ABSOLUTE_NEW_ARCHIVE_PATH ABSOLUTE_KEY_PATH\n');
  process.exit(2);
}

const root = resolve(import.meta.dirname, '..');
const journal = resolve(journalArg);
const archive = resolve(archiveArg);
const key = resolve(keyArg);
const expectedPin = process.env.V4_SPONSOR_EXPECTED_PROGRAMDATA_SHA256?.toLowerCase();
if (journal === archive || journal === key || archive === key) {
  process.stderr.write('V4 local cycle requires three distinct paths\n');
  process.exit(2);
}
if (!/^[0-9a-f]{64}$/.test(expectedPin ?? '')) {
  process.stderr.write('V4 local cycle requires V4_SPONSOR_EXPECTED_PROGRAMDATA_SHA256\n');
  process.exit(2);
}

function checkedJournalPin() {
  const file = lstatSync(journal);
  if (!file.isFile() || file.isSymbolicLink() || (file.mode & 0o077) !== 0) {
    throw Error('journal file is not private');
  }
  const db = new DatabaseSync(journal, { readOnly: true });
  try {
    const row = db.prepare('SELECT settings FROM v4_sponsor_meta WHERE id=1')
      .get();
    const identity = JSON.parse(row?.settings ?? '{}').identity;
    if (identity?.programDataSha256 !== expectedPin) {
      throw Error('journal ProgramData pin differs');
    }
  } finally { db.close(); }
}

function monitorRetention() {
  return new Promise((resolveResult) => {
    const child = spawn(process.execPath, ['--experimental-strip-types',
      join(root, 'scripts/monitor-v4-sponsor-retention.mjs'), '--journal', journal],
    { cwd: root, stdio: ['ignore', 'pipe', 'ignore'],
      signal: AbortSignal.timeout(60_000) });
    let output = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      output += chunk;
      if (output.length > 32_768) child.kill();
    });
    child.on('error', () => resolveResult({ status: 'unavailable', exitCode: 3 }));
    child.on('close', (code) => {
      let report = null;
      try { report = JSON.parse(output); } catch { /* Fail closed. */ }
      if (!report || report.journalChecked !== true ||
          !['healthy', 'warning', 'blocked'].includes(report.status)) {
        resolveResult({ status: 'unavailable', exitCode: 3 });
      } else {
        resolveResult({ status: report.status,
          exitCode: code === 0 || code === 1 || code === 2 ? code : 3,
          minimumPendingMarginSlots: report.minimumPendingMarginSlots,
          legacyPendingCloseCount: report.legacyPendingCloseCount,
          reasons: report.reasons });
      }
    });
  });
}

function checkLiveProgram() {
  return new Promise((resolveResult) => {
    const child = spawn(process.execPath, [
      join(root, 'scripts/preflight-v4-sponsor-archive.mjs'), '--release'],
    { cwd: root, stdio: ['ignore', 'pipe', 'ignore'],
      signal: AbortSignal.timeout(60_000) });
    let output = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      output += chunk;
      if (output.length > 32_768) child.kill();
    });
    child.on('error', () => resolveResult({ matched: false }));
    child.on('close', (code) => {
      let report = null;
      try { report = JSON.parse(output); } catch { /* Fail closed. */ }
      resolveResult({ matched: code === 0 && report?.mode === '--release' &&
        report.programDataSha256 === expectedPin &&
        report.providerHostsDistinct === true });
    });
  });
}

async function main() {
  checkedJournalPin();
  // The archive name is chosen by the operator. The encryption utility
  // atomically publishes it and refuses to overwrite an existing archive.
  const retentionPromise = monitorRetention();
  const liveProgramPromise = checkLiveProgram();
  let backup = null;
  let restored = null;
  let backupFailed = false;
  let restoreFailed = false;
  try {
    backup = await encryptV4SponsorJournalBackup(journal, archive, key);
  } catch { backupFailed = true; }
  if (backup) {
    // A successful backup is not enough: immediately exercise authentication,
    // SQLite validation, and transcript replay without keeping plaintext.
    const archiveDirectory = resolve(archive, '..');
    const temporary = mkdtempSync(join(archiveDirectory, '.v4-restore-drill-'));
    try {
      restored = await restoreV4SponsorJournalBackup(archive,
        join(temporary, 'restored.sqlite'), key);
      if (restored.pendingIntents !== backup.pendingIntents ||
          restored.provenAbsences !== backup.provenAbsences ||
          restored.transcriptBlocks !== backup.transcriptBlocks ||
          restored.provenCloseAbsences !== backup.provenCloseAbsences ||
          restored.closeTranscriptBlocks !== backup.closeTranscriptBlocks ||
          restored.provenCashoutAbsences !== backup.provenCashoutAbsences ||
          restored.cashoutTranscriptBlocks !== backup.cashoutTranscriptBlocks) {
        throw Error('restored journal summary differs');
      }
    } catch { restoreFailed = true; }
    finally { rmSync(temporary, { recursive: true, force: true }); }
  }
  const retention = await retentionPromise;
  const liveProgram = await liveProgramPromise;
  const archivePresent = (() => { try { return lstatSync(archive).isFile(); }
    catch { return false; } })();
  const healthy = !backupFailed && !restoreFailed && backup && restored &&
    retention.status === 'healthy' && retention.exitCode === 0 &&
    liveProgram.matched;
  process.stdout.write(`${JSON.stringify({ mode: 'v4-local-operations-cycle',
    sourceOnly: true, archivePresentAfterAttempt: archivePresent,
    backupValidated: !!backup, restoreDrillPassed: !!restored && !restoreFailed,
    backup: backup ? { plaintextSha256: backup.sha256,
      encryptedSha256: backup.encryptedSha256,
      pendingIntents: backup.pendingIntents,
      provenAbsences: backup.provenAbsences,
      provenCloseAbsences: backup.provenCloseAbsences } : null,
    retention, liveProgramMatched: liveProgram.matched, healthy: !!healthy })}\n`);
  if (!healthy) process.exitCode = 1;
}

main().catch(() => {
  // Journal, filesystem, and provider errors may contain sensitive paths.
  process.stderr.write('V4 local operations cycle unavailable; inspect local inputs and logs\n');
  process.exitCode = 1;
});
