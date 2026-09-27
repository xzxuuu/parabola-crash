import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { PublicKey, type ParsedTransactionWithMeta } from "@solana/web3.js";
import { indexableV3Placements, signedMessageShape,
  type CampaignChainReader, type DurableReferralPlacementLookup, type Placed } from "./referral-campaign-chain.ts";
import type { CampaignPolicy } from "./referral-campaign.ts";

const SIGNATURE = /^[1-9A-HJ-NP-Za-km-z]{64,88}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const MAX_ADVANCE_SLOTS = 2000;

interface IndexBlock {
  slot: number;
  parentSlot: number;
  blockhash: string;
  previousBlockhash: string;
  digest: string;
  transactions: Array<{
    signature: string;
    index: number;
    messageHash: string;
    succeeded: boolean;
    relevant: boolean;
    parsed: ParsedTransactionWithMeta;
  }>;
}

interface CursorRow {
  namespace: string;
  genesis_hash: string;
  program_id: string;
  vault_address: string;
  activation_slot: number;
  programdata_sha256: string;
  covered_slot: number;
  last_block_slot: number | null;
  last_blockhash: string | null;
}

interface PlacementRow {
  signature: string;
  instruction_index: number;
  slot: number;
  transaction_slot: number;
  block_slot: number;
}

type IndexedPlacement = Placed & { signature: string };

export class ReferralPlacementIndexError extends Error {
  constructor(message: string) { super(message); this.name = "ReferralPlacementIndexError"; }
}

function fail(message: string): never { throw new ReferralPlacementIndexError(message); }

function canonicalKey(value: string): boolean {
  try { return new PublicKey(value).toBase58() === value; }
  catch { return false; }
}

function sortedSlots(value: unknown, start: number, end: number): value is number[] {
  return Array.isArray(value) && value.every((slot, index) =>
    Number.isSafeInteger(slot) && slot >= start && slot <= end &&
    (index === 0 || slot > value[index - 1]));
}

/** A checkpointed index of *all* successful V3 placement instructions from a
 * trusted activation slot. Block receipts hash every signed transaction;
 * transaction rows retain program-touching messages, and placement rows bind
 * one Bet PDA to one signature:instruction ordinal. It never infers an empty
 * range from address-history pages. */
export class DurableReferralPlacementIndex implements DurableReferralPlacementLookup {
  private readonly db: DatabaseSync;
  private readonly primary: CampaignChainReader;
  private readonly audit: CampaignChainReader;
  private readonly program: PublicKey;
  private readonly vaultAddress: string;
  private readonly activationSlot: number;
  private readonly genesisHash: string;
  private readonly programDataSha256: string;
  private readonly namespace: string;
  private queue: Promise<void> = Promise.resolve();
  private readinessReason: string | null = null;

