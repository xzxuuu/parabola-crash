import { createHash, randomBytes } from "node:crypto";
import { closeSync, fsyncSync, linkSync, lstatSync, openSync,
  readFileSync, realpathSync, renameSync, rmSync, writeSync }
  from "node:fs";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { V4AwardSenderIdentity, V4AwardSignedRow }
  from "./referral-v4-award-sender.ts";

export type V4AwardWitnessRecord = Readonly<Omit<V4AwardSignedRow,
  "signed_transaction"> & {
  signed_transaction_base64: string;
  created_at: number;
}>;
type Witness = {
  version: 1; identity_sha256: string; sequence: number;
  head_sha256: string; latest: V4AwardWitnessRecord | null;
};
const sha = (value: string | Uint8Array) => createHash("sha256")
  .update(value).digest("hex");
const SHA = /^[0-9a-f]{64}$/;
const PREFIX = "PARABOLA_REFERRAL_V4_AWARD_WITNESS_V1\n";
const seed = (identity: V4AwardSenderIdentity) =>
  sha(PREFIX + sha(JSON.stringify(identity)));
export const v4AwardWitnessPath = (journalPath: string) =>
  `${journalPath}.signature-witness.json`;

function privateFile(path: string): void {
  const parent = lstatSync(dirname(path));
  const file = lstatSync(path);
  if (!parent.isDirectory() || parent.isSymbolicLink() ||
      (parent.mode & 0o077) !== 0 || !file.isFile() ||
      file.isSymbolicLink() || file.nlink !== 1 ||
      (file.mode & 0o077) !== 0 ||
      realpathSync(path) !== join(realpathSync(dirname(path)), basename(path))) {
    throw new Error("V4 award witness must be an owner-only regular file");
  }
}
function readWitness(path: string, identity: V4AwardSenderIdentity): Witness {
  privateFile(path);
  const bytes = readFileSync(path);
  if (bytes.length > 16 * 1024) {
    throw new Error("V4 award witness exceeds its size bound");
  }
  let value: Witness;
  try { value = JSON.parse(bytes.toString("utf8")) as Witness; }
  catch { throw new Error("V4 award witness JSON is invalid"); }
  if (!value || value.version !== 1 ||
      value.identity_sha256 !== sha(JSON.stringify(identity)) ||
      !Number.isSafeInteger(value.sequence) || value.sequence < 0 ||
      !SHA.test(value.head_sha256) ||
      (value.sequence === 0) !== (value.latest === null)) {
    throw new Error("V4 award witness identity or sequence differs");
  }
  return value;
}
function recordFromRow(row: V4AwardSignedRow & { created_at: number }):
  V4AwardWitnessRecord {
  return {
    signature: row.signature, epoch_index: row.epoch_index,
    action_kind: row.action_kind, owner: row.owner,
    referrer: row.referrer, expected_pool: row.expected_pool,
    signed_transaction_base64: Buffer.from(row.signed_transaction)
      .toString("base64"),
    signed_sha256: row.signed_sha256,
    last_valid_block_height: row.last_valid_block_height,
    observed_slot: row.observed_slot,
    finalized_floor_slot: row.finalized_floor_slot,
    finalized_floor_height: row.finalized_floor_height,
    finalized_floor_hash: row.finalized_floor_hash,
    created_at: row.created_at,
  };
}
function canonicalRecord(row: V4AwardWitnessRecord): string {
  return JSON.stringify(row);
}
function nextHead(previous: string, record: V4AwardWitnessRecord): string {
  return sha(`${previous}\n${canonicalRecord(record)}`);
}
function journalRows(db: DatabaseSync): Array<V4AwardSignedRow & {
  created_at: number }> {
  return db.prepare(`SELECT signature,epoch_index,action_kind,owner,
    referrer,expected_pool,signed_transaction,signed_sha256,
    last_valid_block_height,observed_slot,finalized_floor_slot,
    finalized_floor_height,finalized_floor_hash,created_at
    FROM award_attempts ORDER BY rowid`).all() as Array<
      V4AwardSignedRow & { created_at: number }>;
}
function journalHead(rows: Array<V4AwardSignedRow & { created_at: number }>,
  identity: V4AwardSenderIdentity): { head: string;
    latest: V4AwardWitnessRecord | null } {
  let head = seed(identity);
  let latest: V4AwardWitnessRecord | null = null;
  for (const row of rows) {
    if (!Number.isSafeInteger(row.created_at) || row.created_at < 0) {
      throw new Error("V4 award witness journal timestamp is invalid");
    }
    latest = recordFromRow(row);
    head = nextHead(head, latest);
  }
  return { head, latest };
}
function durableWrite(path: string, value: Witness,
  replace: boolean): void {
  const parent = dirname(path);
  const staging = join(parent,
    `.${basename(path)}.${randomBytes(8).toString("hex")}.tmp`);
  try {
    const descriptor = openSync(staging, "wx", 0o600);
    try {
      const bytes = Buffer.from(JSON.stringify(value) + "\n");
      if (bytes.length > 16 * 1024) {
        throw new Error("V4 award witness exceeds its size bound");
      }
      if (writeSync(descriptor, bytes) !== bytes.length) {
        throw new Error("V4 award witness write was incomplete");
      }
      fsyncSync(descriptor);
    } finally { closeSync(descriptor); }
    if (replace) renameSync(staging, path);
    else linkSync(staging, path);
    const directory = openSync(parent, "r");
    try { fsyncSync(directory); } finally { closeSync(directory); }
  } finally { rmSync(staging, { force: true }); }
}

