import { createHash } from "node:crypto";
import { chmodSync, closeSync, lstatSync, openSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, basename } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Keypair, PublicKey, Transaction, type Connection }
  from "@solana/web3.js";
import { assertIndependentReferralRpc } from "./referral-campaign-chain.ts";
import { auditV4AwardAbsence, awardRowDigest, scanV4AwardAbsence,
  type V4AwardAbsenceRow, type V4AwardAbsenceRpc,
  type V4AwardAbsenceProof }
  from "./referral-v4-award-absence.ts";
import { pairedFinalizedFloor } from "./referral-v4-dual-rpc-quote.ts";
import { base58 } from "./referral-v4-sponsor-absence.ts";
import { V4SponsorWorkerLock } from "./referral-v4-sponsor-worker-lock.ts";
import { advanceV4AwardWitness, assertV4AwardWitness,
  checkedV4AwardWitnessGap,
  bootstrapV4AwardWitness }
  from "./referral-v4-award-witness.ts";
import type { SourceOnlyV4AwardKeeper, V4AwardAction }
  from "./referral-v4-award-keeper.ts";

type AwardRpc = Pick<Connection, "getLatestBlockhashAndContext" | "getBlockHeight" |
  "getBalance" | "getSignatureStatuses" | "getSlot" | "getBlocks" |
  "getBlock"> & V4AwardAbsenceRpc;
type Sender = Readonly<{ sendRawTransaction(bytes: Uint8Array,
  options: { skipPreflight: false; maxRetries: 0 }): Promise<string> }>;
export type V4AwardSignedRow = {
  signature: string; epoch_index: string; action_kind: V4AwardAction["kind"];
  owner: string | null; referrer: string | null; expected_pool: string | null;
  signed_transaction: Uint8Array; signed_sha256: string;
  last_valid_block_height: number; observed_slot: number;
  finalized_floor_slot: number | null;
  finalized_floor_height: number | null;
  finalized_floor_hash: string | null;
};
type Pending = V4AwardSignedRow;
export type V4AwardSenderIdentity = Readonly<{
  programId: string; genesisHash: string; programDataSha256: string;
  idlSha256: string; escrow: string; payer: string;
}>;
export type V4AwardSendResult = Readonly<
  | { kind: "idle"; epochIndex: string }
  | { kind: "submitted" | "submission_unknown" | "pending" |
      "finalized_success" | "finalized_failure";
      epochIndex: string; signature: string }
>;

const SHA = /^[0-9a-f]{64}$/;
const DECIMAL = /^(0|[1-9][0-9]*)$/;
const MAX_U64 = (1n << 64n) - 1n;
const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const disc = (name: string) => createHash("sha256").update(`global:${name}`)
  .digest().subarray(0, 8);
const actionName: Record<V4AwardAction["kind"], string> = {
  publish: "publish_referral_epoch_v4",
  finalize: "finalize_owner_award_v4",
  claim: "claim_owner_award_v4",
  release: "release_unallocated_epoch_v4",
};
const u64 = (value: bigint) => {
  if (value < 0n || value > MAX_U64) throw new Error("V4 award sender u64 is invalid");
  const data = Buffer.alloc(8); data.writeBigUInt64LE(value); return data;
};
function canonicalKey(value: string): PublicKey {
  const key = new PublicKey(value);
  if (key.toBase58() !== value) throw new Error("V4 award sender key is not canonical");
  return key;
}
function validateIdentity(identity: V4AwardSenderIdentity): void {
  canonicalKey(identity.programId);
  canonicalKey(identity.escrow);
  canonicalKey(identity.payer);
  if (!SHA.test(identity.programDataSha256) || !SHA.test(identity.idlSha256) ||
      typeof identity.genesisHash !== "string" || identity.genesisHash.length < 16) {
    throw new Error("V4 award sender deployment identity is invalid");
  }
}
/** Pure signed-row verifier shared by the sender and backup drill. It checks
 * the exact one-instruction ABI without requiring the fee payer secret. */