  constructor(options: {
    db: DatabaseSync;
    primary: CampaignChainReader;
    audit: CampaignChainReader;
    policy: CampaignPolicy;
    genesisHash: string;
    activationSlot: number;
    reviewedProgramDataSha256: string;
  }) {
    const { db, primary, audit, policy, genesisHash, activationSlot } = options;
    const pin = options.reviewedProgramDataSha256.toLowerCase();
    if (!canonicalKey(genesisHash) || !canonicalKey(policy.playerProgramId) ||
        !canonicalKey(policy.houseVaultAddress) || !Number.isSafeInteger(activationSlot) ||
        activationSlot < 0 || BigInt(activationSlot) > policy.startsAtSlot ||
        !SHA256.test(pin) || primary === audit) {
      throw new ReferralPlacementIndexError("durable referral index requires an explicit activation slot, reviewed pin, and two providers");
    }
    this.db = db;
    this.primary = primary;
    this.audit = audit;
    this.program = new PublicKey(policy.playerProgramId);
    this.vaultAddress = policy.houseVaultAddress;
    this.activationSlot = activationSlot;
    this.genesisHash = genesisHash;
    this.programDataSha256 = pin;
    this.namespace = createHash("sha256").update("PARABOLA_REFERRAL_V3_PLACEMENT_INDEX_V1\n")
      .update([policy.network, genesisHash, policy.playerProgramId, policy.houseVaultAddress,
        String(activationSlot), pin].join(":"), "utf8").digest("hex");
    db.exec("CREATE TABLE IF NOT EXISTS referral_index_cursor (" +
      "namespace TEXT PRIMARY KEY, genesis_hash TEXT NOT NULL, program_id TEXT NOT NULL, " +
      "vault_address TEXT NOT NULL, activation_slot INTEGER NOT NULL, programdata_sha256 TEXT NOT NULL, " +
      "covered_slot INTEGER NOT NULL, last_block_slot INTEGER, last_blockhash TEXT);" +
      "CREATE TABLE IF NOT EXISTS referral_index_blocks (" +
      "namespace TEXT NOT NULL, slot INTEGER NOT NULL, parent_slot INTEGER NOT NULL, " +
      "blockhash TEXT NOT NULL, previous_blockhash TEXT NOT NULL, " +
      "transaction_count INTEGER NOT NULL, digest TEXT NOT NULL, " +
      "PRIMARY KEY(namespace,slot));" +
      "CREATE TABLE IF NOT EXISTS referral_index_transactions (" +
      "namespace TEXT NOT NULL, signature TEXT NOT NULL, slot INTEGER NOT NULL, " +
      "transaction_index INTEGER NOT NULL, message_hash TEXT NOT NULL, succeeded INTEGER NOT NULL, " +
      "PRIMARY KEY(namespace,signature), UNIQUE(namespace,slot,transaction_index));" +
      "CREATE TABLE IF NOT EXISTS referral_index_placements (" +
      "namespace TEXT NOT NULL, bet_address TEXT NOT NULL, signature TEXT NOT NULL, " +
      "instruction_index INTEGER NOT NULL, slot INTEGER NOT NULL, round_address TEXT NOT NULL, " +
      "owner TEXT NOT NULL, stake_lamports TEXT NOT NULL, max_cashout_bps INTEGER NOT NULL, " +
      "PRIMARY KEY(namespace,bet_address), UNIQUE(namespace,signature,instruction_index));");
    db.prepare("INSERT OR IGNORE INTO referral_index_cursor VALUES (?,?,?,?,?,?,?,?,?)")
      .run(this.namespace, genesisHash, policy.playerProgramId, policy.houseVaultAddress,
        activationSlot, pin, activationSlot - 1, null, null);
    this.cursor();
  }

  private cursor(): CursorRow {
    const row = this.db.prepare("SELECT * FROM referral_index_cursor WHERE namespace = ?")
      .get(this.namespace) as unknown as CursorRow | undefined;
    if (!row || row.namespace !== this.namespace || row.genesis_hash !== this.genesisHash ||
        row.program_id !== this.program.toBase58() || row.vault_address !== this.vaultAddress ||
        row.activation_slot !== this.activationSlot || row.programdata_sha256 !== this.programDataSha256 ||
        !Number.isSafeInteger(row.covered_slot) || row.covered_slot < this.activationSlot - 1 ||
        (row.last_block_slot !== null && (!Number.isSafeInteger(row.last_block_slot) ||
          row.last_block_slot < this.activationSlot || row.last_block_slot > row.covered_slot ||
          !row.last_blockhash || !canonicalKey(row.last_blockhash))) ||
        (row.last_block_slot === null && row.last_blockhash !== null)) {
      fail("durable referral index cursor is corrupt or belongs to another deployment");
    }
    return row;
  }

  status(): { activationSlot: number; coveredThroughSlot: number; lastProducedSlot: number | null;
    lastBlockhash: string | null; readinessReason: string | null } {
    const row = this.cursor();
    return { activationSlot: this.activationSlot, coveredThroughSlot: row.covered_slot,
      lastProducedSlot: row.last_block_slot, lastBlockhash: row.last_blockhash,
      readinessReason: this.readinessReason };
  }

