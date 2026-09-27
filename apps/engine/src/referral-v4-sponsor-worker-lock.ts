import { AsyncLocalStorage } from "node:async_hooks";
import { chmodSync, lstatSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

/** Source-only single-host worker ownership. A held SQLite write transaction
 * excludes another process using this lock file. It is released by the OS on
 * process death; the sponsor journal separately halts on pending restart.
 * Production signer, sender, and absence workers must all require this same
 * lock before touching a sponsor key or broadcasting journaled bytes. */
export class V4SponsorWorkerLock {
  private static readonly operationContext = new AsyncLocalStorage<{
    lock: V4SponsorWorkerLock; active: boolean;
  }>();
  // Keep an acquired lock alive even if a caller forgets to retain its
  // handle. Otherwise DatabaseSync finalization could release the write lock
  // while the process is still allowed to sign or send.
  private static readonly active = new Set<V4SponsorWorkerLock>();
  readonly journalPath: string;
  readonly lockPath: string;
  private readonly db: DatabaseSync;
  private readonly journalIdentity: Readonly<{ dev: number; ino: number }>;
  private readonly lockIdentity: Readonly<{ dev: number; ino: number }>;
  private closed = false;
  private draining = false;
  private drainPromise: Promise<void> | null = null;
  private pendingOperations = 0;
  private tail: Promise<void> = Promise.resolve();

  private constructor(journalPath: string, lockPath: string, db: DatabaseSync,
    journalIdentity: Readonly<{ dev: number; ino: number }>,
    lockIdentity: Readonly<{ dev: number; ino: number }>) {
    this.journalPath = journalPath;
    this.lockPath = lockPath;
    this.db = db;
    this.journalIdentity = journalIdentity;
    this.lockIdentity = lockIdentity;
  }

  static acquire(journalPath: string): V4SponsorWorkerLock {
    if (!isAbsolute(journalPath)) {
      throw new Error("V4 sponsor worker requires an absolute journal path");
    }
    const directory = dirname(journalPath);
    const parent = lstatSync(directory);
    const journal = lstatSync(journalPath);
    if (!parent.isDirectory() || parent.isSymbolicLink() ||
        (parent.mode & 0o077) !== 0 ||
        !journal.isFile() || journal.isSymbolicLink() || journal.nlink !== 1 ||
        (journal.mode & 0o077) !== 0) {
      throw new Error("V4 sponsor worker requires a private regular journal and directory");
    }
    const canonicalDirectory = realpathSync(directory);
    const canonicalJournal = realpathSync(journalPath);
    if (canonicalJournal !== join(canonicalDirectory, basename(journalPath))) {
      throw new Error("V4 sponsor worker journal path is not canonical");
    }
    const lockPath = `${canonicalJournal}.worker-lock.sqlite`;
    let lockFile: ReturnType<typeof lstatSync> | null = null;
    try { lockFile = lstatSync(lockPath); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (lockFile && (!lockFile.isFile() || lockFile.isSymbolicLink() ||
        lockFile.nlink !== 1 ||
        lockFile.dev === journal.dev && lockFile.ino === journal.ino ||
        (lockFile.mode & 0o077) !== 0)) {
      throw new Error("V4 sponsor worker lock file must be owner-only and regular");
    }
    const db = new DatabaseSync(lockPath, { timeout: 0 });
    try {
      chmodSync(lockPath, 0o600);
      db.exec("PRAGMA journal_mode = DELETE; BEGIN IMMEDIATE;");
      const lockedFile = lstatSync(lockPath);
      if (!lockedFile.isFile() || lockedFile.isSymbolicLink() ||
          lockedFile.nlink !== 1 || (lockedFile.mode & 0o077) !== 0) {
        throw new Error("V4 sponsor worker lock file changed during acquisition");
      }
      const lock = new V4SponsorWorkerLock(canonicalJournal, lockPath, db,
        { dev: journal.dev, ino: journal.ino },
        { dev: lockedFile.dev, ino: lockedFile.ino });
      V4SponsorWorkerLock.active.add(lock);
      return lock;
    } catch {
      db.close();
      throw new Error("V4 sponsor worker is already active or lock is unavailable");
    }
  }

  assertHeld(journalPath: string): void {
    if (this.closed || realpathSync(journalPath) !== this.journalPath) {
      throw new Error("V4 sponsor worker does not own this journal");
    }
    const journal = lstatSync(this.journalPath);
    const lock = lstatSync(this.lockPath);
    if (!journal.isFile() || journal.isSymbolicLink() || journal.nlink !== 1 ||
        (journal.mode & 0o077) !== 0 ||
        journal.dev !== this.journalIdentity.dev ||
        journal.ino !== this.journalIdentity.ino ||
        !lock.isFile() || lock.isSymbolicLink() || lock.nlink !== 1 ||
        (lock.mode & 0o077) !== 0 ||
        lock.dev !== this.lockIdentity.dev || lock.ino !== this.lockIdentity.ino) {
      throw new Error("V4 sponsor worker journal or lock file changed while held");
    }
  }

  /** A held OS lock alone does not authorize a direct helper call: the caller
   * must be inside this lock's currently active serialized async action. */
  assertExclusive(journalPath: string): void {
    this.assertHeld(journalPath);
    const operation = V4SponsorWorkerLock.operationContext.getStore();
    if (operation?.lock !== this || !operation.active) {
      throw new Error("V4 sponsor worker requires an active exclusive operation");
    }
  }

  operationIdentity(journalPath: string): object {
    this.assertExclusive(journalPath);
    return V4SponsorWorkerLock.operationContext.getStore()!;
  }

  /** Hold this process's worker boundary for the entire asynchronous action.
   * The SQLite lock excludes other processes; this queue excludes overlapping
   * signer, sender, and absence actions within the owning process. */
  async runExclusive<T>(journalPath: string,
    action: () => Promise<T> | T): Promise<T> {
    this.assertHeld(journalPath);
    if (this.draining) {
      throw new Error("V4 sponsor worker is draining");
    }
    const current = V4SponsorWorkerLock.operationContext.getStore();
    if (current?.lock === this && current.active) {
      throw new Error("V4 sponsor worker cannot nest an exclusive operation");
    }
    if (this.pendingOperations >= 32) {
      throw new Error("V4 sponsor worker operation queue is full");
    }
    this.pendingOperations++;
    const previous = this.tail;
    let release!: () => void;
    this.tail = new Promise<void>((resolve) => { release = resolve; });
    await previous;
    try {
      this.assertHeld(journalPath);
      const operation = { lock: this, active: true };
      try {
        return await V4SponsorWorkerLock.operationContext.run(operation, action);
      } finally { operation.active = false; }
    } finally {
      this.pendingOperations--;
      release();
    }
  }

  close(): void {
    if (this.closed) return;
    if (this.pendingOperations !== 0) {
      throw new Error("V4 sponsor worker has active or queued operations");
    }
    this.closed = true;
    try { this.db.exec("ROLLBACK"); }
    finally {
      try { this.db.close(); }
      finally { V4SponsorWorkerLock.active.delete(this); }
    }
  }

  /** Reject new actions, finish every already accepted queue entry, then
   * release the process lock. A shutdown must not cut off a signed-byte send. */
  drainAndClose(): Promise<void> {
    if (this.drainPromise) return this.drainPromise;
    const current = V4SponsorWorkerLock.operationContext.getStore();
    if (current?.lock === this && current.active) {
      throw new Error("V4 sponsor worker cannot drain from an active operation");
    }
    this.draining = true;
    this.drainPromise = this.tail.then(() => { this.close(); });
    return this.drainPromise;
  }
}

/** Development fixtures may use in-memory journals. Every persistent
 * sponsor journal requires the process lock and its active async operation. */
export function requireV4SponsorExclusive(
  ledger: Readonly<{ journalPath: string | null }>,
  worker?: V4SponsorWorkerLock): object | null {
  if (!ledger.journalPath) return null;
  if (!worker) {
    throw new Error("V4 persistent sponsor action requires the serial worker");
  }
  return worker.operationIdentity(ledger.journalPath);
}
