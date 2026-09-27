import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync,
  statSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Keypair } from "@solana/web3.js";
import { V4SponsorLedger, type V4SponsorLedgerLimits }
  from "../src/referral-v4-sponsor-ledger.ts";
import { createV4SponsorBackupKey, encryptV4SponsorJournalBackup,
  restoreV4SponsorJournalBackup }
  from "../src/referral-v4-sponsor-encrypted-backup.ts";

const identity = { genesisHash: Keypair.generate().publicKey.toBase58(),
  programId: Keypair.generate().publicKey.toBase58(),
  programDataSha256: "a".repeat(64),
  sponsor: Keypair.generate().publicKey.toBase58() };
const limits: V4SponsorLedgerLimits = {
  rollingDayPermanentLamports: 100_000n,
  outstandingPlayBetRentLamports: 100_000n,
  minimumWalletReserveLamports: 100n,
  uniqueOwnersPerEpoch: 10, uniqueOwnersPerReferrerEpoch: 10,
  ownerActionsPerWindow: 10, referrerActionsPerWindow: 10,
  globalActionsPerWindow: 10, actionWindowMs: 60_000,
  campaigns: { A: { permanentLamports: 100_000n } },
};

test("encrypted local backup restores a validated journal and refuses overwrite", async () => {
  const dir = mkdtempSync(join(tmpdir(), "v4-encrypted-backup-"));
  try {
    const journal = join(dir, "source.sqlite");
    const archive = join(dir, "archive.pbe");
    const restored = join(dir, "restored.sqlite");
    const key = join(dir, "key.bin");
    createV4SponsorBackupKey(key);
    assert.equal(statSync(key).mode & 0o077, 0);
    assert.equal(readFileSync(key).length, 32);
    assert.throws(() => createV4SponsorBackupKey(key), /EEXIST/);
    const ledger = new V4SponsorLedger(journal, identity, limits);
    ledger.close();
    const backed = await encryptV4SponsorJournalBackup(journal, archive, key);
    assert.match(backed.encryptedSha256, /^[0-9a-f]{64}$/);
    assert.ok(backed.encryptedBytes > 36);
    assert.equal(statSync(archive).mode & 0o077, 0);
    const bytes = readFileSync(archive);
    assert.equal(bytes.subarray(0, 8).toString(), "PBV4ENC1");
    assert.equal(bytes.includes(Buffer.from("SQLite format 3")), false);
    await assert.rejects(encryptV4SponsorJournalBackup(journal, archive, key), /EEXIST/);
    assert.deepEqual(readFileSync(archive), bytes);
    const result = await restoreV4SponsorJournalBackup(archive, restored, key);
    assert.equal(result.pendingIntents, 0);
    const reopened = new V4SponsorLedger(restored, identity, limits);
    assert.equal(reopened.snapshot().pendingIntentCount, 0);
    reopened.close();
    await assert.rejects(restoreV4SponsorJournalBackup(archive, restored, key), /EEXIST/);
    assert.ok(existsSync(restored));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("authentication failure, wrong key, and broad key permissions leave no restored journal", async () => {
  const dir = mkdtempSync(join(tmpdir(), "v4-encrypted-tamper-"));
  try {
    const journal = join(dir, "source.sqlite"), archive = join(dir, "archive.pbe");
    const key = join(dir, "key.bin"), wrongKey = join(dir, "wrong.bin");
    createV4SponsorBackupKey(key); createV4SponsorBackupKey(wrongKey);
    const ledger = new V4SponsorLedger(journal, identity, limits); ledger.close();
    await encryptV4SponsorJournalBackup(journal, archive, key);
    await assert.rejects(restoreV4SponsorJournalBackup(archive,
      join(dir, "wrong.sqlite"), wrongKey));
    assert.equal(existsSync(join(dir, "wrong.sqlite")), false);
    const tampered = join(dir, "tampered.pbe");
    copyFileSync(archive, tampered);
    chmodSync(tampered, 0o600);
    const bytes = readFileSync(tampered);
    bytes[25] ^= 1;
    writeFileSync(tampered, bytes);
    await assert.rejects(restoreV4SponsorJournalBackup(tampered,
      join(dir, "tampered.sqlite"), key));
    assert.equal(existsSync(join(dir, "tampered.sqlite")), false);
    chmodSync(key, 0o644);
    await assert.rejects(encryptV4SponsorJournalBackup(journal,
      join(dir, "broad.pbe"), key), /owner-only/);
    assert.equal(existsSync(join(dir, "broad.pbe")), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
