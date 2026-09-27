import { createHash } from "node:crypto";
import { ComputeBudgetProgram, Keypair, PublicKey, Transaction,
  type Connection } from "@solana/web3.js";
import { base58, pinnedProgramDataForIdentity }
  from "./referral-v4-sponsor-absence.ts";
import { assertIndependentReferralRpc } from "./referral-campaign-chain.ts";
import { checkMixedV4SettlementReceipt,
  type MixedV4SettlementReceiptRpc } from "./mixed-v4-settlement-receipt.ts";
import { pairedFinalizedFloor } from "./referral-v4-dual-rpc-quote.ts";
import { auditMixedV4SettlementAbsence,
  proveAndResolveMixedV4SettlementAbsence }
  from "./mixed-v4-settlement-absence.ts";
import type { SourceOnlyMixedV4SettlementGateway }
  from "./mixed-v4-settlement.ts";
import type { EngineStore } from "./store.ts";

/** Source-only operator sender for the checked mixed V4 planner. It is not
 * imported by the live V2 controller. One unresolved signed transaction is
 * persisted before broadcast and blocks all new settlement signing. */
export type MixedV4SettlementResult = Readonly<
  | { kind: "empty"; roundId: string }
  | { kind: "submitted" | "submission_unknown" | "pending";
      roundId: string; signature: string }
  | { kind: "finalized_success" | "finalized_failure";
      roundId: string; signature: string }
>;

type JournalRow = {
  signature: string; round_id: string; action: string; status: string;
  signed_transaction: Uint8Array; signed_sha256: string;
  last_valid_block_height: number; observed_slot: number;
  finalized_floor_slot: number | null;
  finalized_floor_height: number | null;
  finalized_floor_hash: string | null;
};

type Planner = Pick<SourceOnlyMixedV4SettlementGateway,
  "programId" | "connection" | "candidateIdentity" |
  "assertCurrentDeployment" | "assertUnopenedRoundScans" |
  "scanRound" | "prepareNextBatch">;
const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const discriminator = (name: string) => createHash("sha256")
  .update(`global:${name}`).digest().subarray(0, 8).toString("hex");
const TERMINAL_ABI = {
  settle: new Set(["settle_bet", "settle_play_bet",
    "settle_referral_bet_v4", "settle_referral_play_bet_v4"].map(discriminator)),
  refund: new Set(["refund_bet", "refund_play_bet",
    "refund_referral_bet_v4", "refund_referral_play_bet_v4"].map(discriminator)),
};
const FINALIZED_FAILURE_HALT =
  "finalized settlement failure requires operator review";

export class SourceOnlyMixedV4SettlementExecutor {
  private readonly planner: Planner;
  private readonly connection: Connection;
  private readonly store: EngineStore;
  private readonly operator: Keypair;
  private readonly assertLease: () => boolean;
  private readonly reserveLamports: number;
  private readonly receiptRpcs: readonly [MixedV4SettlementReceiptRpc,
    MixedV4SettlementReceiptRpc];
  private busy = false;

