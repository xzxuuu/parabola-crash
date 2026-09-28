/** Durable scheduling hint for the award keeper's historical sweep. This
 * never authorizes a signature, changes an award, or replaces witness replay.
 * The caller must already own the award sender's exclusive worker lock. */
import { DatabaseSync } from "node:sqlite";
import { lstatSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import type { V4AwardSenderIdentity }
  from "./referral-v4-award-sender.ts";

const DECIMAL = /^(0|[1-9][0-9]*)$/;
const MAX_CURSOR = 1n << 64n; // One past the largest epoch is a completed sweep.
function parseCursor(value: unknown): bigint {
  if (typeof value !== "string" || !DECIMAL.test(value)) {
    throw new Error("V4 award scan cursor is invalid");
  }
  const cursor = BigInt(value);
  if (cursor > MAX_CURSOR) throw new Error("V4 award scan cursor is invalid");
  return cursor;
}

export class V4AwardScanState {
  private readonly db: DatabaseSync;
  private closed = false;
  constructor(journalPath: string, identity: V4AwardSenderIdentity) {
    if (!isAbsolute(journalPath)) {
      throw new Error("V4 award scan journal path must be absolute");
    }
    const parent = lstatSync(dirname(journalPath));
    const file = lstatSync(journalPath);
    if (!parent.isDirectory() || parent.isSymbolicLink() ||
        (parent.mode & 0o077) !== 0 || !file.isFile() ||
        file.isSymbolicLink() || file.nlink !== 1 ||
        (file.mode & 0o077) !== 0 || file.size < 100 ||
        realpathSync(journalPath) !== join(realpathSync(dirname(journalPath)),
          basename(journalPath))) {
      throw new Error("V4 award scan requires an existing private journal");
    }
    this.db = new DatabaseSync(journalPath, { timeout: 0 });
    try {
      this.db.exec("PRAGMA synchronous=FULL; BEGIN IMMEDIATE");
      const row = this.db.prepare("SELECT identity FROM award_meta WHERE id=1")
        .get() as { identity: string } | undefined;
      if (row?.identity !== JSON.stringify(identity)) {
        throw new Error("V4 award scan journal identity differs");
      }
      this.db.exec(`CREATE TABLE IF NOT EXISTS award_scan_state (
        id INTEGER PRIMARY KEY CHECK(id=1), cursor TEXT NOT NULL);`);
      this.db.prepare(`INSERT OR IGNORE INTO award_scan_state(id,cursor)
        VALUES(1,'0')`).run();
      const cursor = this.db.prepare("SELECT cursor FROM award_scan_state WHERE id=1")
        .get() as { cursor: unknown } | undefined;
      parseCursor(cursor?.cursor);
      this.db.exec("COMMIT");
    } catch (error) {
      try { this.db.exec("ROLLBACK"); } catch { /* No transaction began. */ }
      this.db.close();
      throw error;
    }
  }
  load(): bigint {
    if (this.closed) throw new Error("V4 award scan state is closed");
    const row = this.db.prepare("SELECT cursor FROM award_scan_state WHERE id=1")
      .get() as { cursor: unknown } | undefined;
    return parseCursor(row?.cursor);
  }
  save(value: bigint): void {
    if (this.closed) throw new Error("V4 award scan state is closed");
    if (value < 0n || value > MAX_CURSOR) {
      throw new Error("V4 award scan cursor is invalid");
    }
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const changed = this.db.prepare(`UPDATE award_scan_state SET cursor=?
        WHERE id=1`).run(value.toString());
      if (changed.changes !== 1) {
        throw new Error("V4 award scan state is missing");
      }
      this.db.exec("COMMIT");
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }
}
