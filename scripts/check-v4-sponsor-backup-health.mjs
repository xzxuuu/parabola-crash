/** Read-only local freshness check for the most recent V4 sponsor backup run.
 * It does not prove off-host custody or archival RPC coverage. */
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { matchesV4ArchiveDigest, V4_BACKUP_STATUS_FILE }
  from './run-v4-sponsor-backup-cycle.mjs';

const SHA256 = /^[0-9a-f]{64}$/;
const ARCHIVE_NAME = /^v4-sponsor-[0-9]{8}T[0-9]{6}\.[0-9]{3}Z-[0-9a-f]{16}\.pbe$/;
const result = (healthy, reason, ageSeconds = null) =>
  Object.freeze({ mode: 'v4-local-backup-health', sourceOnly: true,
    healthy, reason, ageSeconds });

export async function checkV4SponsorBackupHealth(directory, maxAgeSeconds,
  now = new Date()) {
  if (!isAbsolute(directory) || !Number.isSafeInteger(maxAgeSeconds) ||
      maxAgeSeconds < 1 || maxAgeSeconds > 604_800 ||
      Number.isNaN(now.getTime())) {
    throw new Error('V4 backup health inputs are invalid');
  }
  const parent = lstatSync(directory);
  if (!parent.isDirectory() || parent.isSymbolicLink() ||
      (parent.mode & 0o077) !== 0) {
    throw new Error('V4 backup health directory must be private');
  }
  const physicalDirectory = realpathSync(directory);
  try {
    lstatSync(join(physicalDirectory, '.v4-sponsor-backup-cycle.lock'));
    return result(false, 'run_or_stale_lock');
  } catch (error) {
    if (error?.code !== 'ENOENT') return result(false, 'lock_unavailable');
  }
  const statusPath = join(physicalDirectory, V4_BACKUP_STATUS_FILE);
  let record;
  try {
    const stat = lstatSync(statusPath);
    if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o077) !== 0 ||
        stat.size > 4096) return result(false, 'invalid_record');
    record = JSON.parse(readFileSync(statusPath, 'utf8'));
  } catch { return result(false, 'missing_or_invalid_record'); }
  if (record?.mode !== 'v4-local-backup-status' ||
      record.schemaVersion !== 1 ||
      !['running', 'healthy', 'failed'].includes(record.state)) {
    return result(false, 'invalid_record');
  }
  if (record.state !== 'healthy') return result(false, record.state);
  const started = Date.parse(record.startedAt);
  const finished = Date.parse(record.finishedAt);
  const ageSeconds = Math.floor((now.getTime() - finished) / 1000);
  if (!Number.isFinite(started) || !Number.isFinite(finished) ||
      started > finished || ageSeconds < 0) return result(false, 'invalid_record');
  if (ageSeconds > maxAgeSeconds) return result(false, 'stale', ageSeconds);
  const summary = record.summary;
  const archivePath = summary?.archivePath;
  if (summary?.mode !== 'v4-local-backup-cycle' ||
      summary.sourceOnly !== true || summary.healthy !== true ||
      summary.archivePresent !== true || summary.archiveDigestMatched !== true ||
      !SHA256.test(summary.encryptedSha256 ?? '') ||
      typeof archivePath !== 'string' || !isAbsolute(archivePath) ||
      dirname(archivePath) !== physicalDirectory ||
      !ARCHIVE_NAME.test(basename(archivePath))) {
    return result(false, 'invalid_record', ageSeconds);
  }
  if (!await matchesV4ArchiveDigest(archivePath, summary.encryptedSha256)) {
    return result(false, 'archive_missing_or_changed', ageSeconds);
  }
  return result(true, 'healthy', ageSeconds);
}

async function main() {
  const [directory, age, ...extra] = process.argv.slice(2);
  if (extra.length || !directory || !age || !/^[1-9][0-9]*$/.test(age)) {
    throw new Error('usage: node scripts/check-v4-sponsor-backup-health.mjs ABSOLUTE_ARCHIVE_DIRECTORY MAX_AGE_SECONDS');
  }
  const report = await checkV4SponsorBackupHealth(directory, Number(age));
  process.stdout.write(`${JSON.stringify(report)}\n`);
  if (!report.healthy) process.exitCode = 1;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch(() => {
    process.stderr.write('V4 local backup health unavailable; inspect private inputs\n');
    process.exitCode = 1;
  });
}