  constructor(options: {
    planner: Planner; store: EngineStore; operator: Keypair;
    assertLease: () => boolean;
    receiptRpcs: readonly [MixedV4SettlementReceiptRpc,
      MixedV4SettlementReceiptRpc];
    reserveLamports?: number;
  }) {
    if (!/^[0-9a-f]{64}$/.test(options.planner.candidateIdentity.programDataSha256) ||
        !/^[0-9a-f]{64}$/.test(options.planner.candidateIdentity.idlSha256) ||
        !Number.isSafeInteger(options.reserveLamports ?? 1_000_000) ||
        (options.reserveLamports ?? 1_000_000) < 1_000_000) {
      throw new Error("mixed V4 executor requires an exact deployment pin and fee reserve");
    }
    if (!Array.isArray(options.receiptRpcs) || options.receiptRpcs.length !== 2 ||
        !options.receiptRpcs[0] || !options.receiptRpcs[1] ||
        options.receiptRpcs[0] === options.receiptRpcs[1]) {
      throw new Error("mixed V4 executor requires two receipt providers");
    }
    assertIndependentReferralRpc(options.receiptRpcs[0].rpcEndpoint,
      options.receiptRpcs[1].rpcEndpoint,
      options.planner.candidateIdentity.network);
    if (options.planner.candidateIdentity.network === "devnet" &&
        options.receiptRpcs.some((rpc) =>
          new URL(rpc.rpcEndpoint).protocol !== "https:")) {
      throw new Error("mixed V4 Devnet receipt providers require HTTPS");
    }
    this.planner = options.planner;
    this.connection = options.planner.connection;
    this.store = options.store;
    this.operator = options.operator;
    this.assertLease = options.assertLease;
    this.reserveLamports = options.reserveLamports ?? 1_000_000;
    this.receiptRpcs = options.receiptRpcs;
    this.store.db.exec(`CREATE TABLE IF NOT EXISTS mixed_v4_settlement_meta (
      id INTEGER PRIMARY KEY CHECK(id=1), identity TEXT NOT NULL,
      halt_reason TEXT
    );
    CREATE TABLE IF NOT EXISTS mixed_v4_settlement_attempts (
      signature TEXT PRIMARY KEY, round_id TEXT NOT NULL,
      action TEXT NOT NULL CHECK(action IN ('settle','refund')),
      status TEXT NOT NULL CHECK(status IN
        ('pending','finalized_success','finalized_failure','proven_absent')),
      signed_transaction BLOB NOT NULL, signed_sha256 TEXT NOT NULL,
      last_valid_block_height INTEGER NOT NULL, observed_slot INTEGER NOT NULL,
      finalized_floor_slot INTEGER, finalized_floor_height INTEGER,
      finalized_floor_hash TEXT,
      absence_digest TEXT, absence_terminal_slot INTEGER,
      absence_terminal_height INTEGER,
      receipt_sha256 TEXT, receipt_slot INTEGER,
      receipt_fee_lamports INTEGER, failure_acknowledged_at INTEGER,
      created_at INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS mixed_v4_one_pending
      ON mixed_v4_settlement_attempts(status) WHERE status='pending';
    CREATE TABLE IF NOT EXISTS mixed_v4_settlement_absence_transcripts (
      signature TEXT PRIMARY KEY REFERENCES mixed_v4_settlement_attempts(signature),
      proof_json TEXT NOT NULL, row_digest TEXT NOT NULL,
      transcript_sha256 TEXT NOT NULL, block_count INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS mixed_v4_settlement_absence_blocks (
      signature TEXT NOT NULL REFERENCES mixed_v4_settlement_absence_transcripts(signature),
      sequence INTEGER NOT NULL, slot INTEGER NOT NULL,
      block_json TEXT NOT NULL, block_sha256 TEXT NOT NULL,
      PRIMARY KEY(signature,sequence), UNIQUE(signature,slot)
    );`);
    const columns = new Set((this.store.db.prepare(
      "PRAGMA table_info(mixed_v4_settlement_attempts)").all() as
        Array<{ name: string }>).map((column) => column.name));
    for (const [column, type] of [
      ["finalized_floor_slot", "INTEGER"],
      ["finalized_floor_height", "INTEGER"],
      ["finalized_floor_hash", "TEXT"],
      ["absence_digest", "TEXT"],
      ["absence_terminal_slot", "INTEGER"],
      ["absence_terminal_height", "INTEGER"],
      ["receipt_sha256", "TEXT"],
      ["receipt_slot", "INTEGER"],
      ["receipt_fee_lamports", "INTEGER"],
      ["failure_acknowledged_at", "INTEGER"],
    ] as const) {
      if (!columns.has(column)) {
        this.store.db.exec(`ALTER TABLE mixed_v4_settlement_attempts
          ADD COLUMN ${column} ${type}`);
      }
    }
    const tableSql = (this.store.db.prepare(`SELECT sql FROM sqlite_master
      WHERE type='table' AND name='mixed_v4_settlement_attempts'`).get() as
        { sql: string }).sql;
    if (!tableSql.includes("'proven_absent'")) {
      this.store.db.exec("BEGIN IMMEDIATE");
      try {
        this.store.db.exec(`CREATE TABLE mixed_v4_settlement_attempts_new (
          signature TEXT PRIMARY KEY, round_id TEXT NOT NULL,
          action TEXT NOT NULL CHECK(action IN ('settle','refund')),
          status TEXT NOT NULL CHECK(status IN
            ('pending','finalized_success','finalized_failure','proven_absent')),
          signed_transaction BLOB NOT NULL, signed_sha256 TEXT NOT NULL,
          last_valid_block_height INTEGER NOT NULL, observed_slot INTEGER NOT NULL,
          finalized_floor_slot INTEGER, finalized_floor_height INTEGER,
          finalized_floor_hash TEXT, absence_digest TEXT,
          absence_terminal_slot INTEGER, absence_terminal_height INTEGER,
          receipt_sha256 TEXT, receipt_slot INTEGER,
          receipt_fee_lamports INTEGER, failure_acknowledged_at INTEGER,
          created_at INTEGER NOT NULL
        );
        INSERT INTO mixed_v4_settlement_attempts_new SELECT
          signature,round_id,action,status,signed_transaction,signed_sha256,
          last_valid_block_height,observed_slot,finalized_floor_slot,
          finalized_floor_height,finalized_floor_hash,absence_digest,
          absence_terminal_slot,absence_terminal_height,receipt_sha256,
          receipt_slot,receipt_fee_lamports,failure_acknowledged_at,created_at
          FROM mixed_v4_settlement_attempts;
        DROP TABLE mixed_v4_settlement_attempts;
        ALTER TABLE mixed_v4_settlement_attempts_new RENAME TO
          mixed_v4_settlement_attempts;
        CREATE UNIQUE INDEX mixed_v4_one_pending
          ON mixed_v4_settlement_attempts(status) WHERE status='pending';`);
        this.store.db.exec("COMMIT");
      } catch (error) {
        this.store.db.exec("ROLLBACK");
        throw error;
      }
    }
    const identity = JSON.stringify({ programId: this.planner.programId.toBase58(),
      operator: this.operator.publicKey.toBase58(),
      ...this.planner.candidateIdentity });
    const saved = this.store.db.prepare("SELECT identity,halt_reason FROM mixed_v4_settlement_meta WHERE id=1")
      .get() as { identity: string; halt_reason: string | null } | undefined;
    if (!saved) this.store.db.prepare("INSERT INTO mixed_v4_settlement_meta(id,identity) VALUES (1,?)")
      .run(identity);
    else if (saved.identity !== identity) throw new Error("mixed V4 journal identity differs from configured operator or deployment");
    const unresolvedFailures = this.store.db.prepare(`SELECT signature
      FROM mixed_v4_settlement_attempts WHERE status='finalized_failure'
      AND failure_acknowledged_at IS NULL`).all() as Array<{ signature: string }>;
    if (unresolvedFailures.length > 0 && !saved?.halt_reason) {
      this.store.db.prepare(`UPDATE mixed_v4_settlement_meta SET halt_reason=?
        WHERE id=1`).run(FINALIZED_FAILURE_HALT);
    }
    const absent = this.store.db.prepare(`SELECT signature FROM mixed_v4_settlement_attempts
      WHERE status='proven_absent'`).all() as Array<{ signature: string }>;
    const headers = this.store.db.prepare(`SELECT COUNT(*) AS count
      FROM mixed_v4_settlement_absence_transcripts`).get() as { count: number };
    const blockTotals = this.store.db.prepare(`SELECT COUNT(*) AS count FROM
      mixed_v4_settlement_absence_blocks`).get() as { count: number };
    const committedBlocks = this.store.db.prepare(`SELECT
      COALESCE(SUM(block_count),0) AS count FROM
      mixed_v4_settlement_absence_transcripts`).get() as { count: number };
    if (headers.count !== absent.length ||
        blockTotals.count !== committedBlocks.count) {
      throw new Error("mixed V4 absence transcript cardinality differs");
    }
    for (const row of absent) {
      auditMixedV4SettlementAbsence(this.store, row.signature, {
        network: this.planner.candidateIdentity.network,
        programId: this.planner.programId.toBase58(),
        programDataSha256: this.planner.candidateIdentity.programDataSha256,
        operator: this.operator.publicKey.toBase58(),
      });
    }
    this.pending(); // Verify persisted signed bytes before this process can sign.
  }

