/** One source-only local operations run, suitable for an external scheduler.
 * It chooses a new encrypted archive path, then delegates all backup,
 * restore, retention, and live-code checks to the checked local cycle. */
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { closeSync, createReadStream, fsyncSync, lstatSync, mkdirSync,
  openSync, realpathSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const root = resolve(import.meta.dirname, '..');
const SHA256 = /^[0-9a-f]{64}$/;
export const V4_BACKUP_STATUS_FILE = '.v4-sponsor-backup-status.json';

export function newV4ArchivePath(directory, now = new Date(), random = randomBytes(8)) {
  if (!isAbsolute(directory) || Number.isNaN(now.getTime()) ||
      !(random instanceof Uint8Array) || random.length !== 8) {
    throw new Error('V4 backup destination is invalid');
  }
  const timestamp = now.toISOString().replace(/[-:]/g, '');
  return join(directory, `v4-sponsor-${timestamp}-${Buffer.from(random).toString('hex')}.pbe`);
}

export async function matchesV4ArchiveDigest(path, expectedSha256) {
  if (!SHA256.test(expectedSha256 ?? '')) return false;
  try {
    if (!lstatSync(path).isFile()) return false;
    const digest = createHash('sha256');
    for await (const chunk of createReadStream(path)) digest.update(chunk);
    return digest.digest('hex') === expectedSha256;
  } catch { return false; }
}

/** A crashed run leaves its lock behind for operator inspection. Removing it
 * automatically could let a second process overlap a still-running backup. */
export function acquireV4BackupCycleLock(directory, pid = process.pid,
  startedAt = new Date()) {
  if (!isAbsolute(directory) || !Number.isSafeInteger(pid) || pid <= 0 ||
      Number.isNaN(startedAt.getTime())) {
    throw new Error('V4 backup lock inputs are invalid');
  }
  const lock = join(directory, '.v4-sponsor-backup-cycle.lock');
  mkdirSync(lock, { mode: 0o700 });
  const marker = join(lock, 'owner.json');
  try {
    writeFileSync(marker, `${JSON.stringify({ pid,
      startedAt: startedAt.toISOString() })}\n`, { flag: 'wx', mode: 0o600 });
  } catch (error) {
    rmdirSync(lock);
    throw error;
  }
  return () => { unlinkSync(marker); rmdirSync(lock); };
}

export function writeV4BackupCycleStatus(directory, record) {
  if (!isAbsolute(directory) || record?.mode !== 'v4-local-backup-status' ||
      record.schemaVersion !== 1 ||
      !['running', 'healthy', 'failed'].includes(record.state)) {
    throw new Error('V4 backup status is invalid');
  }
  const temporary = join(directory, `.v4-backup-status-${randomBytes(8).toString('hex')}.tmp`);
  const destination = join(directory, V4_BACKUP_STATUS_FILE);
  try {
    writeFileSync(temporary, `${JSON.stringify(record)}\n`,
      { flag: 'wx', mode: 0o600 });
    const file = openSync(temporary, 'r');
    try { fsyncSync(file); } finally { closeSync(file); }
    renameSync(temporary, destination);
    const parent = openSync(directory, 'r');
    try { fsyncSync(parent); } finally { closeSync(parent); }
  } catch (error) {
    try { unlinkSync(temporary); } catch { /* The rename may already have succeeded. */ }
    throw error;
  }
}

export function summarizeV4Cycle(code, report, archivePath, archivePresent,
  archiveDigestMatched) {
  const valid = report?.mode === 'v4-local-operations-cycle' &&
    report.sourceOnly === true && typeof archivePresent === 'boolean' &&
    typeof archiveDigestMatched === 'boolean' &&
    report.archivePresentAfterAttempt === archivePresent &&
    (report.backup === null ||
      (SHA256.test(report.backup?.plaintextSha256) &&
        SHA256.test(report.backup?.encryptedSha256)));
  const healthy = valid && code === 0 && report.healthy === true &&
    report.backupValidated === true && report.restoreDrillPassed === true &&
    report.retention?.status === 'healthy' &&
    report.retention?.exitCode === 0 &&
    report.liveProgramMatched === true && archivePresent &&
    archiveDigestMatched;
  return Object.freeze({ mode: 'v4-local-backup-cycle', sourceOnly: true,
    healthy: !!healthy, archivePresent, archiveDigestMatched,
    archivePath: archivePresent ? archivePath : null,
    encryptedSha256: valid ? report.backup?.encryptedSha256 ?? null : null,
    retentionStatus: valid ? report.retention?.status ?? 'unavailable' : 'unavailable' });
}

async function main() {
  const [journal, directory, key, ...extra] = process.argv.slice(2);
  if (extra.length || !journal || !directory || !key ||
      ![journal, directory, key].every(isAbsolute)) {
    throw new Error('usage: node scripts/run-v4-sponsor-backup-cycle.mjs ABSOLUTE_JOURNAL ABSOLUTE_ARCHIVE_DIRECTORY ABSOLUTE_KEY');
  }
  const parent = lstatSync(directory);
  if (!parent.isDirectory() || parent.isSymbolicLink() ||
      (parent.mode & 0o077) !== 0) {
    throw new Error('V4 backup archive directory must be private');
  }
  const physicalDirectory = realpathSync(directory);
  const releaseLock = acquireV4BackupCycleLock(physicalDirectory);
  try {
    const startedAt = new Date().toISOString();
    writeV4BackupCycleStatus(physicalDirectory, { mode: 'v4-local-backup-status',
      schemaVersion: 1, state: 'running', startedAt, finishedAt: null,
      summary: null });
    // macOS exposes /var through /private/var. Use the physical directory for
    // archive publication while still refusing a symlink as the final input.
    const archivePath = newV4ArchivePath(physicalDirectory);
    const result = await new Promise((done) => {
      const child = spawn(process.execPath, ['--experimental-strip-types',
        join(root, 'scripts/run-v4-sponsor-local-cycle.mjs'), journal,
        archivePath, key], { cwd: root, stdio: ['ignore', 'pipe', 'ignore'],
        signal: AbortSignal.timeout(180_000) });
      let output = '';
      let childFailed = false;
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        output += chunk;
        if (output.length > 32_768) child.kill();
      });
      // A timeout emits an error before the child closes. Hold the lock until
      // close so another cycle cannot start while that child still runs.
      child.on('error', () => { childFailed = true; });
      child.on('close', (code) => done({ code: childFailed ? null : code, output }));
    });
    let report = null;
    try { report = JSON.parse(result.output); } catch { /* Fail closed. */ }
    let archivePresent = false;
    try { archivePresent = lstatSync(archivePath).isFile(); }
    catch { /* No archive was published. */ }
    const archiveDigestMatched = archivePresent &&
      await matchesV4ArchiveDigest(archivePath, report?.backup?.encryptedSha256);
    const summary = summarizeV4Cycle(result.code, report,
      archivePath, archivePresent, archiveDigestMatched);
    writeV4BackupCycleStatus(physicalDirectory, { mode: 'v4-local-backup-status',
      schemaVersion: 1, state: summary.healthy ? 'healthy' : 'failed',
      startedAt, finishedAt: new Date().toISOString(), summary });
    process.stdout.write(`${JSON.stringify(summary)}\n`);
    if (!summary.healthy) process.exitCode = 1;
  } finally { releaseLock(); }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch(() => {
    // Filesystem, RPC, and subprocess errors may contain private paths or URLs.
    process.stderr.write('V4 local backup cycle unavailable; inspect private inputs\n');
    process.exitCode = 1;
  });
}
