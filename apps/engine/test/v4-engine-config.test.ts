import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync }
  from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { Keypair, PublicKey } from "@solana/web3.js";
import { DEVNET_PROGRAM_ID } from "../src/cluster.ts";
import { EngineStore } from "../src/store.ts";
import { V4SponsorLedger, V4_UNBOUND_CAMPAIGN }
  from "../src/referral-v4-sponsor-ledger.ts";
import { DEVNET_GENESIS_HASH } from "../src/cluster.ts";
import { assertExistingV4SponsorJournal, loadV4EngineConfig }
  from "../src/v4-engine-config.ts";

const idlPath = resolve(import.meta.dirname,
  "../../../review-candidates/v4-devnet-2026-09-27/crash_bankroll.devnet.json");

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "v4-engine-config-"));
  const path = join(directory, "private-config.json");
  const sponsor = Keypair.generate().publicKey.toBase58();
  const config = {
    programDataSha256: "a".repeat(64), idlPath,
    journalPath: join(directory, "journal.sqlite"),
    sponsorKeyPath: join(directory, "sponsor.json"), sponsor,
    campaignIdHash: "b".repeat(64), policyHash: "c".repeat(64),
    limits: { rollingDayPermanentLamports: "100000000",
      outstandingPlayBetRentLamports: "50000000",
      minimumWalletReserveLamports: "10000000",
      uniqueOwnersPerEpoch: 10, uniqueOwnersPerReferrerEpoch: 5,
      ownerActionsPerWindow: 3, referrerActionsPerWindow: 8,
      globalActionsPerWindow: 20, actionWindowMs: 60000,
      campaignPermanentLamports: "50000000" },
    cashoutReview: { minimumSponsorReserveLamports: "10000000",
      minimumRemainingSlots: "2", minimumRemainingBlockHeights: "20" },
  };
  const save = () => writeFileSync(path, JSON.stringify(config), { mode: 0o600 });
  save();
  return { directory, path, config, save, sponsor };
}

test("private V4 engine config derives one campaign budget from the reviewed IDL", () => {
  const f = fixture();
  try {
    const config = loadV4EngineConfig(f.path);
    assert.equal(config.sponsor, f.sponsor);
    assert.equal(config.idlBytes.length, 190_796);
    const escrow = PublicKey.findProgramAddressSync([
      Buffer.from("referral_escrow_v4"), Buffer.from(f.config.campaignIdHash, "hex"),
    ], new PublicKey(DEVNET_PROGRAM_ID))[0].toBase58();
    assert.deepEqual(Object.keys(config.limits.campaigns), [escrow]);
    assert.equal(config.limits.campaigns[escrow]?.permanentLamports, 50_000_000n);
    assert.equal(config.cashoutReview.minimumRemainingBlockHeights, 20n);
  } finally { rmSync(f.directory, { recursive: true, force: true }); }
});

test("private unbound budget is explicit and separate from the referral campaign", () => {
  const f = fixture();
  try {
    const limits = f.config.limits as Record<string, unknown>;
    limits.unboundCampaignPermanentLamports = "20000000";
    f.save();
    const config = loadV4EngineConfig(f.path);
    assert.equal(config.limits.campaigns[V4_UNBOUND_CAMPAIGN]?.permanentLamports,
      20_000_000n);
    assert.equal(Object.keys(config.limits.campaigns).length, 2);
    limits.unboundCampaignPermanentLamports = "100000001";
    f.save();
    assert.throws(() => loadV4EngineConfig(f.path),
      /campaign cap exceeds the global daily cap/);
    limits.unboundCampaignPermanentLamports = "0";
    f.save();
    assert.throws(() => loadV4EngineConfig(f.path),
      /unbound campaign cap is outside u64/);
    delete limits.unboundCampaignPermanentLamports;
    f.save();
    assert.equal(loadV4EngineConfig(f.path).limits.campaigns[V4_UNBOUND_CAMPAIGN],
      undefined);
  } finally { rmSync(f.directory, { recursive: true, force: true }); }
});

test("V4 engine config rejects public files, unreviewed IDL, and unknown policy", () => {
  const f = fixture();
  try {
    chmodSync(f.path, 0o644);
    assert.throws(() => loadV4EngineConfig(f.path), /owner-only/);
    chmodSync(f.path, 0o600);
    chmodSync(f.directory, 0o755);
    assert.throws(() => loadV4EngineConfig(f.path), /parent directory must be owner-only/);
    chmodSync(f.directory, 0o700);
    f.config.idlPath = join(f.directory, "wrong-idl.json");
    writeFileSync(f.config.idlPath, "{}", { mode: 0o600 });
    f.save();
    assert.throws(() => loadV4EngineConfig(f.path), /reviewed bytes/);
    f.config.idlPath = idlPath;
    (f.config as Record<string, unknown>).unreviewedFlag = true;
    f.save();
    assert.throws(() => loadV4EngineConfig(f.path), /reviewed schema/);
  } finally { rmSync(f.directory, { recursive: true, force: true }); }
});