  private halt(reason: string): never {
    this.store.db.prepare("UPDATE mixed_v4_settlement_meta SET halt_reason=? WHERE id=1")
      .run(reason);
    throw new Error(`mixed V4 settlement halted: ${reason}`);
  }

  private requireReady(): void {
    const row = this.store.db.prepare("SELECT halt_reason FROM mixed_v4_settlement_meta WHERE id=1")
      .get() as { halt_reason: string | null } | undefined;
    if (!row || row.halt_reason) throw new Error("mixed V4 settlement journal is halted or unavailable");
    if (!this.assertLease()) throw new Error("mixed V4 settlement operator lease is not held");
  }

  /** The controller's round-opening preflight also checks the durable journal.
   * An unresolved signature cannot be skipped just because no local settlement
   * candidate survived a restart. */
  async assertUnopenedRoundScans(roundId: string, minContextSlot: string): Promise<void> {
    if (this.busy) throw new Error("mixed V4 settlement executor is already running");
    this.busy = true;
    try {
      this.requireReady();
      if (this.pending()) throw new Error("mixed V4 signed settlement remains unresolved");
      await this.planner.assertUnopenedRoundScans(roundId, minContextSlot);
      this.requireReady();
      if (this.pending()) throw new Error("mixed V4 signed settlement appeared during preflight");
    } finally { this.busy = false; }
  }