export function bootstrapV4AwardWitness(journalPath: string,
  identity: V4AwardSenderIdentity): void {
  const path = v4AwardWitnessPath(journalPath);
  const parent = lstatSync(dirname(path));
  if (!parent.isDirectory() || parent.isSymbolicLink() ||
      (parent.mode & 0o077) !== 0) {
    throw new Error("V4 award witness directory must be owner-only");
  }
  durableWrite(path, { version: 1,
    identity_sha256: sha(JSON.stringify(identity)), sequence: 0,
    head_sha256: seed(identity), latest: null }, false);
}

/** Compare the independent witness to *all* immutable signed journal rows.
 * A stale restore, missing witness, crash gap, or changed historical attempt
 * cannot authorize a new signature. */
export function assertV4AwardWitness(journalPath: string,
  identity: V4AwardSenderIdentity, db: DatabaseSync): Witness {
  const witness = readWitness(v4AwardWitnessPath(journalPath), identity);
  const rows = journalRows(db);
  if (rows.length !== witness.sequence) {
    throw new Error("V4 award witness sequence differs from journal");
  }
  const { head, latest } = journalHead(rows, identity);
  if (head !== witness.head_sha256 ||
      (latest === null ? witness.latest !== null :
        witness.latest === null ||
        canonicalRecord(latest) !== canonicalRecord(witness.latest))) {
    throw new Error("V4 award witness head differs from journal");
  }
  return witness;
}

/** Verify the sole crash gap the writer can create: a complete witness one
 * entry ahead of SQLite. Never infer a missing entry from an absent status. */
export function checkedV4AwardWitnessGap(journalPath: string,
  identity: V4AwardSenderIdentity, db: DatabaseSync):
  V4AwardSignedRow & { created_at: number } {
  const witness = readWitness(v4AwardWitnessPath(journalPath), identity);
  const rows = journalRows(db);
  if (witness.sequence !== rows.length + 1 || !witness.latest) {
    throw new Error("V4 award witness is not exactly one attempt ahead");
  }
  const prefix = journalHead(rows, identity);
  const latest = witness.latest;
  if (nextHead(prefix.head, latest) !== witness.head_sha256 ||
      rows.some((row) => row.signature === latest.signature) ||
      typeof latest.signed_transaction_base64 !== "string" ||
      latest.signed_transaction_base64.length > 4_096 ||
      !Number.isSafeInteger(latest.created_at) || latest.created_at < 0) {
    throw new Error("V4 award witness crash gap is malformed");
  }
  const bytes = Buffer.from(latest.signed_transaction_base64, "base64");
  if (bytes.length === 0 || bytes.length > 1_232 ||
      bytes.toString("base64") !== latest.signed_transaction_base64) {
    throw new Error("V4 award witness signed bytes are malformed");
  }
  const recovered = { signature: latest.signature,
    epoch_index: latest.epoch_index, action_kind: latest.action_kind,
    owner: latest.owner, referrer: latest.referrer,
    expected_pool: latest.expected_pool,
    signed_transaction: bytes, signed_sha256: latest.signed_sha256,
    last_valid_block_height: latest.last_valid_block_height,
    observed_slot: latest.observed_slot,
    finalized_floor_slot: latest.finalized_floor_slot,
    finalized_floor_height: latest.finalized_floor_height,
    finalized_floor_hash: latest.finalized_floor_hash,
    created_at: latest.created_at };
  if (canonicalRecord(recordFromRow(recovered)) !== canonicalRecord(latest)) {
    throw new Error("V4 award witness crash gap has noncanonical fields");
  }
  return recovered;
}

/** Durable witness advances before the signed attempt enters SQLite. An
 * interrupted transition leaves the witness ahead and halts on restart. */
export function advanceV4AwardWitness(journalPath: string,
  identity: V4AwardSenderIdentity, db: DatabaseSync,
  row: V4AwardSignedRow & { created_at: number }): void {
  const path = v4AwardWitnessPath(journalPath);
  const previous = assertV4AwardWitness(journalPath, identity, db);
  const record = recordFromRow(row);
  durableWrite(path, { version: 1,
    identity_sha256: previous.identity_sha256,
    sequence: previous.sequence + 1,
    head_sha256: nextHead(previous.head_sha256, record),
    latest: record }, true);
}
