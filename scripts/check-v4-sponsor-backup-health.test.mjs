import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkV4SponsorBackupHealth }
  from './check-v4-sponsor-backup-health.mjs';
import { acquireV4BackupCycleLock, newV4ArchivePath,
  writeV4BackupCycleStatus }
  from './run-v4-sponsor-backup-cycle.mjs';

const finished = new Date('2026-09-28T10:00:00.000Z');

function fixture(directory, state = 'healthy') {
  const archivePath = newV4ArchivePath(realpathSync(directory), finished,
    Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8]));
  const contents = Buffer.from('encrypted test fixture');
  writeFileSync(archivePath, contents, { mode: 0o600 });
  const encryptedSha256 = createHash('sha256').update(contents).digest('hex');
  writeV4BackupCycleStatus(directory, { mode: 'v4-local-backup-status',
    schemaVersion: 1, state,
    startedAt: '2026-09-28T09:59:00.000Z', finishedAt: finished.toISOString(),
    summary: { mode: 'v4-local-backup-cycle', sourceOnly: true,
      healthy: state === 'healthy', archivePresent: true,
      archiveDigestMatched: true, archivePath, encryptedSha256 } });
  return archivePath;
}

test('V4 backup health requires a recent successful cycle and the same archive bytes', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'v4-backup-health-'));
  try {
    const archivePath = fixture(directory);
    assert.deepEqual(await checkV4SponsorBackupHealth(directory, 3600,
      new Date('2026-09-28T10:30:00.000Z')), {
      mode: 'v4-local-backup-health', sourceOnly: true,
      healthy: true, reason: 'healthy', ageSeconds: 1800 });
    const release = acquireV4BackupCycleLock(realpathSync(directory));
    try {
      assert.equal((await checkV4SponsorBackupHealth(directory, 3600,
        new Date('2026-09-28T10:30:00.000Z'))).reason, 'run_or_stale_lock');
    } finally { release(); }
    assert.equal((await checkV4SponsorBackupHealth(directory, 3600,
      new Date('2026-09-28T11:00:01.000Z'))).reason, 'stale');
    writeFileSync(archivePath, 'changed archive');
    assert.equal((await checkV4SponsorBackupHealth(directory, 3600,
      new Date('2026-09-28T10:30:00.000Z'))).reason,
    'archive_missing_or_changed');
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('V4 backup health rejects unfinished and failed runs', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'v4-backup-health-state-'));
  try {
    assert.equal((await checkV4SponsorBackupHealth(directory, 3600, finished)).healthy,
      false, 'a missing status cannot imply a healthy run');
    fixture(directory, 'running');
    assert.equal((await checkV4SponsorBackupHealth(directory, 3600, finished)).reason,
      'running');
    fixture(directory, 'failed');
    assert.equal((await checkV4SponsorBackupHealth(directory, 3600, finished)).reason,
      'failed');
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('V4 backup health rejects an archive path outside its private directory', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'v4-backup-health-path-'));
  try {
    fixture(directory);
    writeV4BackupCycleStatus(directory, { mode: 'v4-local-backup-status',
      schemaVersion: 1, state: 'healthy',
      startedAt: '2026-09-28T09:59:00.000Z', finishedAt: finished.toISOString(),
      summary: { mode: 'v4-local-backup-cycle', sourceOnly: true,
        healthy: true, archivePresent: true, archiveDigestMatched: true,
        archivePath: '/tmp/elsewhere.pbe', encryptedSha256: 'a'.repeat(64) } });
    assert.equal((await checkV4SponsorBackupHealth(directory, 3600, finished)).reason,
      'invalid_record');
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('V4 backup health CLI exposes a nonzero status for an absent cycle', () => {
  const directory = mkdtempSync(join(tmpdir(), 'v4-backup-health-cli-'));
  try {
    const run = spawnSync(process.execPath, [
      fileURLToPath(new URL('./check-v4-sponsor-backup-health.mjs', import.meta.url)),
      directory, '7200'], { encoding: 'utf8', timeout: 10_000 });
    assert.equal(run.status, 1);
    assert.deepEqual(JSON.parse(run.stdout), {
      mode: 'v4-local-backup-health', sourceOnly: true, healthy: false,
      reason: 'missing_or_invalid_record', ageSeconds: null });
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