  private pending(): JournalRow | null {
    const rows = this.store.db.prepare(`SELECT signature,round_id,action,status,
      signed_transaction,signed_sha256,last_valid_block_height,observed_slot
      ,finalized_floor_slot,finalized_floor_height,finalized_floor_hash
      FROM mixed_v4_settlement_attempts WHERE status='pending'`).all() as JournalRow[];
    if (rows.length > 1) this.halt("more than one unresolved signed attempt");
    const row = rows[0];
    if (!row) return null;
    try {
      const bytes = Buffer.from(row.signed_transaction);
      const tx = Transaction.from(bytes);
      const roundId = BigInt(row.round_id);
      const roundSeed = Buffer.alloc(8);
      if (roundId > 0xffff_ffff_ffff_ffffn) throw new Error("round id outside u64");
      roundSeed.writeBigUInt64LE(roundId);
      const round = PublicKey.findProgramAddressSync([
        Buffer.from("round"), roundSeed,
      ], this.planner.programId)[0];
      const terminalInstructions = tx.instructions.filter((ix) =>
        ix.programId.equals(this.planner.programId));
      if (!tx.serialize().equals(bytes) || !tx.verifySignatures() ||
          !tx.feePayer?.equals(this.operator.publicKey) ||
          tx.signatures.length !== 1 || !tx.signature ||
          base58(tx.signature) !== row.signature ||
          digest(bytes) !== row.signed_sha256 ||
          !/^(0|[1-9][0-9]*)$/.test(row.round_id) ||
          (row.action !== "settle" && row.action !== "refund") ||
          !Number.isSafeInteger(row.last_valid_block_height) ||
          row.last_valid_block_height < 0 ||
          !Number.isSafeInteger(row.observed_slot) || row.observed_slot < 0 ||
          ([row.finalized_floor_slot, row.finalized_floor_height,
            row.finalized_floor_hash].filter((value) => value !== null).length !== 0 &&
           [row.finalized_floor_slot, row.finalized_floor_height,
            row.finalized_floor_hash].filter((value) => value !== null).length !== 3) ||
          (row.finalized_floor_slot !== null &&
            (!Number.isSafeInteger(row.finalized_floor_slot) ||
             !Number.isSafeInteger(row.finalized_floor_height) ||
             row.finalized_floor_slot < 0 ||
             row.finalized_floor_height! < 0 ||
             row.finalized_floor_height! >= row.last_valid_block_height ||
             typeof row.finalized_floor_hash !== "string" ||
             new PublicKey(row.finalized_floor_hash).toBase58() !==
               row.finalized_floor_hash)) ||
          tx.instructions.length < 1 || tx.instructions.length > 5 ||
          terminalInstructions.length < 1 || terminalInstructions.length > 4 ||
          terminalInstructions.some((ix) => !ix.keys[2]?.pubkey.equals(round) ||
            ix.data.length !== (row.action === "settle" ? 16 : 8) ||
            !TERMINAL_ABI[row.action as "settle" | "refund"]
              .has(ix.data.subarray(0, 8).toString("hex"))) ||
          tx.instructions.some((ix) => !ix.programId.equals(this.planner.programId) &&
            !ix.programId.equals(ComputeBudgetProgram.programId))) {
        this.halt("persisted signed attempt is malformed");
      }
    } catch { this.halt("persisted signed attempt is malformed"); }
    return row;
  }

