import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync,
  statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { Keypair, PublicKey, Transaction, TransactionInstruction }
  from '@solana/web3.js';
import { bootstrapV4AwardJournal } from '../apps/engine/src/referral-v4-award-sender.ts';
import { createV4AwardBackupKey }
  from '../apps/engine/src/referral-v4-award-encrypted-backup.ts';
import { restoreV4AwardWitnessCheckpoint }
  from '../apps/engine/src/referral-v4-award-witness-backup.ts';
import { V4SponsorWorkerLock }
  from '../apps/engine/src/referral-v4-sponsor-worker-lock.ts';
import { v4AwardWitnessPath }
  from '../apps/engine/src/referral-v4-award-witness.ts';
import { advanceV4AwardWitness }
  from '../apps/engine/src/referral-v4-award-witness.ts';
import { base58 } from '../apps/engine/src/referral-v4-sponsor-absence.ts';
import { runV4AwardLocalCycle } from './run-v4-award-local-cycle.mjs';
import { checkV4AwardBackupHealth }
  from './check-v4-award-backup-health.mjs';

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'parabola-award-cycle-'));
  const directory = (name) => {
    const path = join(root, name);
    mkdirSync(path, { mode: 0o700 });
    return path;
  };
  const journalDirectory = directory('journal');
  const archiveDirectory = directory('archives');
  const witnessDirectory = directory('witnesses');
  const keyDirectory = directory('keys');
  const journal = join(journalDirectory, 'award.sqlite');
  const key = join(keyDirectory, 'award-backup.key');
  const payer = Keypair.generate();
  const program = Keypair.generate().publicKey;
  const escrow = Keypair.generate().publicKey;
  const identity = {
    programId: program.toBase58(),
    genesisHash: 'award-local-cycle-test',
    programDataSha256: 'a'.repeat(64), idlSha256: 'b'.repeat(64),
    escrow: escrow.toBase58(), payer: payer.publicKey.toBase58(),
  };
  bootstrapV4AwardJournal(journal, identity);
  createV4AwardBackupKey(key);
  const addPending = () => {
    const index = Buffer.alloc(8);
    const epoch = PublicKey.findProgramAddressSync([
      Buffer.from('referral_epoch_v4'), escrow.toBuffer(), index,
    ], program)[0];
    const data = Buffer.concat([createHash('sha256')
      .update('global:publish_referral_epoch_v4').digest().subarray(0, 8),
    index, Buffer.from([1, 0, 0, 0, 0, 0, 0, 0])]);
    const tx = new Transaction({ feePayer: payer.publicKey,
      recentBlockhash: Keypair.generate().publicKey.toBase58() });
    tx.add(new TransactionInstruction({ programId: program,
      keys: [escrow, epoch].map((pubkey) => ({ pubkey, isSigner: false,
        isWritable: true })), data }));
    tx.sign(payer);
    const bytes = tx.serialize();
    assert.ok(tx.signature);
    const row = { signature: base58(tx.signature), epoch_index: '0',
      action_kind: 'publish', owner: null, referrer: null,
      expected_pool: '1', signed_transaction: bytes,
      signed_sha256: createHash('sha256').update(bytes).digest('hex'),
      last_valid_block_height: 600, observed_slot: 300,
      finalized_floor_slot: 300, finalized_floor_height: 399,
      finalized_floor_hash: Keypair.generate().publicKey.toBase58(),
      created_at: Date.now() };
    const db = new DatabaseSync(journal);
    try {
      advanceV4AwardWitness(journal, identity, db, row);
      db.prepare(`INSERT INTO award_attempts(signature,epoch_index,
        action_kind,owner,referrer,expected_pool,status,signed_transaction,
        signed_sha256,last_valid_block_height,observed_slot,
        finalized_floor_slot,finalized_floor_height,finalized_floor_hash,
        created_at) VALUES(?,?,?,?,?,?,'pending',?,?,?,?,?,?,?,?)`).run(
        row.signature, row.epoch_index, row.action_kind, row.owner,
        row.referrer, row.expected_pool, bytes, row.signed_sha256,
        row.last_valid_block_height, row.observed_slot,
        row.finalized_floor_slot, row.finalized_floor_height,
        row.finalized_floor_hash, row.created_at);
    } finally { db.close(); }
  };
  return { root, journal, archiveDirectory, witnessDirectory, key,
    addPending, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

test('award local cycle restores journal with separately encrypted witness',
  async () => {
    const f = fixture();
    try {
      f.addPending();
      const report = await runV4AwardLocalCycle(f.journal,
        f.archiveDirectory, f.witnessDirectory, f.key,
        new Date('2026-09-28T12:00:00.000Z'),
        Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8]));
      assert.equal(report.healthy, true);
      assert.equal(report.witnessSequence, 1);
      assert.equal(report.pendingAttempts, 1);
      const health = () => checkV4AwardBackupHealth(f.journal,
        f.archiveDirectory, f.witnessDirectory, f.key, 3600,
        new Date('2026-09-28T12:00:10.000Z'));
      assert.deepEqual(await health(), {
        mode: 'v4-award-local-backup-health', sourceOnly: true,
        healthy: true, reason: 'healthy', ageSeconds: 10 });
      const incomplete = join(f.archiveDirectory,
        'v4-award-20260928T120005.000Z-1111111111111111.pbe');
      writeFileSync(incomplete, 'partial pair', { mode: 0o600 });
      assert.equal((await health()).reason, 'incomplete_pair');
      rmSync(incomplete);
      assert.equal((await checkV4AwardBackupHealth(f.journal,
        f.archiveDirectory, f.witnessDirectory, f.key, 3600,
        new Date('2026-09-28T13:00:01.000Z'))).reason, 'stale');
      const archive = join(f.archiveDirectory, report.archiveName);
      const witness = join(f.witnessDirectory, report.witnessName);
      const archiveBytes = readFileSync(archive);
      const witnessBytes = readFileSync(witness);
      await assert.rejects(runV4AwardLocalCycle(f.journal,
        f.archiveDirectory, f.witnessDirectory, f.key,
        new Date('2026-09-28T12:00:00.000Z'),
        Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8])), /EEXIST/);
      assert.deepEqual(readFileSync(archive), archiveBytes);
      assert.deepEqual(readFileSync(witness), witnessBytes);
      assert.equal(statSync(archive).mode & 0o077, 0);
      assert.equal(statSync(witness).mode & 0o077, 0);
      assert.notEqual(readFileSync(archive).subarray(0, 8).toString(),
        readFileSync(witness).subarray(0, 8).toString());
      const restored = join(f.witnessDirectory, 'restored.json');
      assert.match(restoreV4AwardWitnessCheckpoint(witness, restored,
        f.key, report.witnessSha256), /^[0-9a-f]{64}$/);
      assert.throws(() => restoreV4AwardWitnessCheckpoint(witness, restored,
        f.key, report.witnessSha256), /EEXIST/);
      const changed = Buffer.from(readFileSync(witness));
      changed[changed.length - 1] ^= 1;
      const damaged = join(f.witnessDirectory, 'damaged.wbe');
      writeFileSync(damaged, changed, { mode: 0o600 });
      assert.throws(() => restoreV4AwardWitnessCheckpoint(damaged,
        join(f.witnessDirectory, 'unsafe.json'), f.key,
        report.witnessSha256), /malformed or changed/);
      assert.throws(() => restoreV4AwardWitnessCheckpoint(damaged,
        join(f.witnessDirectory, 'unauthenticated.json'), f.key));
      const wrongKey = join(f.root, 'keys', 'wrong.key');
      createV4AwardBackupKey(wrongKey);
      assert.throws(() => restoreV4AwardWitnessCheckpoint(witness,
        join(f.witnessDirectory, 'wrong-key.json'), wrongKey));
      const db = new DatabaseSync(f.journal);
      try { db.exec("UPDATE award_attempts SET status='finalized_success'"); }
      finally { db.close(); }
      f.addPending();
      assert.equal((await health()).reason, 'source_ahead_or_changed');
      writeFileSync(witness, damaged, { mode: 0o600 });
      assert.equal((await health()).reason, 'restore_or_source_unavailable');
    } finally { f.cleanup(); }
  });

test('award local cycle excludes a concurrent award signer', async () => {
  const f = fixture();
  const lock = V4SponsorWorkerLock.acquire(f.journal);
  try {
    await assert.rejects(runV4AwardLocalCycle(f.journal,
      f.archiveDirectory, f.witnessDirectory, f.key),
    /already active or lock is unavailable/);
  } finally { lock.close(); f.cleanup(); }
});

test('award local cycle refuses a lost witness before publishing an archive',
  async () => {
    const f = fixture();
    try {
      rmSync(v4AwardWitnessPath(f.journal));
      await assert.rejects(runV4AwardLocalCycle(f.journal,
        f.archiveDirectory, f.witnessDirectory, f.key));
      assert.deepEqual(readdirSync(f.archiveDirectory), []);
      assert.deepEqual(readdirSync(f.witnessDirectory), []);
      assert.equal((await checkV4AwardBackupHealth(f.journal,
        f.archiveDirectory, f.witnessDirectory, f.key, 3600)).reason,
      'missing_pair');
    } finally { f.cleanup(); }
  });
