import assert from "node:assert/strict";
import { existsSync, mkdtempSync, lstatSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { Keypair, SystemProgram, Transaction } from "@solana/web3.js";
import { backupV4SponsorJournal } from "../src/referral-v4-sponsor-backup.ts";
import { V4SponsorLedger } from "../src/referral-v4-sponsor-ledger.ts";

const address = () => Keypair.generate().publicKey.toBase58();
const limits = {
  rollingDayPermanentLamports: 100_000n,
  outstandingPlayBetRentLamports: 100_000n,
  minimumWalletReserveLamports: 100n,
  uniqueOwnersPerEpoch: 10, uniqueOwnersPerReferrerEpoch: 10,
  ownerActionsPerWindow: 10, referrerActionsPerWindow: 10,
  globalActionsPerWindow: 10, actionWindowMs: 60_000,
  campaigns: { A: { permanentLamports: 100_000n } },
};

test("online sponsor backup includes WAL reservations and never overwrites a snapshot", async () => {
  const dir = mkdtempSync(join(tmpdir(), "v4-sponsor-backup-"));
  const source = join(dir, "journal.sqlite");
  const dest = join(dir, "snapshot.sqlite");
  const sponsor = Keypair.generate();
  const ledger = new V4SponsorLedger(source, {
    genesisHash: "devnet-fixture", programId: address(),
    programDataSha256: "a".repeat(64), sponsor: sponsor.publicKey.toBase58(),
  }, limits);
  try {
    const tx = new Transaction({ feePayer: sponsor.publicKey,
      recentBlockhash: address() });
    tx.add(SystemProgram.transfer({ fromPubkey: sponsor.publicKey,
      toPubkey: Keypair.generate().publicKey, lamports: 1 }));
    ledger.reserve({ campaign: "A", round: address(), owner: address(),
      referrer: address(), epochIndex: 1n, playBetAddress: address(),
      ownerVolumeAddress: address(), message: tx.serializeMessage(),
      lastValidBlockHeight: 200n, firstOwnerInEpoch: true,
      ownerRentLamports: 100n, playBetRentLamports: 200n,
      maximumFeeLamports: 10n, observedSponsorBalanceLamports: 100_000n,
      observedSlot: 100n, observedBlockHeight: 100n }, 1_000_000);
    const result = await backupV4SponsorJournal(source, dest);
    assert.equal(result.pendingIntents, 1);
    assert.equal(result.provenAbsences, 0);
    assert.equal(result.transcriptBlocks, 0);
    assert.match(result.sha256, /^[0-9a-f]{64}$/);
    assert.ok(result.bytes > 0);
    assert.equal(lstatSync(dest).mode & 0o077, 0);
    const copy = new DatabaseSync(dest, { readOnly: true });
    try {
      const row = copy.prepare("SELECT COUNT(*) AS count FROM v4_sponsor_intents")
        .get() as { count: number };
      assert.equal(row.count, 1, "committed WAL row belongs in the backup");
    } finally { copy.close(); }
    await assert.rejects(backupV4SponsorJournal(source, dest), /EEXIST/);
    const linked = join(dir, "journal-link.sqlite");
    symlinkSync(source, linked);
    await assert.rejects(backupV4SponsorJournal(linked, join(dir, "other.sqlite")),
      /owner-only regular source/);
    ledger.db.prepare("UPDATE v4_sponsor_intents SET status='proven_absent'").run();
    const incomplete = join(dir, "incomplete.sqlite");
    await assert.rejects(backupV4SponsorJournal(source, incomplete),
      /lacks complete absence transcript rows/);
    assert.equal(existsSync(incomplete), false,
      "an incomplete proof transcript must not be published as a backup");
  } finally {
    ledger.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
