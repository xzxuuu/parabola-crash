import assert from 'node:assert/strict';
import test from 'node:test';
import { newV4ArchivePath, summarizeV4Cycle }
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

test('scheduled V4 backup requires the complete checked cycle and preserves failure archive identity', () => {
  assert.deepEqual(summarizeV4Cycle(0, report, archive, true), {
    mode: 'v4-local-backup-cycle', sourceOnly: true, healthy: true,
    archivePresent: true, archivePath: archive,
    encryptedSha256: 'b'.repeat(64), retentionStatus: 'healthy',
  });
  const failed = summarizeV4Cycle(1, { ...report,
    healthy: false, retention: { status: 'blocked', exitCode: 1 } },
  archive, true);
  assert.equal(failed.healthy, false);
  assert.equal(failed.archivePath, archive,
    'a published encrypted archive remains discoverable after a later failure');
  assert.equal(summarizeV4Cycle(0, { ...report,
    backup: { ...report.backup, encryptedSha256: 'wrong' } },
  archive, true).healthy, false);
  assert.equal(summarizeV4Cycle(null, null, archive, false).archivePath, null);
});