export function assertV4AwardSignedRow(row: V4AwardSignedRow,
  identity: V4AwardSenderIdentity): void {
  if (!DECIMAL.test(row.epoch_index) ||
      !Object.hasOwn(actionName, row.action_kind) ||
      (row.action_kind === "publish" ?
        row.owner !== null || row.referrer !== null ||
        typeof row.expected_pool !== "string" ||
        !DECIMAL.test(row.expected_pool) :
      row.action_kind === "finalize" ?
        row.owner === null || row.referrer !== null ||
        row.expected_pool !== null :
      row.action_kind === "claim" ?
        row.owner === null || row.referrer === null ||
        row.expected_pool !== null :
        row.owner !== null || row.referrer !== null ||
        row.expected_pool !== null)) {
    throw new Error("V4 award signed row has noncanonical action fields");
  }
  const epochIndex = BigInt(row.epoch_index);
  const program = canonicalKey(identity.programId);
  const escrow = canonicalKey(identity.escrow);
  const [epoch] = PublicKey.findProgramAddressSync([
    Buffer.from("referral_epoch_v4"), escrow.toBuffer(), u64(epochIndex),
  ], program);
  const tx = Transaction.from(Buffer.from(row.signed_transaction));
  const ix = tx.instructions[0];
  const kind = row.action_kind;
  const expectedKeys = [escrow, epoch];
  let expectedData: Buffer = disc(actionName[kind]);
  if (kind === "publish") {
    expectedData = Buffer.concat([expectedData, u64(epochIndex),
      u64(BigInt(row.expected_pool!))]);
  } else if (kind === "finalize" || kind === "claim") {
    const owner = canonicalKey(row.owner!);
    expectedKeys.push(PublicKey.findProgramAddressSync([
      Buffer.from("referral_owner_epoch_v4"), escrow.toBuffer(),
      u64(epochIndex), owner.toBuffer(),
    ], program)[0]);
    if (kind === "claim") expectedKeys.push(canonicalKey(row.referrer!));
  }
  const expectedWritables = kind === "claim"
    ? [true, false, true, true] : expectedKeys.map(() => true);
  const bytes = Buffer.from(row.signed_transaction);
  if (!Number.isSafeInteger(row.last_valid_block_height) ||
      row.last_valid_block_height < 0 ||
      !Number.isSafeInteger(row.observed_slot) || row.observed_slot < 0 ||
      !Number.isSafeInteger(row.finalized_floor_slot) ||
      row.finalized_floor_slot! < 0 ||
      !Number.isSafeInteger(row.finalized_floor_height) ||
      row.finalized_floor_height! < 0 ||
      row.finalized_floor_height! >= row.last_valid_block_height ||
      !row.finalized_floor_hash ||
      canonicalKey(row.finalized_floor_hash).toBase58() !==
        row.finalized_floor_hash ||
      !tx.serialize().equals(bytes) || !tx.verifySignatures() ||
      tx.signatures.length !== 1 ||
      !tx.feePayer?.equals(canonicalKey(identity.payer)) ||
      !tx.signature || base58(tx.signature) !== row.signature ||
      hash(bytes) !== row.signed_sha256 ||
      tx.instructions.length !== 1 || !ix.programId.equals(program) ||
      !ix.data.equals(expectedData) || ix.keys.length !== expectedKeys.length ||
      ix.keys.some((key, index) => !key.pubkey.equals(expectedKeys[index]) ||
        key.isSigner || key.isWritable !== expectedWritables[index])) {
    throw new Error("V4 award signed row differs from reviewed instruction");
  }
}
function checkedPrivatePath(path: string, existing: boolean): void {
  if (!isAbsolute(path)) throw new Error("V4 award journal path must be absolute");
  const parent = lstatSync(dirname(path));
  if (!parent.isDirectory() || parent.isSymbolicLink() ||
      (parent.mode & 0o077) !== 0) {
    throw new Error("V4 award journal directory must be private and canonical");
  }
  if (existing) {
    const file = lstatSync(path);
    if (!file.isFile() || file.isSymbolicLink() || file.nlink !== 1 ||
        (file.mode & 0o077) !== 0 ||
        realpathSync(path) !== join(realpathSync(dirname(path)), basename(path))) {
      throw new Error("V4 award journal must be an owner-only regular file");
    }
  }
}
const SCHEMA = `CREATE TABLE award_meta (
  id INTEGER PRIMARY KEY CHECK(id=1), identity TEXT NOT NULL,
  halt_reason TEXT
);
CREATE TABLE award_attempts (
  signature TEXT PRIMARY KEY,
  epoch_index TEXT NOT NULL, action_kind TEXT NOT NULL,
  owner TEXT, referrer TEXT, expected_pool TEXT,
  status TEXT NOT NULL CHECK(status IN
    ('pending','finalized_success','finalized_failure','proven_absent')),
  signed_transaction BLOB NOT NULL, signed_sha256 TEXT NOT NULL,
  last_valid_block_height INTEGER NOT NULL, observed_slot INTEGER NOT NULL,
  finalized_floor_slot INTEGER, finalized_floor_height INTEGER,
  finalized_floor_hash TEXT,
  absence_digest TEXT, absence_terminal_slot INTEGER,
  absence_terminal_height INTEGER,
  finalized_slot INTEGER, created_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX award_one_pending ON award_attempts(status)
  WHERE status='pending';
CREATE TABLE award_absence_transcripts (
  signature TEXT PRIMARY KEY, proof_json TEXT NOT NULL,
  row_digest TEXT NOT NULL, transcript_sha256 TEXT NOT NULL,
  block_count INTEGER NOT NULL
);
CREATE TABLE award_absence_blocks (
  signature TEXT NOT NULL, sequence INTEGER NOT NULL,
  slot INTEGER NOT NULL, block_json TEXT NOT NULL,
  block_sha256 TEXT NOT NULL,
  PRIMARY KEY(signature,sequence)
);`;