  lookup(betAddress: string, settlementSlot: number): {
    signature: string; instructionIndex: number; slot: number;
  } | null {
    if (!canonicalKey(betAddress) || !Number.isSafeInteger(settlementSlot) ||
        settlementSlot <= this.activationSlot || this.cursor().covered_slot < settlementSlot - 1) return null;
    const row = this.db.prepare("SELECT p.signature,p.instruction_index,p.slot," +
      "t.slot AS transaction_slot,b.slot AS block_slot FROM referral_index_placements p " +
      "JOIN referral_index_transactions t ON t.namespace = p.namespace AND t.signature = p.signature " +
      "AND t.succeeded = 1 " +
      "JOIN referral_index_blocks b ON b.namespace = p.namespace AND b.slot = p.slot " +
      "WHERE p.namespace = ? AND p.bet_address = ?")
      .get(this.namespace, betAddress) as unknown as PlacementRow | undefined;
    if (!row || !SIGNATURE.test(row.signature) || !Number.isSafeInteger(row.instruction_index) ||
        row.instruction_index < 0 || !Number.isSafeInteger(row.slot) ||
        row.slot < this.activationSlot || row.slot >= settlementSlot ||
        row.transaction_slot !== row.slot || row.block_slot !== row.slot) return null;
    return { signature: row.signature, instructionIndex: row.instruction_index, slot: row.slot };
  }

  ensureThrough(endSlot: number): Promise<boolean> {
    const task = this.queue.then(async () => {
      try { return await this.advanceOnce(endSlot); }
      catch (error) {
        const reason = error instanceof ReferralPlacementIndexError ? error.message
          : "archival referral index RPC or SQLite read failed";
        this.readinessReason = reason;
        throw error instanceof ReferralPlacementIndexError ? error : new ReferralPlacementIndexError(reason);
      }
    });
    this.queue = task.then(() => undefined, () => undefined);
    return task;
  }

  private async readBlock(slot: number): Promise<IndexBlock> {
    if (!this.primary.getParsedBlock || !this.audit.getParsedBlock) {
      fail("both archival RPCs must provide full finalized blocks");
    }
    const config = { commitment: "finalized", maxSupportedTransactionVersion: 1,
      transactionDetails: "full", rewards: false } as const;
    const [primary, audit] = await Promise.all([
      this.primary.getParsedBlock(slot, config), this.audit.getParsedBlock(slot, config),
    ]);
    const valid = (value: unknown): value is {
      blockhash: string; previousBlockhash: string; parentSlot: number;
      transactions: Array<{ transaction: ParsedTransactionWithMeta["transaction"];
        meta: ParsedTransactionWithMeta["meta"] }>;
    } => !!value && typeof value === "object" &&
      canonicalKey((value as { blockhash: string }).blockhash) &&
      canonicalKey((value as { previousBlockhash: string }).previousBlockhash) &&
      Number.isSafeInteger((value as { parentSlot: number }).parentSlot) &&
      ((value as { parentSlot: number }).parentSlot < slot ||
        (slot === 0 && (value as { parentSlot: number }).parentSlot === 0)) &&
      Array.isArray((value as { transactions: unknown }).transactions);
    if (!valid(primary) || !valid(audit) || primary.blockhash !== audit.blockhash ||
        primary.previousBlockhash !== audit.previousBlockhash ||
        primary.parentSlot !== audit.parentSlot ||
        primary.transactions.length !== audit.transactions.length) {
      fail(`finalized block ${slot} differs between archival providers`);
    }
    const digest = createHash("sha256").update("PARABOLA_REFERRAL_BLOCK_RECEIPT_V1\n")
      .update(`${slot}:${primary.blockhash}:${primary.previousBlockhash}:${primary.parentSlot}\n`);
    const transactions: IndexBlock["transactions"] = [];
    const signatures = new Set<string>();
    for (const [index, item] of primary.transactions.entries()) {
      const other = audit.transactions[index];
      const signature = item.transaction?.signatures?.[0];
      if (!signature || !SIGNATURE.test(signature) || signatures.has(signature) ||
          other.transaction?.signatures?.[0] !== signature || !item.meta || !other.meta ||
          item.meta.err === undefined || other.meta.err === undefined ||
          (item.meta.err === null) !== (other.meta.err === null)) {
        fail(`finalized transaction list differs at block ${slot}`);
      }
      signatures.add(signature);
      let shape: string;
      let otherShape: string;
      try {
        const parsed = { slot, transaction: item.transaction, meta: item.meta } as ParsedTransactionWithMeta;
        const auditParsed = { slot, transaction: other.transaction, meta: other.meta } as ParsedTransactionWithMeta;
        shape = signedMessageShape(parsed);
        otherShape = signedMessageShape(auditParsed);
      } catch { fail(`malformed finalized transaction at block ${slot}`); }
      if (shape !== otherShape) fail(`signed transaction differs at block ${slot}`);
      const messageHash = createHash("sha256").update(shape).digest("hex");
      const succeeded = item.meta.err === null;
      digest.update(`${signature}:${succeeded ? 1 : 0}:${messageHash}\n`);
      const parsed = { slot, transaction: item.transaction, meta: item.meta } as ParsedTransactionWithMeta;
      const relevant = item.transaction.message.instructions.some((instruction) =>
        instruction.programId.equals(this.program));
      transactions.push({ signature, index, messageHash, succeeded, relevant, parsed });
    }
    return { slot, parentSlot: primary.parentSlot, blockhash: primary.blockhash,
      previousBlockhash: primary.previousBlockhash,
      digest: digest.digest("hex"), transactions };
  }

