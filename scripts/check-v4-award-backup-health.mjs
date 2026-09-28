/** Source-nonmutating local award-backup check. A healthy result requires the latest
 * encrypted pair to restore and match the current complete signature witness.
 * This says nothing about independent off-host custody. */
import { lstatSync, mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { restoreV4AwardJournalBackup }
  from '../apps/engine/src/referral-v4-award-encrypted-backup.ts';
import { restoreV4AwardWitnessCheckpoint }
  from '../apps/engine/src/referral-v4-award-witness-backup.ts';
import { v4AwardWitnessPath }
  from '../apps/engine/src/referral-v4-award-witness.ts';
import { checkedV4AwardJournalWitness }
  from './run-v4-award-local-cycle.mjs';

const ARCHIVE = /^v4-award-(\d{8}T\d{6}\.\d{3}Z-[0-9a-f]{16})\.pbe$/;
const WITNESS = /^v4-award-witness-(\d{8}T\d{6}\.\d{3}Z-[0-9a-f]{16})\.wbe$/;
const result = (healthy, reason, ageSeconds = null) =>
  Object.freeze({ mode: 'v4-award-local-backup-health', sourceOnly: true,
    healthy, reason, ageSeconds });

function privateDirectory(path) {
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.isSymbolicLink() ||
      (stat.mode & 0o077) !== 0) {
    throw new Error('V4 award backup health directory must be owner-only');
  }
  return realpathSync(path);
}
function timestamp(suffix) {
  const stamp = suffix.slice(0, 20);
  const iso = `${stamp.slice(0, 4)}-${stamp.slice(4, 6)}-${stamp.slice(6, 8)}` +
    `T${stamp.slice(9, 11)}:${stamp.slice(11, 13)}:${stamp.slice(13, 15)}` +
    `${stamp.slice(15, 19)}Z`;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) && new Date(ms).toISOString() === iso ? ms : NaN;
}

export async function checkV4AwardBackupHealth(journalPath, archiveDirectory,
  witnessDirectory, keyPath, maxAgeSeconds, now = new Date()) {
  if (![journalPath, archiveDirectory, witnessDirectory, keyPath]
    .every(isAbsolute) || !Number.isSafeInteger(maxAgeSeconds) ||
      maxAgeSeconds < 1 || maxAgeSeconds > 604_800 ||
      Number.isNaN(now.getTime())) {
    throw new Error('V4 award backup health inputs are invalid');
  }
  const archives = privateDirectory(archiveDirectory);
  const witnesses = privateDirectory(witnessDirectory);
  const journalDirectory = privateDirectory(dirname(journalPath));
  const journal = realpathSync(journalPath);
  const journalStat = lstatSync(journalPath);
  if (!journalStat.isFile() || journalStat.isSymbolicLink() ||
      journalStat.nlink !== 1 || (journalStat.mode & 0o077) !== 0 ||
      journal !== join(journalDirectory, basename(journalPath))) {
    throw new Error('V4 award backup health journal must be private and canonical');
  }
  if (archives === witnesses || archives === journalDirectory ||
      witnesses === journalDirectory) {
    throw new Error('V4 award backup health custody directories must differ');
  }
  const archiveNames = readdirSync(archives).map((name) => ARCHIVE.exec(name))
    .filter(Boolean).map((match) => match[1]);
  const witnessNames = readdirSync(witnesses).map((name) => WITNESS.exec(name))
    .filter(Boolean).map((match) => match[1]);
  const latest = [...archiveNames, ...witnessNames].sort().at(-1);
  if (!latest) return result(false, 'missing_pair');
  if (!archiveNames.includes(latest) || !witnessNames.includes(latest)) {
    return result(false, 'incomplete_pair');
  }
  const created = timestamp(latest);
  const ageSeconds = Math.floor((now.getTime() - created) / 1000);
  if (!Number.isFinite(created) || ageSeconds < 0) {
    return result(false, 'invalid_timestamp');
  }
  if (ageSeconds > maxAgeSeconds) return result(false, 'stale', ageSeconds);
  try {
    const source = checkedV4AwardJournalWitness(journal);
    const drill = mkdtempSync(join(archives, '.v4-award-health-'));
    try {
      const restored = join(drill, 'journal.sqlite');
      await restoreV4AwardJournalBackup(join(archives,
        `v4-award-${latest}.pbe`), restored, keyPath);
      restoreV4AwardWitnessCheckpoint(join(witnesses,
        `v4-award-witness-${latest}.wbe`), v4AwardWitnessPath(restored), keyPath);
      const backup = checkedV4AwardJournalWitness(restored);
      const current = checkedV4AwardJournalWitness(journal);
      if (current.sequence !== source.sequence ||
          current.head_sha256 !== source.head_sha256 ||
          backup.sequence !== current.sequence ||
          backup.head_sha256 !== current.head_sha256) {
        return result(false, 'source_ahead_or_changed', ageSeconds);
      }
      return result(true, 'healthy', ageSeconds);
    } finally { rmSync(drill, { recursive: true, force: true }); }
  } catch {
    return result(false, 'restore_or_source_unavailable', ageSeconds);
  }
}

async function main() {
  const [journal, archives, witnesses, key, age, ...extra] = process.argv.slice(2);
  if (extra.length || !journal || !archives || !witnesses || !key ||
      !/^[1-9][0-9]*$/.test(age ?? '')) {
    throw new Error('usage: check-v4-award-backup-health.mjs JOURNAL ARCHIVE_DIR WITNESS_DIR KEY MAX_AGE_SECONDS');
  }
  const report = await checkV4AwardBackupHealth(journal, archives,
    witnesses, key, Number(age));
  process.stdout.write(`${JSON.stringify(report)}\n`);
  if (!report.healthy) process.exitCode = 1;
}
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch(() => {
    process.stderr.write('V4 award backup health unavailable; inspect private inputs\n');
    process.exitCode = 1;
  });
}
