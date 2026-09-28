/** Offline, source-only award journal and independent witness checkpoint.
 * The award worker must be stopped while this holds its exclusive lock. */
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstatSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { encryptV4AwardJournalBackup, restoreV4AwardJournalBackup }
  from '../apps/engine/src/referral-v4-award-encrypted-backup.ts';
import { assertV4AwardWitness, v4AwardWitnessPath }
  from '../apps/engine/src/referral-v4-award-witness.ts';
import { encryptV4AwardWitnessCheckpoint,
  restoreV4AwardWitnessCheckpoint }
  from '../apps/engine/src/referral-v4-award-witness-backup.ts';
import { V4SponsorWorkerLock }
  from '../apps/engine/src/referral-v4-sponsor-worker-lock.ts';

function privateDirectory(path) {
  const item = lstatSync(path);
  if (!item.isDirectory() || item.isSymbolicLink() ||
      (item.mode & 0o077) !== 0) {
    throw new Error('V4 award cycle directory must be owner-only');
  }
  return realpathSync(path);
}
async function sha(path) {
  const digest = createHash('sha256');
  for await (const chunk of createReadStream(path)) digest.update(chunk);
  return digest.digest('hex');
}
export function checkedV4AwardJournalWitness(journalPath) {
  const db = new DatabaseSync(journalPath, { readOnly: true });
  try {
    const row = db.prepare('SELECT identity FROM award_meta WHERE id=1')
      .get();
    if (typeof row?.identity !== 'string') {
      throw new Error('V4 award cycle journal identity is missing');
    }
    const identity = JSON.parse(row.identity);
    return assertV4AwardWitness(journalPath, identity, db);
  } finally { db.close(); }
}

export async function runV4AwardLocalCycle(journalPath, archiveDirectory,
  witnessDirectory, keyPath, now = new Date(), nonce = randomBytes(8)) {
  if (![journalPath, archiveDirectory, witnessDirectory, keyPath]
    .every(isAbsolute) || Number.isNaN(now.getTime()) ||
      !(nonce instanceof Uint8Array) || nonce.length !== 8) {
    throw new Error('V4 award cycle inputs are invalid');
  }
  const journalInput = lstatSync(journalPath);
  if (!journalInput.isFile() || journalInput.isSymbolicLink() ||
      journalInput.nlink !== 1 || (journalInput.mode & 0o077) !== 0) {
    throw new Error('V4 award cycle journal must be private and canonical');
  }
  const journalDirectory = privateDirectory(dirname(journalPath));
  const journal = realpathSync(journalPath);
  if (journal !== join(journalDirectory, basename(journalPath))) {
    throw new Error('V4 award cycle journal path is not canonical');
  }
  const archives = privateDirectory(archiveDirectory);
  const witnesses = privateDirectory(witnessDirectory);
  if (archives === witnesses || archives === dirname(journal) ||
      witnesses === dirname(journal)) {
    throw new Error('V4 award cycle custody directories must differ');
  }
  const suffix = `${now.toISOString().replace(/[-:]/g, '')}-${Buffer.from(nonce)
    .toString('hex')}`;
  const archive = join(archives, `v4-award-${suffix}.pbe`);
  const checkpoint = join(witnesses, `v4-award-witness-${suffix}.wbe`);
  const lock = V4SponsorWorkerLock.acquire(journal);
  try {
    return await lock.runExclusive(journal, async () => {
      const before = checkedV4AwardJournalWitness(journal);
      const saved = await encryptV4AwardJournalBackup(journal, archive, keyPath);
      const witness = encryptV4AwardWitnessCheckpoint(journal,
        checkpoint, keyPath);
      const after = checkedV4AwardJournalWitness(journal);
      if (before.sequence !== after.sequence ||
          before.head_sha256 !== after.head_sha256 ||
          witness.plaintextSha256 !== await sha(v4AwardWitnessPath(journal))) {
        throw new Error('V4 award witness changed during backup cycle');
      }
      const drill = mkdtempSync(join(archives, '.v4-award-drill-'));
      try {
        const restored = join(drill, 'journal.sqlite');
        await restoreV4AwardJournalBackup(archive, restored, keyPath);
        const restoredWitnessSha = restoreV4AwardWitnessCheckpoint(checkpoint,
          v4AwardWitnessPath(restored), keyPath, witness.encryptedSha256);
        const replayed = checkedV4AwardJournalWitness(restored);
        if (replayed.sequence !== before.sequence ||
            replayed.head_sha256 !== before.head_sha256 ||
            restoredWitnessSha !== witness.plaintextSha256) {
          throw new Error('V4 award restored continuity differs');
        }
      } finally { rmSync(drill, { recursive: true, force: true }); }
      assert.equal(await sha(archive), saved.encryptedSha256);
      assert.equal(await sha(checkpoint), witness.encryptedSha256);
      return Object.freeze({ mode: 'v4-award-local-cycle', sourceOnly: true,
        healthy: true, archiveName: archive.slice(archives.length + 1),
        witnessName: checkpoint.slice(witnesses.length + 1),
        archiveSha256: saved.encryptedSha256,
        witnessSha256: witness.encryptedSha256,
        witnessSequence: before.sequence,
        witnessHeadSha256: before.head_sha256,
        pendingAttempts: saved.pendingAttempts,
        provenAbsences: saved.provenAbsences });
    });
  } finally { await lock.drainAndClose(); }
}

async function main() {
  const [journal, archives, witnesses, key, ...extra] = process.argv.slice(2);
  if (extra.length || !journal || !archives || !witnesses || !key) {
    throw new Error('usage: run-v4-award-local-cycle.mjs JOURNAL ARCHIVE_DIR WITNESS_DIR KEY');
  }
  const report = await runV4AwardLocalCycle(journal, archives, witnesses, key);
  process.stdout.write(`${JSON.stringify(report)}\n`);
}
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch(() => {
    process.stderr.write('V4 award local cycle unavailable; inspect private inputs\n');
    process.exitCode = 1;
  });
}