/** One-time explicit provisioning. A normal worker never creates a missing
 * journal, because losing it would lose an unresolved signed signature. */
export function bootstrapV4AwardJournal(path: string,
  identity: V4AwardSenderIdentity): void {
  validateIdentity(identity);
  checkedPrivatePath(path, false);
  const descriptor = openSync(path, "wx", 0o600);
  closeSync(descriptor);
  const db = new DatabaseSync(path);
  try {
    chmodSync(path, 0o600);
    db.exec("PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL;");
    db.exec(SCHEMA);
    db.prepare("INSERT INTO award_meta(id,identity) VALUES(1,?)")
      .run(JSON.stringify(identity));
  } finally { db.close(); }
  bootstrapV4AwardWitness(path, identity);
}

function openJournal(path: string, identity: V4AwardSenderIdentity):
  { db: DatabaseSync; lock: V4SponsorWorkerLock } {
  validateIdentity(identity);
  checkedPrivatePath(path, true);
  const lock = V4SponsorWorkerLock.acquire(path);
  try {
    const db = new DatabaseSync(path, { timeout: 0 });
    try {
      db.exec("PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL;");
      const saved = db.prepare("SELECT identity FROM award_meta WHERE id=1")
        .get() as { identity: string } | undefined;
      if (!saved || saved.identity !== JSON.stringify(identity)) {
        throw new Error("V4 award journal deployment or payer identity differs");
      }
      const columns = db.prepare("PRAGMA table_info(award_attempts)")
        .all() as Array<{ name: string }>;
      if (columns.length === 0) throw new Error("V4 award journal schema is missing");
      for (const [name, definition] of [
        ["finalized_floor_slot", "INTEGER"],
        ["finalized_floor_height", "INTEGER"],
        ["finalized_floor_hash", "TEXT"],
        ["absence_digest", "TEXT"],
        ["absence_terminal_slot", "INTEGER"],
        ["absence_terminal_height", "INTEGER"],
      ]) {
        if (!columns.some((column) => column.name === name)) {
          db.exec(`ALTER TABLE award_attempts ADD COLUMN ${name} ${definition}`);
        }
      }
      const table = db.prepare(`SELECT sql FROM sqlite_master
        WHERE type='table' AND name='award_attempts'`)
        .get() as { sql: string } | undefined;
      if (!table?.sql.includes("'proven_absent'")) {
        // Earlier source-only journals had a narrower status constraint.
        // Rebuild under the exclusive process lock, retaining every row.
        db.exec("BEGIN IMMEDIATE");
        try {
          const definition = SCHEMA.slice(
            SCHEMA.indexOf("CREATE TABLE award_attempts ("),
            SCHEMA.indexOf("CREATE UNIQUE INDEX award_one_pending"))
            .replace("CREATE TABLE award_attempts (",
              "CREATE TABLE award_attempts_new (");
          db.exec(definition);
          const columns = `signature,epoch_index,action_kind,owner,referrer,
            expected_pool,status,signed_transaction,signed_sha256,
            last_valid_block_height,observed_slot,finalized_floor_slot,
            finalized_floor_height,finalized_floor_hash,absence_digest,
            absence_terminal_slot,absence_terminal_height,finalized_slot,created_at`;
          db.exec(`INSERT INTO award_attempts_new(${columns})
            SELECT ${columns} FROM award_attempts`);
          db.exec("DROP TABLE award_attempts");
          db.exec("ALTER TABLE award_attempts_new RENAME TO award_attempts");
          db.exec(`CREATE UNIQUE INDEX award_one_pending
            ON award_attempts(status) WHERE status='pending'`);
          db.exec("COMMIT");
        } catch (error) { db.exec("ROLLBACK"); throw error; }
      }
      db.exec(`CREATE TABLE IF NOT EXISTS award_absence_transcripts (
        signature TEXT PRIMARY KEY, proof_json TEXT NOT NULL,
        row_digest TEXT NOT NULL, transcript_sha256 TEXT NOT NULL,
        block_count INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS award_absence_blocks (
        signature TEXT NOT NULL, sequence INTEGER NOT NULL,
        slot INTEGER NOT NULL, block_json TEXT NOT NULL,
        block_sha256 TEXT NOT NULL, PRIMARY KEY(signature,sequence));`);
      return { db, lock };
    } catch (error) { db.close(); throw error; }
  } catch (error) { lock.close(); throw error; }
}

/** Source-only, one-signature-at-a-time payout sender. Unknown inclusion keeps
 * its signed bytes in the private SQLite journal. After blockhash expiry it
 * halts rather than creating a new signature without an archival absence proof. */
export class SourceOnlyV4AwardSender {
  private readonly db: DatabaseSync;
  private readonly lock: V4SponsorWorkerLock;
  private readonly journalPath: string;
  private readonly identity: V4AwardSenderIdentity;
  private readonly payer: Keypair;
  private readonly planner: Pick<SourceOnlyV4AwardKeeper, "program" | "escrow" | "prepare">;
  private readonly providers: readonly [AwardRpc, AwardRpc];
  private readonly transport: Sender;
  private readonly assertDeployment: () => Promise<void>;
  private readonly network: "devnet" | "localnet";
  private readonly witnessRecovery: boolean;
  private closed = false;

