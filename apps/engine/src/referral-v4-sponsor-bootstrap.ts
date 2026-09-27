import { randomBytes } from "node:crypto";
import { closeSync, constants, fsyncSync, linkSync, lstatSync, openSync,
  unlinkSync, writeSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { PublicKey, type Connection } from "@solana/web3.js";
import { DatabaseSync } from "node:sqlite";
import { DEVNET_GENESIS_HASH, DEVNET_PROGRAM_ID } from "./cluster.ts";
import { createSourceOnlyV4SponsorRuntime }
  from "./referral-v4-runtime.ts";
import { assertExistingV4SponsorJournal }
  from "./v4-engine-config.ts";

type RuntimeInput = Parameters<typeof createSourceOnlyV4SponsorRuntime>[0];
type FreshRpc = Pick<Connection, "getAccountInfo" | "getSignaturesForAddress">;
function exists(path: string): boolean {
  try { lstatSync(path); return true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}
function privateDirectory(path: string): void {
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.isSymbolicLink() ||
      (stat.mode & 0o077) !== 0) {
    throw new Error("V4 bootstrap requires an owner-only directory");
  }
}
function syncDirectory(path: string): void {
  const fd = openSync(path, "r");
  try { fsyncSync(fd); } finally { closeSync(fd); }
}
async function assertFreshSponsor(rpcs: RuntimeInput["providers"],
  sponsor: PublicKey): Promise<void> {
  const snapshots = await Promise.all(rpcs.map(async (rpc) => {
    const [account, signatures] = await Promise.all([
      rpc.getAccountInfo(sponsor, "finalized"),
      rpc.getSignaturesForAddress(sponsor, { limit: 1 }, "finalized"),
    ]);
    return { account, signatures };
  }));
  if (snapshots.some((view) => view.account !== null ||
      view.signatures.length !== 0)) {
    throw new Error("V4 bootstrap sponsor must be new and unfunded on both providers");
  }
}

/** First-time, source-only journal bootstrap for an unfunded sponsor key.
 * It never replaces an existing journal. A marker beside the sponsor key is
 * written before publication so loss of the journal cannot silently reset
 * that key's liabilities. A failed publication after the marker needs manual
 * inspection; the marker is deliberately not removed. */
export async function initializeSourceOnlyV4SponsorJournal(
  input: RuntimeInput & { providers: readonly [Connection & FreshRpc,
    Connection & FreshRpc] }): Promise<Readonly<{
      journalPath: string; markerPath: string; sponsor: string;
    }>> {
  const journalDirectory = dirname(input.journalPath);
  const markerPath = `${input.sponsorKeyPath}.v4-journal-initialized`;
  if (resolve(input.journalPath) === resolve(input.sponsorKeyPath) ||
      resolve(input.journalPath) === resolve(markerPath)) {
    throw new Error("V4 bootstrap journal, key, and marker paths must differ");
  }
  privateDirectory(journalDirectory);
  privateDirectory(dirname(markerPath));
  if ([input.journalPath, `${input.journalPath}-wal`,
       `${input.journalPath}-shm`,
       `${input.journalPath}.worker-lock.sqlite`, markerPath].some(exists)) {
    throw new Error("V4 sponsor bootstrap refuses an existing journal, lock, or marker");
  }
  const sponsor = new PublicKey(input.sponsor);
  await assertFreshSponsor(input.providers, sponsor);
  const stagePath = join(journalDirectory,
    `.${basename(input.journalPath)}.bootstrap-${randomBytes(12).toString("hex")}`);
  if (exists(stagePath)) throw new Error("V4 bootstrap staging path already exists");
  let published = false;
  try {
    const runtime = await createSourceOnlyV4SponsorRuntime({ ...input,
      journalPath: stagePath, recoveryMode: false });
    await runtime.shutdown();
    // Publish one self-contained SQLite file. The bootstrap has no active
    // worker after shutdown, so a busy checkpoint is a hard failure.
    const stageDb = new DatabaseSync(stagePath);
    try {
      const checkpoint = stageDb.prepare("PRAGMA wal_checkpoint(TRUNCATE)")
        .get() as { busy: number; log: number; checkpointed: number };
      const mode = stageDb.prepare("PRAGMA journal_mode=DELETE")
        .get() as { journal_mode: string };
      if (checkpoint.busy !== 0 ||
          checkpoint.log !== checkpoint.checkpointed ||
          mode.journal_mode.toLowerCase() !== "delete") {
        throw new Error("V4 bootstrap staging WAL checkpoint was incomplete");
      }
    } finally { stageDb.close(); }
    assertExistingV4SponsorJournal(stagePath);
    if (exists(`${stagePath}-wal`) || exists(`${stagePath}-shm`)) {
      throw new Error("V4 bootstrap staging journal still has WAL state");
    }
    await assertFreshSponsor(input.providers, sponsor);
    const marker = Buffer.from(JSON.stringify({ version: 1,
      genesisHash: DEVNET_GENESIS_HASH, programId: DEVNET_PROGRAM_ID,
      sponsor: input.sponsor, journal: basename(input.journalPath) }) + "\n");
    const fd = openSync(markerPath,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    try {
      let written = 0;
      while (written < marker.length) {
        const count = writeSync(fd, marker, written, marker.length - written);
        if (count <= 0) throw new Error("V4 bootstrap marker write failed");
        written += count;
      }
      fsyncSync(fd);
    }
    finally { closeSync(fd); marker.fill(0); }
    syncDirectory(dirname(markerPath));
    // Hard-link publication fails if another process created the target.
    // Remove the staging name so the live worker's nlink=1 check can pass.
    linkSync(stagePath, input.journalPath);
    unlinkSync(stagePath);
    syncDirectory(journalDirectory);
    const stageLock = `${stagePath}.worker-lock.sqlite`;
    if (exists(stageLock)) unlinkSync(stageLock);
    published = true;
    assertExistingV4SponsorJournal(input.journalPath);
    return Object.freeze({ journalPath: input.journalPath,
      markerPath, sponsor: input.sponsor });
  } finally {
    if (!published && !exists(markerPath)) {
      // Before marker publication, no signer route was served and no
      // transaction could be emitted. Staging can be discarded safely.
      for (const path of [stagePath, `${stagePath}-wal`, `${stagePath}-shm`,
        `${stagePath}.worker-lock.sqlite`]) {
        if (exists(path)) unlinkSync(path);
      }
    }
  }
}