test("V4 engine config rejects unsafe campaign and fee budgets", () => {
  const f = fixture();
  try {
    f.config.limits.campaignPermanentLamports = "100000001";
    f.save();
    assert.throws(() => loadV4EngineConfig(f.path), /campaign cap exceeds/);
    f.config.limits.campaignPermanentLamports = "50000000";
    f.config.cashoutReview.minimumRemainingBlockHeights = "19";
    f.save();
    assert.throws(() => loadV4EngineConfig(f.path), /outside u64/);
  } finally { rmSync(f.directory, { recursive: true, force: true }); }
});

test("V4 runtime startup refuses a missing or replaced sponsor journal", () => {
  const f = fixture();
  try {
    assert.throws(() => assertExistingV4SponsorJournal(f.config.journalPath),
      /existing sponsor journal is required/);
    writeFileSync(f.config.journalPath, "", { mode: 0o600 });
    assert.throws(() => assertExistingV4SponsorJournal(f.config.journalPath),
      /SQLite file/);
    rmSync(f.config.journalPath);
    const config = loadV4EngineConfig(f.path);
    const journal = new V4SponsorLedger(f.config.journalPath, {
      genesisHash: DEVNET_GENESIS_HASH, programId: DEVNET_PROGRAM_ID,
      programDataSha256: config.programDataSha256,
      sponsor: config.sponsor }, config.limits);
    assert.doesNotThrow(() => assertExistingV4SponsorJournal(
      f.config.journalPath), "read-only startup check must support WAL");
    journal.close();
    chmodSync(f.config.journalPath, 0o600);
    assert.doesNotThrow(() => assertExistingV4SponsorJournal(
      f.config.journalPath));
    chmodSync(f.config.journalPath, 0o644);
    assert.throws(() => assertExistingV4SponsorJournal(f.config.journalPath),
      /owner-only SQLite file/);
    chmodSync(f.config.journalPath, 0o600);
    const link = join(f.directory, "journal-link.sqlite");
    symlinkSync(f.config.journalPath, link);
    assert.throws(() => assertExistingV4SponsorJournal(link),
      /owner-only SQLite file/);
    const unrelatedPath = join(f.directory, "unrelated.sqlite");
    const unrelated = new DatabaseSync(unrelatedPath);
    unrelated.exec("CREATE TABLE unrelated (id INTEGER PRIMARY KEY)");
    unrelated.close();
    chmodSync(unrelatedPath, 0o600);
    assert.throws(() => assertExistingV4SponsorJournal(unrelatedPath),
      /no V4 binding/);
  } finally { rmSync(f.directory, { recursive: true, force: true }); }
});

test("V4 candidate startup rejects a missing journal and releases the operator lease", () => {
  const f = fixture();
  const databasePath = join(f.directory, "engine.sqlite");
  const operatorPath = join(f.directory, "operator.json");
  const key = randomBytes(32);
  try {
    const store = new EngineStore(databasePath, key);
    store.provisionChain(2);
    store.close();
    writeFileSync(operatorPath, JSON.stringify([...Keypair.generate().secretKey]),
      { mode: 0o600 });
    const child = spawnSync(process.execPath, ["--experimental-strip-types",
      resolve(import.meta.dirname, "../src/main-v4-candidate.ts")], {
      env: { ...process.env, ENGINE_DB_PATH: databasePath,
        ENGINE_SEED_KEY_HEX: key.toString("hex"),
        ENGINE_V4_CONFIG_PATH: f.path,
        ENGINE_OPERATOR_KEYPAIR: operatorPath,
        ENGINE_RPC_URL: "" },
      encoding: "utf8", timeout: 10_000,
    });
    assert.equal(child.status, 1);
    assert.match(child.stderr, /existing sponsor journal is required/);
    const reopened = new EngineStore(databasePath, key);
    try { assert.doesNotThrow(() => reopened.acquireLease(
      "operator", "next-process", 10_000)); }
    finally { reopened.close(); }
  } finally {
    key.fill(0);
    rmSync(f.directory, { recursive: true, force: true });
  }
});