  private constructor(input: {
    journalPath: string; identity: V4AwardSenderIdentity;
    payer: Keypair;
    planner: Pick<SourceOnlyV4AwardKeeper, "program" | "escrow" | "prepare">;
    providers: readonly [AwardRpc, AwardRpc]; transport: Sender;
    assertDeployment: () => Promise<void>;
    network: "devnet" | "localnet";
  }, opened: { db: DatabaseSync; lock: V4SponsorWorkerLock },
  witnessRecovery: boolean) {
    this.db = opened.db;
    this.lock = opened.lock;
    this.journalPath = input.journalPath;
    this.identity = Object.freeze({ ...input.identity });
    this.payer = Keypair.fromSecretKey(Uint8Array.from(input.payer.secretKey));
    this.planner = Object.freeze({
      program: new PublicKey(input.planner.program.toBuffer()),
      escrow: new PublicKey(input.planner.escrow.toBuffer()),
      prepare: input.planner.prepare.bind(input.planner),
    });
    this.providers = Object.freeze([input.providers[0], input.providers[1]]);
    this.transport = Object.freeze({
      sendRawTransaction: input.transport.sendRawTransaction.bind(input.transport),
    });
    this.assertDeployment = input.assertDeployment;
    this.network = input.network;
    this.witnessRecovery = witnessRecovery;
    // Decode persisted bytes before this process can sign or send anything.
    this.pending();
    this.auditRecovered();
    try { assertV4AwardWitness(this.journalPath, this.identity, this.db); }
    catch {
      if (witnessRecovery) {
        const gap = checkedV4AwardWitnessGap(this.journalPath,
          this.identity, this.db);
        assertV4AwardSignedRow(gap, this.identity);
        const meta = this.db.prepare("SELECT halt_reason FROM award_meta WHERE id=1")
          .get() as { halt_reason: string | null };
        if (meta.halt_reason && ![
          "award witness advanced without journal commit",
          "award signature witness differs from journal",
          "award witness gap awaiting import",
        ].includes(meta.halt_reason)) {
          throw new Error("V4 award witness recovery has an unrelated halt");
        }
        this.db.prepare("UPDATE award_meta SET halt_reason=? WHERE id=1")
          .run("award witness gap awaiting import");
      } else this.halt("award signature witness differs from journal");
    }
  }

  static open(input: {
    journalPath: string; identity: V4AwardSenderIdentity;
    payer: Keypair;
    planner: Pick<SourceOnlyV4AwardKeeper, "program" | "escrow" | "prepare">;
    providers: readonly [AwardRpc, AwardRpc]; transport: Sender;
    assertDeployment: () => Promise<void>;
    network: "devnet" | "localnet";
  }): SourceOnlyV4AwardSender {
    return SourceOnlyV4AwardSender.openInternal(input, false);
  }

  static openForWitnessRecovery(input: Parameters<
    typeof SourceOnlyV4AwardSender.open>[0]): SourceOnlyV4AwardSender {
    return SourceOnlyV4AwardSender.openInternal(input, true);
  }

  private static openInternal(input: Parameters<
    typeof SourceOnlyV4AwardSender.open>[0], witnessRecovery: boolean):
    SourceOnlyV4AwardSender {
    if (!input.payer.publicKey.equals(canonicalKey(input.identity.payer)) ||
        !input.planner.program.equals(canonicalKey(input.identity.programId)) ||
        !input.planner.escrow.equals(canonicalKey(input.identity.escrow)) ||
        input.providers.length !== 2 || input.providers[0] === input.providers[1]) {
      throw new Error("V4 award sender payer, planner, or providers differ");
    }
    assertIndependentReferralRpc(input.providers[0].rpcEndpoint,
      input.providers[1].rpcEndpoint, input.network);
    if (input.network === "devnet" &&
        input.providers.some((rpc) => new URL(rpc.rpcEndpoint).protocol !== "https:")) {
      throw new Error("V4 award sender Devnet RPCs require HTTPS");
    }
    const opened = openJournal(input.journalPath, input.identity);
    try { return new SourceOnlyV4AwardSender(input, opened, witnessRecovery); }
    catch (error) { opened.db.close(); opened.lock.close(); throw error; }
  }

  private halt(reason: string): never {
    this.db.prepare("UPDATE award_meta SET halt_reason=? WHERE id=1").run(reason);
    throw new Error(`V4 award sender halted: ${reason}`);
  }
  private ready(): void {
    this.lock.assertExclusive(this.journalPath);
    if (this.closed) throw new Error("V4 award sender is closed");
    if (this.witnessRecovery) {
      throw new Error("V4 award witness recovery cannot run normal awards");
    }
    const row = this.db.prepare("SELECT halt_reason FROM award_meta WHERE id=1")
      .get() as { halt_reason: string | null };
    if (row.halt_reason) throw new Error("V4 award sender journal requires review");
  }

