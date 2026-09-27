import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmodSync, linkSync, lstatSync, mkdtempSync, rmSync,
  symlinkSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Keypair } from "@solana/web3.js";
import { V4SponsorLedger } from "../src/referral-v4-sponsor-ledger.ts";
import { requireV4SponsorExclusive, V4SponsorWorkerLock }
  from "../src/referral-v4-sponsor-worker-lock.ts";

function journalAt(path: string): void {
  const key = () => Keypair.generate().publicKey.toBase58();
  const ledger = new V4SponsorLedger(path, {
    genesisHash: key(), programId: key(), sponsor: key(),
    programDataSha256: "a".repeat(64),
  }, {
    rollingDayPermanentLamports: 1_000n,
    outstandingPlayBetRentLamports: 1_000n,
    minimumWalletReserveLamports: 100n,
    uniqueOwnersPerEpoch: 2, uniqueOwnersPerReferrerEpoch: 2,
    ownerActionsPerWindow: 2, referrerActionsPerWindow: 2,
    globalActionsPerWindow: 2, actionWindowMs: 60_000,
    campaigns: { A: { permanentLamports: 1_000n } },
  });
  ledger.close();
}

test("one worker owns a private journal until release", () => {
  const directory = mkdtempSync(join(tmpdir(), "v4-worker-lock-"));
  try {
    const journal = join(directory, "sponsor.sqlite");
    journalAt(journal);
    const first = V4SponsorWorkerLock.acquire(journal);
    try {
      first.assertHeld(journal);
      assert.equal(lstatSync(first.lockPath).mode & 0o077, 0);
      assert.throws(() => V4SponsorWorkerLock.acquire(journal), /already active/);
    } finally { first.close(); }
    assert.throws(() => first.assertHeld(journal), /does not own/);
    unlinkSync(first.lockPath);
    symlinkSync(journal, first.lockPath);
    assert.throws(() => V4SponsorWorkerLock.acquire(journal), /lock file must be owner-only/);
    unlinkSync(first.lockPath);
    linkSync(journal, first.lockPath);
    assert.throws(() => V4SponsorWorkerLock.acquire(journal), /private regular journal/);
    unlinkSync(first.lockPath);
    V4SponsorWorkerLock.acquire(journal).close();
    const alias = `${journal}.worker-lock-alias`;
    symlinkSync(`${journal}.worker-lock.sqlite`, alias);
    assert.throws(() => V4SponsorWorkerLock.acquire(alias), /private regular journal/);
    chmodSync(directory, 0o755);
    assert.throws(() => V4SponsorWorkerLock.acquire(journal), /private regular journal/);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("a killed worker releases the SQLite lock for restart reconciliation", {
  timeout: 15_000,
}, async () => {
  const directory = mkdtempSync(join(tmpdir(), "v4-worker-crash-"));
  let child: ReturnType<typeof spawn> | null = null;
  try {
    const journal = join(directory, "sponsor.sqlite");
    journalAt(journal);
    const moduleUrl = new URL("../src/referral-v4-sponsor-worker-lock.ts", import.meta.url).href;
    const code = `import { V4SponsorWorkerLock } from ${JSON.stringify(moduleUrl)};
      V4SponsorWorkerLock.acquire(${JSON.stringify(journal)});
      process.stdout.write('held\\n'); setInterval(() => {}, 1000);`;
    child = spawn(process.execPath,
      ["--experimental-strip-types", "--input-type=module", "-e", code],
      { stdio: ["ignore", "pipe", "ignore"] });
    const marker = await Promise.race([
      once(child.stdout!, "data").then(([data]) => String(data)),
      once(child, "exit").then(() => { throw Error("worker exited before lock marker"); }),
    ]);
    assert.match(marker, /held/);
    assert.throws(() => V4SponsorWorkerLock.acquire(journal), /already active/);
    child.kill("SIGKILL");
    await once(child, "exit");
    V4SponsorWorkerLock.acquire(journal).close();
  } finally {
    if (child && child.exitCode === null) child.kill("SIGKILL");
    rmSync(directory, { recursive: true, force: true });
  }
});

test("asynchronous worker actions serialize and cannot release the process lock early", async () => {
  const directory = mkdtempSync(join(tmpdir(), "v4-worker-serial-"));
  try {
    const journal = join(directory, "sponsor.sqlite");
    journalAt(journal);
    const worker = V4SponsorWorkerLock.acquire(journal);
    const events: string[] = [];
    let finishFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => { finishFirst = resolve; });
    let firstStarted!: () => void;
    const started = new Promise<void>((resolve) => { firstStarted = resolve; });
    try {
      const first = worker.runExclusive(journal, async () => {
        events.push("first started");
        firstStarted();
        await firstGate;
        events.push("first finished");
      });
      await started;
      const second = worker.runExclusive(journal, () => {
        events.push("second started");
      });
      assert.throws(() => worker.close(), /active or queued/);
      assert.deepEqual(events, ["first started"]);
      finishFirst();
      await Promise.all([first, second]);
      assert.deepEqual(events,
        ["first started", "first finished", "second started"]);
      await assert.rejects(worker.runExclusive(journal, () => {
        throw Error("operation failed");
      }), /operation failed/);
      await worker.runExclusive(journal, () => { events.push("after failure"); });
      assert.equal(events.at(-1), "after failure");
      await worker.runExclusive(journal, async () => {
        await assert.rejects(worker.runExclusive(journal, () => {}),
          /cannot nest an exclusive operation/);
      });
    } finally { worker.close(); }
    const reopened = V4SponsorWorkerLock.acquire(journal);
    try {
      await assert.rejects(reopened.runExclusive(
        reopened.lockPath, () => {}), /does not own/);
    } finally { reopened.close(); }
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("worker shutdown drains accepted actions and rejects new ones", async () => {
  const directory = mkdtempSync(join(tmpdir(), "v4-worker-drain-"));
  try {
    const journal = join(directory, "sponsor.sqlite");
    journalAt(journal);
    const worker = V4SponsorWorkerLock.acquire(journal);
    const events: string[] = [];
    let release!: () => void;
    let started!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const firstStarted = new Promise<void>((resolve) => { started = resolve; });
    const first = worker.runExclusive(journal, async () => {
      events.push("first started");
      started();
      assert.throws(() => worker.drainAndClose(), /cannot drain from an active operation/);
      await gate;
      events.push("first finished");
    });
    await firstStarted;
    const second = worker.runExclusive(journal, () => { events.push("second finished"); });
    const shutdown = worker.drainAndClose();
    assert.equal(worker.drainAndClose(), shutdown);
    await assert.rejects(worker.runExclusive(journal, () => {}), /is draining/);
    assert.throws(() => V4SponsorWorkerLock.acquire(journal), /already active/);
    release();
    await Promise.all([first, second, shutdown]);
    assert.deepEqual(events, ["first started", "first finished", "second finished"]);
    V4SponsorWorkerLock.acquire(journal).close();
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("worker detects a replaced lock file before another action", async () => {
  const directory = mkdtempSync(join(tmpdir(), "v4-worker-replace-"));
  try {
    const journal = join(directory, "sponsor.sqlite");
    journalAt(journal);
    const worker = V4SponsorWorkerLock.acquire(journal);
    try {
      unlinkSync(worker.lockPath);
      assert.throws(() => worker.assertHeld(journal), /ENOENT/);
      await assert.rejects(worker.runExclusive(journal, () => {}), /ENOENT/);
    } finally { worker.close(); }
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("a held lock alone and an inherited finished async context cannot authorize helpers", async () => {
  const directory = mkdtempSync(join(tmpdir(), "v4-worker-context-"));
  try {
    const journal = join(directory, "sponsor.sqlite");
    journalAt(journal);
    const worker = V4SponsorWorkerLock.acquire(journal);
    try {
      assert.throws(() => requireV4SponsorExclusive({ journalPath: journal }, worker),
        /active exclusive operation/);
      const delayed = new Promise<void>((resolve, reject) => {
        void worker.runExclusive(journal, () => {
          requireV4SponsorExclusive({ journalPath: journal }, worker);
          assert.throws(() => requireV4SponsorExclusive({ journalPath: journal }),
            /requires the serial worker/);
          setImmediate(() => {
            try {
              assert.throws(() => requireV4SponsorExclusive(
                { journalPath: journal }, worker), /active exclusive operation/);
              resolve();
            } catch (error) { reject(error); }
          });
        }).catch(reject);
      });
      await delayed;
    } finally { worker.close(); }
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
