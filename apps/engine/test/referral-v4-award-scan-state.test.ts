import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { Keypair } from "@solana/web3.js";
import { bootstrapV4AwardJournal }
  from "../src/referral-v4-award-sender.ts";
import { V4AwardScanState }
  from "../src/referral-v4-award-scan-state.ts";

test("award historical scan cursor survives restart in its bound journal", () => {
  const directory = mkdtempSync(join(tmpdir(), "v4-award-scan-"));
  const path = join(directory, "award.sqlite");
  const identity = { programId: Keypair.generate().publicKey.toBase58(),
    genesisHash: "award-scan-test-genesis", programDataSha256: "a".repeat(64),
    idlSha256: "b".repeat(64),
    escrow: Keypair.generate().publicKey.toBase58(),
    payer: Keypair.generate().publicKey.toBase58() };
  try {
    bootstrapV4AwardJournal(path, identity);
    const first = new V4AwardScanState(path, identity);
    assert.equal(first.load(), 0n);
    first.save(900n);
    first.close();
    const resumed = new V4AwardScanState(path, identity);
    assert.equal(resumed.load(), 900n);
    assert.throws(() => resumed.save(-1n), /cursor is invalid/);
    resumed.save(1n << 64n);
    assert.equal(resumed.load(), 1n << 64n);
    resumed.close();
    assert.throws(() => new V4AwardScanState(path,
      { ...identity, payer: Keypair.generate().publicKey.toBase58() }),
    /journal identity differs/);
    const db = new DatabaseSync(path);
    try { db.exec("UPDATE award_scan_state SET cursor='0001' WHERE id=1"); }
    finally { db.close(); }
    assert.throws(() => new V4AwardScanState(path, identity),
      /cursor is invalid/);
    const absent = join(directory, "lost.sqlite");
    assert.throws(() => new V4AwardScanState(absent, identity));
    assert.equal(existsSync(absent), false);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