  /** Import only the complete, witnessed signature left by an interrupted
   * SQLite commit. This path never sends bytes or authorizes another award. */
  importWitnessGap(): Promise<{ signature: string; epochIndex: string }> {
    if (this.closed) throw new Error("V4 award sender is closed");
    return this.lock.runExclusive(this.journalPath, async () => {
      this.lock.assertExclusive(this.journalPath);
      const meta = this.db.prepare("SELECT halt_reason FROM award_meta WHERE id=1")
        .get() as { halt_reason: string | null };
      if (meta.halt_reason !== "award witness gap awaiting import" ||
          this.pending()) {
        throw new Error("V4 award witness gap is not eligible for import");
      }
      const row = checkedV4AwardWitnessGap(this.journalPath,
        this.identity, this.db);
      assertV4AwardSignedRow(row, this.identity);
      await this.assertDeployment();
      this.lock.assertExclusive(this.journalPath);
      this.db.exec("BEGIN IMMEDIATE");
      try {
        const current = checkedV4AwardWitnessGap(this.journalPath,
          this.identity, this.db);
        if (current.signature !== row.signature ||
            !Buffer.from(current.signed_transaction).equals(
              Buffer.from(row.signed_transaction))) {
          throw new Error("V4 award witness gap changed during import");
        }
        this.db.prepare(`INSERT INTO award_attempts(signature,epoch_index,
          action_kind,owner,referrer,expected_pool,status,signed_transaction,
          signed_sha256,last_valid_block_height,observed_slot,
          finalized_floor_slot,finalized_floor_height,finalized_floor_hash,
          created_at) VALUES(?,?,?,?,?,?,'pending',?,?,?,?,?,?,?,?)`).run(
          row.signature, row.epoch_index, row.action_kind, row.owner,
          row.referrer, row.expected_pool, row.signed_transaction,
          row.signed_sha256, row.last_valid_block_height, row.observed_slot,
          row.finalized_floor_slot, row.finalized_floor_height,
          row.finalized_floor_hash, row.created_at);
        this.db.prepare("UPDATE award_meta SET halt_reason=? WHERE id=1")
          .run("award witness gap imported; inclusion unknown");
        this.db.exec("COMMIT");
      } catch (error) {
        if (this.db.isTransaction) this.db.exec("ROLLBACK");
        throw error;
      }
      assertV4AwardWitness(this.journalPath, this.identity, this.db);
      return { signature: row.signature, epochIndex: row.epoch_index };
    });
  }

  private pending(): Pending | null {
    const rows = this.db.prepare(`SELECT signature,epoch_index,action_kind,owner,
      referrer,expected_pool,signed_transaction,signed_sha256,
      last_valid_block_height,observed_slot,finalized_floor_slot,
      finalized_floor_height,finalized_floor_hash FROM award_attempts
      WHERE status='pending'`).all() as Pending[];
    if (rows.length > 1) this.halt("multiple unresolved signatures");
    const row = rows[0];
    if (!row) return null;
    try { assertV4AwardSignedRow(row, this.identity); }
    catch { this.halt("persisted signed award is malformed"); }
    return row;
  }

  private auditRecovered(): void {
    const rows = this.db.prepare(`SELECT signature FROM award_attempts
      WHERE status='proven_absent'`).all() as Array<{ signature: string }>;
    const headers = this.db.prepare(`SELECT signature FROM
      award_absence_transcripts`).all() as Array<{ signature: string }>;
    const blocks = this.db.prepare(`SELECT DISTINCT signature FROM
      award_absence_blocks`).all() as Array<{ signature: string }>;
    if (rows.length !== headers.length || rows.length !== blocks.length ||
        headers.some((row, index) => !rows.some((item) =>
          item.signature === row.signature) ||
          !blocks.some((item) => item.signature === row.signature))) {
      this.halt("award absence transcript cardinality differs");
    }
    for (const row of rows) {
      try { auditV4AwardAbsence(this.db, row.signature, this.identity); }
      catch { this.halt("saved award absence transcript failed replay"); }
    }
  }

