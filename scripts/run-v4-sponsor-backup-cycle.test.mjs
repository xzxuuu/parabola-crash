import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { acquireV4BackupCycleLock, matchesV4ArchiveDigest,
  newV4ArchivePath, summarizeV4Cycle }
  from './run-v4-sponsor-backup-cycle.mjs';

const archive = '/private/v4/v4-sponsor-20260927T212000.000Z-0102030405060708.pbe';
const report = { mode: 'v4-local-operations-cycle', sourceOnly: true,
  archivePresentAfterAttempt: true, backupValidated: true,
  restoreDrillPassed: true, liveProgramMatched: true, healthy: true,
  backup: { plaintextSha256: 'a'.repeat(64),
    encryptedSha256: 'b'.repeat(64) },
  retention: { status: 'healthy', exitCode: 0 } };

test('scheduled V4 backup chooses a unique new archive name', () => {
  assert.equal(newV4ArchivePath('/private/v4',
    new Date('2026-09-27T21:20:00.000Z'),
    Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8])), archive);
  assert.throws(() => newV4ArchivePath('relative', new Date(),
    new Uint8Array(8)), /destination is invalid/);
});

test('scheduled V4 backup excludes overlapping runs and leaves a crash lock for review', () => {
  const directory = mkdtempSync(join(tmpdir(), 'v4-cycle-lock-'));
  const lock = join(directory, '.v4-sponsor-backup-cycle.lock');
  try {
    const release = acquireV4BackupCycleLock(directory, 1234,
      new Date('2026-09-27T21:20:00.000Z'));
    assert.deepEqual(JSON.parse(readFileSync(join(lock, 'owner.json'), 'utf8')),
      { pid: 1234, startedAt: '2026-09-27T21:20:00.000Z' });
    assert.throws(() => acquireV4BackupCycleLock(directory), /EEXIST/);
    const secondProcess = spawnSync(process.execPath, [
      new URL('./run-v4-sponsor-backup-cycle.mjs', import.meta.url).pathname,
      join(directory, 'missing.sqlite'), directory, join(directory, 'missing.key'),
    ], { encoding: 'utf8', timeout: 10_000 });
    assert.equal(secondProcess.status, 1);
    assert.equal(secondProcess.stdout, '', 'overlap must not start a child cycle');
    assert.equal(existsSync(lock), true);
    release();
    assert.equal(existsSync(lock), false);
    acquireV4BackupCycleLock(directory)();
    assert.equal(existsSync(lock), false);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('failed V4 backup child exits unhealthy and releases its cycle lock', () => {
  const directory = mkdtempSync(join(tmpdir(), 'v4-cycle-failure-'));
  try {
    const run = spawnSync(process.execPath, [
      new URL('./run-v4-sponsor-backup-cycle.mjs', import.meta.url).pathname,
      join(directory, 'missing.sqlite'), directory, join(directory, 'missing.key'),
    ], { encoding: 'utf8', timeout: 10_000 });
    assert.equal(run.status, 1);
    assert.equal(JSON.parse(run.stdout).healthy, false);
    assert.equal(JSON.parse(readFileSync(join(directory,
      '.v4-sponsor-backup-status.json'), 'utf8')).state, 'failed');
    assert.equal(existsSync(join(directory, '.v4-sponsor-backup-cycle.lock')), false);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('scheduled V4 backup detects an archive changed after publication', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'v4-cycle-digest-'));
  try {
    const path = join(directory, 'archive.pbe');
    const original = Buffer.from('authenticated archive');
    const hash = createHash('sha256').update(original).digest('hex');
    writeFileSync(path, original, { mode: 0o600 });
    assert.equal(await matchesV4ArchiveDigest(path, hash), true);
    writeFileSync(path, 'changed archive');
    assert.equal(await matchesV4ArchiveDigest(path, hash), false);
    assert.equal(await matchesV4ArchiveDigest(join(directory, 'missing'), hash), false);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('scheduled V4 backup requires the complete checked cycle and preserves failure archive identity', () => {
  assert.deepEqual(summarizeV4Cycle(0, report, archive, true, true), {
    mode: 'v4-local-backup-cycle', sourceOnly: true, healthy: true,
    archivePresent: true, archiveDigestMatched: true, archivePath: archive,
    encryptedSha256: 'b'.repeat(64), retentionStatus: 'healthy',
  });
  const failed = summarizeV4Cycle(1, { ...report,
    healthy: false, retention: { status: 'blocked', exitCode: 1 } },
  archive, true, true);
  assert.equal(failed.healthy, false);
  assert.equal(failed.archivePath, archive,
    'a published encrypted archive remains discoverable after a later failure');
  assert.equal(summarizeV4Cycle(0, { ...report,
    backup: { ...report.backup, encryptedSha256: 'wrong' } },
  archive, true, true).healthy, false);
  assert.equal(summarizeV4Cycle(0, report, archive, true, false).healthy, false,
    'an archive changed after creation cannot be reported healthy');
  assert.equal(summarizeV4Cycle(null, null, archive, false, false).archivePath, null);
});