  private async sendSaved(row: JournalRow): Promise<MixedV4SettlementResult> {
    this.requireReady();
    await this.planner.assertCurrentDeployment();
    this.requireReady();
    let returned: string;
    try {
      returned = await this.connection.sendRawTransaction(
        Buffer.from(row.signed_transaction), { skipPreflight: false, maxRetries: 0 });
    } catch {
      return { kind: "submission_unknown", roundId: row.round_id, signature: row.signature };
    }
    if (returned !== row.signature) this.halt("transport returned a different signature");
    return { kind: "submitted", roundId: row.round_id, signature: row.signature };
  }

  private async reconcile(row: JournalRow): Promise<MixedV4SettlementResult> {
    let receipt: Awaited<ReturnType<typeof checkMixedV4SettlementReceipt>>;
    try {
      receipt = await checkMixedV4SettlementReceipt(row.signed_transaction,
        row.signature, row.observed_slot, this.planner.candidateIdentity.network,
        this.receiptRpcs);
    } catch {
      this.halt("independent finalized receipt review failed; reconcile manually");
    }
    if (receipt.kind !== "pending") {
      const kind = receipt.kind;
      try {
        this.store.db.exec("BEGIN IMMEDIATE");
        const changed = this.store.db.prepare(`UPDATE mixed_v4_settlement_attempts
          SET status=?,receipt_sha256=?,receipt_slot=?,receipt_fee_lamports=?
          WHERE signature=? AND status='pending'`).run(kind,
          receipt.receiptSha256, receipt.slot, receipt.feeLamports,
          row.signature);
        if (changed.changes !== 1) throw new Error("pending attempt changed");
        if (kind === "finalized_failure") {
          this.store.db.prepare(`UPDATE mixed_v4_settlement_meta
            SET halt_reason=? WHERE id=1`).run(FINALIZED_FAILURE_HALT);
        }
        this.store.db.exec("COMMIT");
      } catch {
        if (this.store.db.isTransaction) this.store.db.exec("ROLLBACK");
        this.halt("finalized receipt could not be durably recorded");
      }
      return { kind, roundId: row.round_id, signature: row.signature };
    }
    const tx = Transaction.from(Buffer.from(row.signed_transaction));
    const [height, validity] = await Promise.all([
      this.connection.getBlockHeight("processed"),
      this.connection.isBlockhashValid(tx.recentBlockhash!, { commitment: "processed" }),
    ]);
    if (!Number.isSafeInteger(height) || height < 0 ||
        !Number.isSafeInteger(validity.context.slot) ||
        validity.context.slot < row.observed_slot ||
        height > row.last_valid_block_height || !validity.value) {
      this.halt("signed attempt expired or blockhash evidence is unavailable; reconcile manually");
    }
    if (receipt.seenStatus) return { kind: "pending", roundId: row.round_id, signature: row.signature };
    return this.sendSaved(row);
  }