  /** A late matching finalized receipt can resolve an expiry halt without
   * treating a missing status as proof of absence. */
  reconcileHaltedReceipt(signature: string): Promise<V4AwardSendResult> {
    if (this.closed) throw new Error("V4 award sender is closed");
    return this.lock.runExclusive(this.journalPath, async () => {
      this.lock.assertExclusive(this.journalPath);
      const meta = this.db.prepare("SELECT halt_reason FROM award_meta WHERE id=1")
        .get() as { halt_reason: string | null };
      if (meta.halt_reason !==
            "expired award signature needs checked archival absence" &&
          meta.halt_reason !== "award archival absence scan in progress" &&
          meta.halt_reason !== "award witness gap imported; inclusion unknown") {
        throw new Error("V4 award sender is not halted for expiry recovery");
      }
      const pending = this.pending();
      if (!pending || pending.signature !== signature) {
        throw new Error("V4 award sender pending signature differs");
      }
      await this.assertDeployment();
      const statuses = await Promise.all(this.providers.map((rpc) =>
        rpc.getSignatureStatuses([signature], {
          searchTransactionHistory: true })));
      const [a, b] = statuses.map((result) => result.value[0] ?? null);
      if (!a || !b || a.confirmationStatus !== "finalized" ||
          b.confirmationStatus !== "finalized") {
        throw new Error("V4 award sender dual finalized receipt is unavailable");
      }
      if (!Number.isSafeInteger(a.slot) || a.slot < 0 ||
          a.slot !== b.slot || JSON.stringify(a.err) !== JSON.stringify(b.err)) {
        this.halt("finalized award receipts disagree");
      }
      const kind = a.err === null ? "finalized_success" : "finalized_failure";
      this.lock.assertExclusive(this.journalPath);
      this.db.exec("BEGIN IMMEDIATE");
      try {
        const changed = this.db.prepare(`UPDATE award_attempts SET status=?,
          finalized_slot=? WHERE signature=? AND status='pending'`)
          .run(kind, a.slot, signature).changes;
        if (changed !== 1) {
          throw new Error("V4 award sender pending receipt changed");
        }
        const halt = kind === "finalized_success" ? null :
          "finalized award transaction failed; inspect the exact receipt";
        this.db.prepare("UPDATE award_meta SET halt_reason=? WHERE id=1")
          .run(halt);
        this.db.exec("COMMIT");
      } catch (error) { this.db.exec("ROLLBACK"); throw error; }
      return { kind, epochIndex: pending.epoch_index, signature };
    });
  }

  /** Explicit absence recovery only. An absent status response is not
   * sufficient: both archives must cover the full finalized chain. */
  recoverExpired(signature: string): Promise<V4AwardAbsenceProof> {
    if (this.closed) throw new Error("V4 award sender is closed");
    return this.lock.runExclusive(this.journalPath, async () => {
      this.lock.assertExclusive(this.journalPath);
      const meta = this.db.prepare("SELECT halt_reason FROM award_meta WHERE id=1")
        .get() as { halt_reason: string | null };
      if (meta.halt_reason !==
            "expired award signature needs checked archival absence" &&
          meta.halt_reason !== "award archival absence scan in progress" &&
          meta.halt_reason !== "award witness gap imported; inclusion unknown") {
        throw new Error("V4 award sender is not halted for expiry recovery");
      }
      const pending = this.pending();
      if (!pending || pending.signature !== signature) {
        throw new Error("V4 award sender pending signature differs");
      }
      this.db.prepare("UPDATE award_meta SET halt_reason=? WHERE id=1")
        .run("award archival absence scan in progress");
      await this.assertDeployment();
      const row = this.db.prepare("SELECT * FROM award_attempts WHERE signature=?")
        .get(signature) as V4AwardAbsenceRow;
      const original = awardRowDigest(row);
      const { proof, blocks } = await scanV4AwardAbsence(row, this.identity,
        this.network, this.providers, () =>
          this.lock.assertExclusive(this.journalPath));
      await this.assertDeployment();
      this.lock.assertExclusive(this.journalPath);
      this.db.exec("BEGIN IMMEDIATE");
      try {
        const current = this.db.prepare(`SELECT * FROM award_attempts
          WHERE signature=?`).get(signature) as V4AwardAbsenceRow | undefined;
        if (!current || current.status !== "pending" ||
            awardRowDigest(current) !== original) {
          throw new Error("V4 award sender pending row changed during archive scan");
        }
        this.db.prepare(`INSERT INTO award_absence_transcripts
          (signature,proof_json,row_digest,transcript_sha256,block_count)
          VALUES(?,?,?,?,?)`).run(signature, JSON.stringify(proof),
          original, proof.transcriptSha256, blocks.length);
        const insert = this.db.prepare(`INSERT INTO award_absence_blocks
          (signature,sequence,slot,block_json,block_sha256)
          VALUES(?,?,?,?,?)`);
        for (const [index, block] of blocks.entries()) {
          const encoded = JSON.stringify(block);
          insert.run(signature, index, block.slot, encoded,
            hash(Buffer.from(encoded)));
        }
        const changed = this.db.prepare(`UPDATE award_attempts SET
          status='proven_absent',absence_digest=?,
          absence_terminal_slot=?,absence_terminal_height=?
          WHERE signature=? AND status='pending'`).run(proof.blockDigest,
          proof.terminalSlot, proof.terminalHeight, signature).changes;
        if (changed !== 1) {
          throw new Error("V4 award sender absence transition changed");
        }
        auditV4AwardAbsence(this.db, signature, this.identity);
        const cleared = this.db.prepare(`UPDATE award_meta SET halt_reason=NULL
          WHERE id=1 AND halt_reason=?`)
          .run("award archival absence scan in progress").changes;
        if (cleared !== 1) {
          throw new Error("V4 award sender recovery halt changed");
        }
        this.db.exec("COMMIT");
        return proof;
      } catch (error) {
        this.db.exec("ROLLBACK");
        throw error;
      }
    });
  }