  private async verifyCheckpoint(cursor: CursorRow): Promise<void> {
    if (cursor.last_block_slot === null) return;
    const saved = this.db.prepare("SELECT blockhash,digest FROM referral_index_blocks " +
      "WHERE namespace = ? AND slot = ?").get(this.namespace, cursor.last_block_slot) as
      { blockhash: string; digest: string } | undefined;
    if (!saved || saved.blockhash !== cursor.last_blockhash || !SHA256.test(saved.digest)) {
      fail("durable referral index checkpoint is missing or corrupt");
    }
    const live = await this.readBlock(cursor.last_block_slot);
    if (live.blockhash !== saved.blockhash || live.digest !== saved.digest) {
      fail("finalized referral checkpoint rolled back or disagrees with stored block receipt");
    }
  }

  private persistBlock(expectedCovered: number, block: IndexBlock, placements: IndexedPlacement[]): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (this.cursor().covered_slot !== expectedCovered) fail("concurrent referral index cursor update");
      this.db.prepare("INSERT INTO referral_index_blocks VALUES (?,?,?,?,?,?,?)")
        .run(this.namespace, block.slot, block.parentSlot, block.blockhash, block.previousBlockhash,
          block.transactions.length, block.digest);
      const insertTransaction = this.db.prepare("INSERT INTO referral_index_transactions VALUES (?,?,?,?,?,?)");
      for (const tx of block.transactions.filter((item) => item.relevant)) {
        insertTransaction.run(this.namespace, tx.signature, block.slot, tx.index,
          tx.messageHash, tx.succeeded ? 1 : 0);
      }
      const insertPlacement = this.db.prepare("INSERT INTO referral_index_placements VALUES (?,?,?,?,?,?,?,?,?)");
      for (const placement of placements) {
        const tx = block.transactions.find((item) => item.parsed.transaction.message.instructions[placement.index] &&
          item.parsed.transaction.message.instructions[placement.index].programId.equals(this.program) &&
          item.succeeded && item.relevant && item.parsed.slot === block.slot &&
          item.signature === placement.signature);
        if (!tx) fail("placement receipt has no successful indexed transaction");
        insertPlacement.run(this.namespace, placement.bet, tx.signature, placement.index,
          block.slot, placement.round, placement.owner, placement.stake.toString(), placement.maxCashoutBps);
      }
      this.db.prepare("UPDATE referral_index_cursor SET covered_slot = ?, last_block_slot = ?, " +
        "last_blockhash = ? WHERE namespace = ?")
        .run(block.slot, block.slot, block.blockhash, this.namespace);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      if (error instanceof ReferralPlacementIndexError) throw error;
      throw new ReferralPlacementIndexError("duplicate or corrupt durable referral placement receipt: " +
        (error instanceof Error ? error.message : String(error)));
    }
  }

  private markCovered(expectedCovered: number, endSlot: number): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (this.cursor().covered_slot !== expectedCovered) fail("concurrent referral index cursor update");
      this.db.prepare("UPDATE referral_index_cursor SET covered_slot = ? WHERE namespace = ?")
        .run(endSlot, this.namespace);
      this.db.exec("COMMIT");
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }

  private async advanceOnce(endSlot: number): Promise<boolean> {
    if (!Number.isSafeInteger(endSlot) || endSlot < this.activationSlot) {
      fail("referral index target precedes its trusted V3 activation slot");
    }
    if (!this.primary.getSlot || !this.audit.getSlot || !this.primary.getFirstAvailableBlock ||
        !this.audit.getFirstAvailableBlock || !this.primary.getBlocks || !this.audit.getBlocks) {
      fail("both archival RPCs must provide finalized block ranges and pruning bounds");
    }
    const cursor = this.cursor();
    await this.verifyCheckpoint(cursor);
    if (cursor.covered_slot >= endSlot) { this.readinessReason = null; return true; }
    const start = cursor.covered_slot + 1;
    const end = Math.min(endSlot, cursor.covered_slot + MAX_ADVANCE_SLOTS);
    const [head, auditHead, first, auditFirst, slots, auditSlots] = await Promise.all([
      this.primary.getSlot("finalized"), this.audit.getSlot("finalized"),
      this.primary.getFirstAvailableBlock(), this.audit.getFirstAvailableBlock(),
      this.primary.getBlocks(start, end, "finalized"),
      this.audit.getBlocks(start, end, "finalized"),
    ]);
    if (!Number.isSafeInteger(head) || !Number.isSafeInteger(auditHead) ||
        head <= end || auditHead <= end) {
      this.readinessReason = `both finalized heads must pass slot ${end}`;
      return false;
    }
    if (!Number.isSafeInteger(first) || !Number.isSafeInteger(auditFirst) ||
        first > start || auditFirst > start) {
      fail("finalized referral placement history has been pruned");
    }
    if (!sortedSlots(slots, start, end) || !sortedSlots(auditSlots, start, end) ||
        JSON.stringify(slots) !== JSON.stringify(auditSlots)) {
      fail("finalized produced-slot history differs between archival providers");
    }
    const lookaheadEnd = Math.min(head, auditHead, end + MAX_ADVANCE_SLOTS);
    const [next, auditNext] = await Promise.all([
      this.primary.getBlocks(end + 1, lookaheadEnd, "finalized"),
      this.audit.getBlocks(end + 1, lookaheadEnd, "finalized"),
    ]);
    if (!sortedSlots(next, end + 1, lookaheadEnd) ||
        !sortedSlots(auditNext, end + 1, lookaheadEnd) ||
        JSON.stringify(next) !== JSON.stringify(auditNext)) {
      fail("finalized referral lookahead differs between archival providers");
    }
    if (next.length === 0) {
      this.readinessReason = `finalized lookahead block is unavailable after slot ${end}`;
      return false;
    }
    const lookahead = await this.readBlock(next[0]);
    let covered = cursor.covered_slot;
    let lastProduced = cursor.last_block_slot;
    let lastBlockhash = cursor.last_blockhash;
    for (const slot of slots) {
      const block = await this.readBlock(slot);
      if (lastProduced === null ? block.parentSlot >= this.activationSlot
        : block.parentSlot !== lastProduced || block.previousBlockhash !== lastBlockhash) {
        fail(`finalized referral block gap before slot ${slot}`);
      }
      const placements: IndexedPlacement[] = [];
      for (const tx of block.transactions) {
        if (!tx.succeeded || !tx.relevant) continue;
        const found = await indexableV3Placements(tx.parsed, this.program, this.vaultAddress,
          this.primary, this.audit);
        if (!found) fail(`V3 placement is ambiguous or unprovable at slot ${slot}`);
        placements.push(...found.map((item) => ({ ...item, signature: tx.signature })));
      }
      this.persistBlock(covered, block, placements);
      covered = slot;
      lastProduced = slot;
      lastBlockhash = block.blockhash;
    }
    if (lastProduced === null ? lookahead.parentSlot >= this.activationSlot
      : lookahead.parentSlot !== lastProduced || lookahead.previousBlockhash !== lastBlockhash) {
      fail(`finalized referral block gap after slot ${lastProduced}`);
    }
    if (covered < end) this.markCovered(covered, end);
    if (end < endSlot) {
      this.readinessReason = `indexed through slot ${end}; target slot ${endSlot} remains`;
      return false;
    }
    this.readinessReason = null;
    return true;
  }
}