  /** A failed finalized transaction keeps automatic signing halted. An
   * operator may resume only after explicitly naming its receipt digest and
   * repeating the two-provider receipt and deployment review. */
  async acknowledgeFinalizedFailure(signature: string,
    expectedReceiptSha256: string): Promise<void> {
    if (this.busy) throw new Error("mixed V4 settlement executor is already running");
    this.busy = true;
    try {
      if (!this.assertLease()) throw new Error("mixed V4 settlement operator lease is not held");
      if (!/^[0-9a-f]{64}$/.test(expectedReceiptSha256)) {
        throw new Error("mixed V4 failure acknowledgment needs an exact receipt SHA-256");
      }
      const meta = this.store.db.prepare(`SELECT halt_reason FROM
        mixed_v4_settlement_meta WHERE id=1`).get() as {
          halt_reason: string | null } | undefined;
      const failures = this.store.db.prepare(`SELECT signature,signed_transaction,
        signed_sha256,observed_slot,receipt_sha256,receipt_slot,
        receipt_fee_lamports FROM mixed_v4_settlement_attempts
        WHERE status='finalized_failure' AND failure_acknowledged_at IS NULL`)
        .all() as Array<{ signature: string; signed_transaction: Uint8Array;
          signed_sha256: string; observed_slot: number;
          receipt_sha256: string | null; receipt_slot: number | null;
          receipt_fee_lamports: number | null }>;
      if (meta?.halt_reason !== FINALIZED_FAILURE_HALT ||
          failures.length !== 1 || failures[0]!.signature !== signature ||
          failures[0]!.receipt_sha256 !== expectedReceiptSha256 ||
          digest(failures[0]!.signed_transaction) !== failures[0]!.signed_sha256 ||
          this.pending()) {
        throw new Error("mixed V4 finalized failure journal differs from acknowledgment");
      }
      const row = failures[0]!;
      await this.planner.assertCurrentDeployment();
      if (!this.assertLease()) throw new Error("mixed V4 settlement operator lease is not held");
      const receipt = await checkMixedV4SettlementReceipt(row.signed_transaction,
        signature, row.observed_slot, this.planner.candidateIdentity.network,
        this.receiptRpcs);
      if (receipt.kind !== "finalized_failure" ||
          receipt.receiptSha256 !== expectedReceiptSha256 ||
          receipt.slot !== row.receipt_slot ||
          receipt.feeLamports !== row.receipt_fee_lamports) {
        throw new Error("mixed V4 failed receipt differs from saved proof");
      }
      await this.planner.assertCurrentDeployment();
      if (!this.assertLease()) throw new Error("mixed V4 settlement operator lease is not held");
      try {
        this.store.db.exec("BEGIN IMMEDIATE");
        const updated = this.store.db.prepare(`UPDATE mixed_v4_settlement_attempts
          SET failure_acknowledged_at=? WHERE signature=?
          AND status='finalized_failure' AND failure_acknowledged_at IS NULL`)
          .run(Date.now(), signature);
        const cleared = this.store.db.prepare(`UPDATE mixed_v4_settlement_meta
          SET halt_reason=NULL WHERE id=1 AND halt_reason=?`)
          .run(FINALIZED_FAILURE_HALT);
        if (updated.changes !== 1 || cleared.changes !== 1) {
          throw new Error("mixed V4 failure acknowledgment changed concurrently");
        }
        this.store.db.exec("COMMIT");
      } catch {
        if (this.store.db.isTransaction) this.store.db.exec("ROLLBACK");
        this.halt("mixed V4 failure acknowledgment could not be committed");
      }
    } finally { this.busy = false; }
  }