  private resolve(row: Pending, status: "finalized_success" | "finalized_failure",
    slot: number): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = this.db.prepare(`UPDATE award_attempts SET status=?,
        finalized_slot=? WHERE signature=? AND status='pending'`)
        .run(status, slot, row.signature);
      if (result.changes !== 1) throw new Error("V4 award pending row changed");
      if (status === "finalized_failure") this.db.prepare(
        "UPDATE award_meta SET halt_reason=? WHERE id=1")
        .run("finalized award transaction failed; inspect the exact receipt");
      this.db.exec("COMMIT");
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }

  private async sendSaved(row: Pending): Promise<V4AwardSendResult> {
    this.ready();
    await this.assertDeployment();
    this.ready();
    try {
      const returned = await this.transport.sendRawTransaction(
        Buffer.from(row.signed_transaction), { skipPreflight: false,
          maxRetries: 0 });
      if (returned !== row.signature) {
        this.halt("RPC returned a different award signature");
      }
      return { kind: "submitted", epochIndex: row.epoch_index,
        signature: row.signature };
    } catch (error) {
      if ((error as Error).message.startsWith("V4 award sender halted:")) throw error;
      return { kind: "submission_unknown", epochIndex: row.epoch_index,
        signature: row.signature };
    }
  }

  private async run(epochIndex: bigint): Promise<V4AwardSendResult> {
    this.ready();
    const pending = this.pending();
    if (pending) {
      let statuses: Awaited<ReturnType<AwardRpc["getSignatureStatuses"]>>[];
      try { statuses = await Promise.all(this.providers.map((rpc) =>
        rpc.getSignatureStatuses([pending.signature], {
          searchTransactionHistory: true }))); }
      catch { throw new Error("V4 award receipt providers are unavailable"); }
      const [a, b] = statuses.map((result) => result.value[0] ?? null);
      if (a?.confirmationStatus === "finalized" &&
          b?.confirmationStatus === "finalized") {
        if (!Number.isSafeInteger(a.slot) || a.slot < 0 ||
            a.slot !== b.slot || JSON.stringify(a.err) !== JSON.stringify(b.err)) {
          this.halt("finalized award receipts disagree");
        }
        const kind = a.err === null ? "finalized_success" : "finalized_failure";
        this.resolve(pending, kind, a.slot);
        return { kind, epochIndex: pending.epoch_index,
          signature: pending.signature };
      }
      let heights: number[];
      try { heights = await Promise.all(this.providers.map((rpc) =>
        rpc.getBlockHeight("finalized"))); }
      catch { throw new Error("V4 award block heights are unavailable"); }
      if (heights.some((height) => !Number.isSafeInteger(height) || height < 0)) {
        throw new Error("V4 award finalized block height is invalid");
      }
      if (Math.min(...heights) > pending.last_valid_block_height) {
        this.halt("expired award signature needs checked archival absence");
      }
      return await this.sendSaved(pending);
    }
    await this.assertDeployment();
    this.ready();
    const latest = await this.providers[0].getLatestBlockhashAndContext("finalized");
    if (!Number.isSafeInteger(latest.context.slot) || latest.context.slot < 0 ||
        !Number.isSafeInteger(latest.value.lastValidBlockHeight) ||
        latest.value.lastValidBlockHeight < 0) {
      throw new Error("V4 award blockhash context is invalid");
    }
    const action = await this.planner.prepare(epochIndex, latest.context.slot);
    if (!action) return { kind: "idle", epochIndex: epochIndex.toString() };
    if (action.epochIndex !== epochIndex ||
        !action.instruction.programId.equals(this.planner.program)) {
      this.halt("V4 award planner returned a different action");
    }
    const [epoch] = PublicKey.findProgramAddressSync([
      Buffer.from("referral_epoch_v4"), this.planner.escrow.toBuffer(),
      u64(epochIndex),
    ], this.planner.program);
    const expectedKeys = [this.planner.escrow, epoch];
    let expectedData = disc(actionName[action.kind]);
    if (action.kind === "publish") {
      if (action.expectedPool === undefined || action.owner || action.referrer) {
        this.halt("V4 award publication fields differ");
      }
      expectedData = Buffer.concat([expectedData, u64(epochIndex),
        u64(action.expectedPool)]);
    } else if (action.kind === "finalize" || action.kind === "claim") {
      if (!action.owner || action.expectedPool !== undefined ||
          (action.kind === "claim") !== Boolean(action.referrer)) {
        this.halt("V4 owner award fields differ");
      }
      expectedKeys.push(PublicKey.findProgramAddressSync([
        Buffer.from("referral_owner_epoch_v4"),
        this.planner.escrow.toBuffer(), u64(epochIndex),
        action.owner.toBuffer(),
      ], this.planner.program)[0]);
      if (action.kind === "claim") expectedKeys.push(action.referrer!);
    } else if (action.kind !== "release" || action.owner || action.referrer ||
        action.expectedPool !== undefined) {
      this.halt("V4 award action differs from the reviewed ABI");
    }
    const writable = action.kind === "claim" ? [true, false, true, true] :
      expectedKeys.map(() => true);
    if (!action.instruction.data.equals(expectedData) ||
        action.instruction.keys.length !== expectedKeys.length ||
        action.instruction.keys.some((key, index) =>
          !key.pubkey.equals(expectedKeys[index]) || key.isSigner ||
          key.isWritable !== writable[index])) {
      this.halt("V4 award planner instruction differs from the reviewed ABI");
    }
    await this.assertDeployment();
    this.ready();
    const [balanceA, balanceB, heightA, heightB] = await Promise.all([
      this.providers[0].getBalance(this.payer.publicKey, "finalized"),
      this.providers[1].getBalance(this.payer.publicKey, "finalized"),
      this.providers[0].getBlockHeight("finalized"),
      this.providers[1].getBlockHeight("finalized"),
    ]);
    if (![balanceA, balanceB, heightA, heightB].every((value) =>
      Number.isSafeInteger(value) && value >= 0) ||
        Math.min(balanceA, balanceB) < 1_000_000 ||
        latest.value.lastValidBlockHeight - Math.max(heightA, heightB) < 40) {
      throw new Error("V4 award fee payer or blockhash margin is insufficient");
    }
    // This finalized produced block is an immutable pre-signing archive floor.
    // A context slot can be skipped, so the paired helper verifies the actual
    // produced block list and its full header on both providers.
    const floor = await pairedFinalizedFloor(this.providers,
      BigInt(latest.context.slot),
      BigInt(latest.value.lastValidBlockHeight), 1n, false);
    if (floor.finalizedFloorBlockHeight >=
        BigInt(latest.value.lastValidBlockHeight)) {
      throw new Error("V4 award archive floor reached blockhash expiry");
    }
    await this.assertDeployment();
    this.ready();
    const tx = new Transaction({ feePayer: this.payer.publicKey,
      recentBlockhash: latest.value.blockhash });
    tx.add(action.instruction);
    tx.sign(this.payer);
    const bytes = tx.serialize();
    if (!tx.signature) throw new Error("V4 award transaction has no signature");
    const signature = base58(tx.signature);
    const createdAt = Date.now();
    advanceV4AwardWitness(this.journalPath, this.identity, this.db, {
      signature, epoch_index: epochIndex.toString(), action_kind: action.kind,
      owner: action.owner?.toBase58() ?? null,
      referrer: action.referrer?.toBase58() ?? null,
      expected_pool: action.expectedPool?.toString() ?? null,
      signed_transaction: bytes, signed_sha256: hash(bytes),
      last_valid_block_height: latest.value.lastValidBlockHeight,
      observed_slot: latest.context.slot,
      finalized_floor_slot: Number(floor.finalizedFloorSlot),
      finalized_floor_height: Number(floor.finalizedFloorBlockHeight),
      finalized_floor_hash: floor.finalizedFloorBlockhash,
      created_at: createdAt,
    });
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare(`INSERT INTO award_attempts(signature,epoch_index,
        action_kind,owner,referrer,expected_pool,status,signed_transaction,
        signed_sha256,last_valid_block_height,observed_slot,
        finalized_floor_slot,finalized_floor_height,finalized_floor_hash,
        created_at)
        VALUES(?,?,?,?,?,?,'pending',?,?,?,?,?,?,?,?)`).run(signature,
        epochIndex.toString(), action.kind, action.owner?.toBase58() ?? null,
        action.referrer?.toBase58() ?? null,
        action.expectedPool?.toString() ?? null, bytes, hash(bytes),
        latest.value.lastValidBlockHeight, latest.context.slot,
        Number(floor.finalizedFloorSlot),
        Number(floor.finalizedFloorBlockHeight),
        floor.finalizedFloorBlockhash, createdAt);
      this.db.exec("COMMIT");
    } catch {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      this.halt("award witness advanced without journal commit");
    }
    try { assertV4AwardWitness(this.journalPath, this.identity, this.db); }
    catch { this.halt("award witness differs after journal commit"); }
    const saved = this.pending();
    if (!saved || saved.signature !== signature) {
      this.halt("signed award was not durably recovered");
    }
    return await this.sendSaved(saved);
  }

  runOnce(epochIndex: bigint): Promise<V4AwardSendResult> {
    if (this.closed || epochIndex < 0n || epochIndex > MAX_U64) {
      throw new Error("V4 award sender is closed or epoch is invalid");
    }
    return this.lock.runExclusive(this.journalPath, () => this.run(epochIndex));
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.lock.drainAndClose();
    this.db.close();
  }
}