  /** One call either reconciles the previous signed attempt or prepares and
   * broadcasts a new checked batch. It never replaces an uncertain signature. */
  async runOnce(roundId: string, minContextSlot?: string): Promise<MixedV4SettlementResult> {
    if (this.busy) throw new Error("mixed V4 settlement executor is already running");
    this.busy = true;
    try {
      this.requireReady();
      const prior = this.pending();
      if (prior) return await this.reconcile(prior);
      const scan = await this.planner.scanRound(roundId, minContextSlot);
      const prepared = await this.planner.prepareNextBatch(scan);
      if (prepared.length === 0) return { kind: "empty", roundId };
      if (prepared.length > 4 || scan.roundId !== roundId ||
          prepared.some((item) => !item.instruction.programId.equals(this.planner.programId))) {
        throw new Error("mixed V4 planner returned an invalid settlement batch");
      }
      const minimum = Number(scan.contextSlot);
      if (!Number.isSafeInteger(minimum) || minimum < 0) {
        throw new Error("mixed V4 planner returned an invalid context slot");
      }
      const latest = await this.connection.getLatestBlockhashAndContext({
        commitment: "confirmed", minContextSlot: minimum,
      });
      if (!Number.isSafeInteger(latest.context.slot) || latest.context.slot < minimum ||
          !Number.isSafeInteger(latest.value.lastValidBlockHeight) ||
          latest.value.lastValidBlockHeight < 0) {
        throw new Error("mixed V4 settlement blockhash is stale or invalid");
      }
      const tx = new Transaction({ feePayer: this.operator.publicKey,
        recentBlockhash: latest.value.blockhash });
      if (prepared.length > 1) tx.add(ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 }));
      for (const item of prepared) tx.add(item.instruction);
      const fee = (await this.connection.getFeeForMessage(tx.compileMessage(), "confirmed")).value;
      const balance = await this.connection.getBalance(this.operator.publicKey, "confirmed");
      if (fee === null || !Number.isSafeInteger(fee) || fee < 0 ||
          !Number.isSafeInteger(balance) || balance < fee + this.reserveLamports) {
        throw new Error("mixed V4 operator cannot cover settlement fee and reserve");
      }
      await this.planner.assertCurrentDeployment();
      this.requireReady();
      const floor = await pairedFinalizedFloor(this.receiptRpcs,
        BigInt(latest.context.slot), BigInt(latest.value.lastValidBlockHeight),
        1n, false);
      if (floor.finalizedFloorBlockHeight >=
          BigInt(latest.value.lastValidBlockHeight)) {
        throw new Error("mixed V4 finalized pre-signing floor reached blockhash expiry");
      }
      if (this.planner.candidateIdentity.network === "devnet") {
        await pinnedProgramDataForIdentity(this.receiptRpcs[0],
          this.receiptRpcs[1], {
            programId: this.planner.programId.toBase58(),
            programDataSha256: this.planner.candidateIdentity.programDataSha256,
          }, Number(floor.finalizedFloorSlot));
      }
      await this.planner.assertCurrentDeployment();
      this.requireReady();
      tx.sign(this.operator);
      const bytes = tx.serialize();
      if (bytes.length > 1_232 || !tx.signature || !tx.verifySignatures()) {
        this.halt("signed settlement transaction is invalid");
      }
      const signature = base58(tx.signature);
      const row: JournalRow = { signature, round_id: roundId,
        action: scan.action, status: "pending", signed_transaction: bytes,
        signed_sha256: digest(bytes),
        last_valid_block_height: latest.value.lastValidBlockHeight,
        observed_slot: latest.context.slot,
        finalized_floor_slot: Number(floor.finalizedFloorSlot),
        finalized_floor_height: Number(floor.finalizedFloorBlockHeight),
        finalized_floor_hash: floor.finalizedFloorBlockhash };
      try {
        this.store.db.exec("BEGIN IMMEDIATE");
        if (this.pending()) this.halt("a signed attempt appeared before persistence");
        this.store.db.prepare(`INSERT INTO mixed_v4_settlement_attempts
          (signature,round_id,action,status,signed_transaction,signed_sha256,
            last_valid_block_height,observed_slot,finalized_floor_slot,
            finalized_floor_height,finalized_floor_hash,created_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(row.signature, row.round_id, row.action,
          row.status, row.signed_transaction, row.signed_sha256,
          row.last_valid_block_height, row.observed_slot,
          row.finalized_floor_slot, row.finalized_floor_height,
          row.finalized_floor_hash, Date.now());
        this.store.db.exec("COMMIT");
      } catch {
        if (this.store.db.isTransaction) this.store.db.exec("ROLLBACK");
        this.halt("signed settlement bytes could not be durably persisted");
      }
      return await this.sendSaved(row);
    } finally { this.busy = false; }
  }

  /** A full finalized archive scan can clear only the exact saved signature.
   * Legacy attempts without a pre-signing floor stay halted for review. */
  async recoverExpiredAttempt(signature: string) {
    if (this.busy) throw new Error("mixed V4 settlement executor is already running");
    this.busy = true;
    try {
      if (!this.assertLease()) {
        throw new Error("mixed V4 settlement operator lease is not held");
      }
      const row = this.pending();
      if (!row || row.signature !== signature) {
        throw new Error("mixed V4 pending signature differs from recovery request");
      }
      const meta = this.store.db.prepare(`SELECT halt_reason FROM
        mixed_v4_settlement_meta WHERE id=1`).get() as {
          halt_reason: string | null } | undefined;
      if (!meta || ![
        "signed attempt expired or blockhash evidence is unavailable; reconcile manually",
        "mixed V4 archival absence scan in progress",
      ].includes(meta.halt_reason ?? "")) {
        throw new Error("mixed V4 archival recovery requires an expired-attempt halt");
      }
      this.store.db.prepare(`UPDATE mixed_v4_settlement_meta SET halt_reason=?
        WHERE id=1`).run("mixed V4 archival absence scan in progress");
      await this.planner.assertCurrentDeployment();
      const result = await proveAndResolveMixedV4SettlementAbsence(this.store,
        signature, { network: this.planner.candidateIdentity.network,
          programId: this.planner.programId.toBase58(),
          programDataSha256: this.planner.candidateIdentity.programDataSha256,
          operator: this.operator.publicKey.toBase58() },
        this.receiptRpcs, this.assertLease);
      return result;
    } finally { this.busy = false; }
  }
}
