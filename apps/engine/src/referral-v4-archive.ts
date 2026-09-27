import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { PublicKey, SystemProgram, type AccountInfo, type ParsedTransactionWithMeta,
  type RpcResponseAndContext } from "@solana/web3.js";
import { OWNER_EPOCH_VOLUME_V4_ACCOUNT_BYTES, REFERRAL_EPOCH_V4_ACCOUNT_BYTES,
  REFERRAL_ESCROW_V4_ACCOUNT_BYTES } from "./referral-v4-settlement.ts";

/** Independent source-only V4 receipt archive. Its records are not V3
 * campaign evidence and are not connected to the live game or paid awards. */
const BASE58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const SIGNATURE = /^[1-9A-HJ-NP-Za-km-z]{64,88}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const U64_MAX = (1n << 64n) - 1n;
const MAX_ADVANCE_SLOTS = 2000;
const MAX_REPLAY_PLACEMENTS = 100_000;
const BINDING_BYTES = 81;
const PLAY_ACCOUNT_BYTES = 81;
const PLACE_DISC = createHash("sha256").update("global:place_referral_bet_v4").digest().subarray(0, 8);
const PLACE_PLAY_DISC = createHash("sha256").update("global:place_referral_play_bet_v4").digest().subarray(0, 8);
const OPEN_ROUND_DISC = createHash("sha256").update("global:open_round").digest().subarray(0, 8);
const REVEAL_ROUND_DISC = createHash("sha256").update("global:reveal_round").digest().subarray(0, 8);
const CANCEL_ROUND_DISC = createHash("sha256").update("global:cancel_round").digest().subarray(0, 8);
const SETTLE_V4_DISC = createHash("sha256").update("global:settle_referral_bet_v4").digest().subarray(0, 8);
const REFUND_V4_DISC = createHash("sha256").update("global:refund_referral_bet_v4").digest().subarray(0, 8);
const SETTLE_PLAY_V4_DISC = createHash("sha256").update("global:settle_referral_play_bet_v4").digest().subarray(0, 8);
const REFUND_PLAY_V4_DISC = createHash("sha256").update("global:refund_referral_play_bet_v4").digest().subarray(0, 8);
const PUBLISH_V4_DISC = createHash("sha256").update("global:publish_referral_epoch_v4").digest().subarray(0, 8);
const ENTROPY_CAPTURE_WINDOW = 450n;
const REVEAL_GRACE_SLOTS = 160n;
const REFERRAL_FINALITY_DELAY_SLOTS = 32n;
const UPGRADEABLE_LOADER = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
const disc = (name: string) => createHash("sha256").update(`account:${name}`).digest().subarray(0, 8);

function u64(value: bigint): Buffer {
  if (value < 0n || value > U64_MAX) fail("V4 replay integer exceeds u64");
  const out = Buffer.alloc(8);
  out.writeBigUInt64LE(value);
  return out;
}

function u128(value: bigint): Buffer {
  if (value < 0n || value > (1n << 128n) - 1n) fail("V4 replay integer exceeds u128");
  return Buffer.concat([u64(value & U64_MAX), u64(value >> 64n)]);
}

function le128(bytes: Buffer, offset: number): bigint {
  return bytes.readBigUInt64LE(offset) + (bytes.readBigUInt64LE(offset + 8) << 64n);
}

function orderedAfter(left: { slot: number; transactionIndex: number; instructionIndex: number },
  right: { slot: number; transactionIndex: number; instructionIndex: number }): boolean {
  return left.slot > right.slot || (left.slot === right.slot &&
    (left.transactionIndex > right.transactionIndex ||
      (left.transactionIndex === right.transactionIndex && left.instructionIndex > right.instructionIndex)));
}

export interface V4ArchiveReader {
  getGenesisHash(): Promise<string>;
  getSlot(commitment: "finalized"): Promise<number>;
  getFirstAvailableBlock(): Promise<number>;
  getBlocks(startSlot: number, endSlot: number, commitment: "finalized"): Promise<number[]>;
  getParsedBlock(slot: number, config: {
    commitment: "finalized"; maxSupportedTransactionVersion: 1;
    transactionDetails: "full"; rewards: false;
  }): Promise<unknown>;
  getAccountInfoAndContext(address: PublicKey, commitment: "finalized"):
    Promise<RpcResponseAndContext<AccountInfo<Buffer> | null>>;
}

export interface V4PlacementReceipt {
  betAddress: string;
  signature: string;
  instructionIndex: number;
  placementSlot: number;
  roundAddress: string;
  escrowAddress: string;
  epochAddress: string;
  owner: string;
  referrer: string;
  nonce: bigint;
  stakeLamports: bigint;
  maxCashoutBps: number;
}

export interface V4PlayPlacementReceipt extends Omit<V4PlacementReceipt, "nonce"> {
  kind: "play-balance";
  playAddress: string;
  delegate: string;
  sponsor: string;
}

type AnyV4PlacementReceipt = V4PlacementReceipt | V4PlayPlacementReceipt;

function isPlayPlacement(receipt: AnyV4PlacementReceipt): receipt is V4PlayPlacementReceipt {
  return "kind" in receipt && receipt.kind === "play-balance";
}

export interface V4TerminalReplayOwner {
  owner: string;
  referrer: string;
  settledStakeLamports: bigint;
  earnedProtocolFeesLamports: bigint;
  refundedStakeLamports: bigint;
  openPendingBets: 0;
  pendingStakeLamports: 0n;
}

/** A bounded, source-only proof. The digest commits to independently read
 * finalized messages and the canonical owner/epoch aggregates; it is not a
 * payable approval and is never read by the live V2/V3 campaign paths. */
export interface V4TerminalReplayProof {
  escrowAddress: string;
  epochAddress: string;
  publicationSlot: number;
  coveredFromSlot: number;
  coverageDigest: string;
  replayDigest: string;
  placementCount: number;
  settlementCount: number;
  refundCount: number;
  settledStakeLamports: bigint;
  earnedProtocolFeesLamports: bigint;
  refundedStakeLamports: bigint;
  openPendingBets: 0;
  pendingStakeLamports: 0n;
  poolLamports: bigint;
  owners: V4TerminalReplayOwner[];
}

interface V4RoundReceipt {
  roundAddress: string;
  signature: string;
  instructionIndex: number;
  openingSlot: number;
  transactionIndex: number;
  roundId: bigint;
  startSlot: bigint;
  endSlot: bigint;
}

interface ArchiveBlock {
  slot: number; parentSlot: number; blockhash: string; previousBlockhash: string; digest: string;
  transactions: Array<{ signature: string; index: number; messageHash: string;
    signedShape: string; succeeded: boolean; relevant: boolean; parsed: ParsedTransactionWithMeta }>;
}

interface ArchiveBlockInput {
  blockhash: string; previousBlockhash: string; parentSlot: number;
  transactions: Array<{ transaction: ParsedTransactionWithMeta["transaction"];
    meta: ParsedTransactionWithMeta["meta"] }>;
}

interface ArchivedSignedShape {
  signatures: string[];
  recentBlockhash: string;
  accountKeys: Array<{ address: string; signer: boolean; writable: boolean }>;
  instructions: Array<{ program: string; accounts: string[] | null; data: string | null }>;
}

interface ArchivedRelevantTransaction {
  signature: string; index: number; succeeded: boolean; shape: ArchivedSignedShape;
}

function relevantMessageDigest(slot: number, rows: ReadonlyArray<{
  signature: string; index: number; messageHash: string; succeeded: boolean;
}>): string {
  const hash = createHash("sha256").update("PARABOLA_REFERRAL_V4_RELEVANT_MESSAGES_V1\n")
    .update(`${slot}:${rows.length}\n`);
  for (const row of rows) hash.update(`${row.index}:${row.signature}:` +
    `${row.succeeded ? 1 : 0}:${row.messageHash}\n`);
  return hash.digest("hex");
}

function producedWindowDigest(start: number, end: number, slots: readonly number[]): string {
  return createHash("sha256").update("PARABOLA_REFERRAL_V4_PRODUCED_WINDOW_V1\n")
    .update(`${start}:${end}:${slots.length}\n`).update(slots.join(","))
    .digest("hex");
}

function parseArchivedShape(value: string, signature: string, hash: string,
  program: string): ArchivedSignedShape {
  if (createHash("sha256").update(value).digest("hex") !== hash) {
    fail("V4 archived signed message hash differs from verified receipt");
  }
  let parsed: unknown;
  try { parsed = JSON.parse(value); }
  catch { fail("V4 archived signed message is malformed"); }
  if (!parsed || typeof parsed !== "object") fail("V4 archived signed message is malformed");
  const shape = parsed as ArchivedSignedShape;
  if (!Array.isArray(shape.signatures) || shape.signatures[0] !== signature ||
      !shape.signatures.every((item) => typeof item === "string" && SIGNATURE.test(item)) ||
      !canonicalKey(shape.recentBlockhash) || !Array.isArray(shape.accountKeys) ||
      !shape.accountKeys.every((item) => item && canonicalKey(item.address) &&
        typeof item.signer === "boolean" && typeof item.writable === "boolean") ||
      !Array.isArray(shape.instructions) || !shape.instructions.every((item) =>
        item && canonicalKey(item.program) &&
        (item.accounts === null || (Array.isArray(item.accounts) &&
          item.accounts.every((key) => canonicalKey(key)))) &&
        (item.data === null || typeof item.data === "string")) ||
      !shape.instructions.some((item) => item.program === program)) {
    fail("V4 archived signed message shape is invalid");
  }
  return shape;
}

interface CursorRow {
  namespace: string; genesis_hash: string; program_id: string; vault_address: string;
  deployment_slot: number; activation_slot: number; programdata_sha256: string;
  covered_slot: number; last_block_slot: number | null; last_blockhash: string | null;
}

export class ReferralV4ArchiveError extends Error {
  constructor(message: string) { super(message); this.name = "ReferralV4ArchiveError"; }
}

function fail(message: string): never { throw new ReferralV4ArchiveError(message); }

function canonicalKey(value: string): boolean {
  try { return new PublicKey(value).toBase58() === value; }
  catch { return false; }
}

function sortedSlots(value: unknown, start: number, end: number): value is number[] {
  return Array.isArray(value) && value.every((slot, index) =>
    Number.isSafeInteger(slot) && slot >= start && slot <= end &&
    (index === 0 || slot > value[index - 1]));
}

function decodeBase58(value: string): Buffer {
  if (!value || value.length > 512) throw new Error("invalid base58 instruction data");
  let number = 0n;
  for (const character of value) {
    const digit = BASE58.indexOf(character);
    if (digit < 0) throw new Error("invalid base58 instruction data");
    number = number * 58n + BigInt(digit);
  }
  const hex = number.toString(16);
  const bytes = number === 0n ? Buffer.alloc(0) : Buffer.from(hex.length % 2 ? "0" + hex : hex, "hex");
  return Buffer.concat([Buffer.alloc(value.match(/^1*/)?.[0].length ?? 0), bytes]);
}

function signedShape(tx: ParsedTransactionWithMeta): string {
  const message = tx.transaction.message;
  return JSON.stringify({
    signatures: tx.transaction.signatures,
    recentBlockhash: message.recentBlockhash,
    accountKeys: message.accountKeys.map((item) => ({
      address: item.pubkey.toBase58(), signer: item.signer, writable: item.writable,
    })),
    instructions: message.instructions.map((instruction) => ({
      program: instruction.programId.toBase58(),
      accounts: "accounts" in instruction ? instruction.accounts.map((item) => item.toBase58()) : null,
      data: "data" in instruction ? instruction.data : null,
    })),
  });
}

/** Compare only immutable bytes: account state and counters can move between
 * two finalized RPC reads, but attribution, policy, cohort and bumps cannot. */
async function immutableAccount(primary: V4ArchiveReader, audit: V4ArchiveReader,
  address: PublicKey, program: PublicKey, minimumSlot: number, name: string, size: number,
  spans: ReadonlyArray<readonly [number, number]>): Promise<Buffer> {
  const [one, two] = await Promise.all([
    primary.getAccountInfoAndContext(address, "finalized"),
    audit.getAccountInfoAndContext(address, "finalized"),
  ]);
  const valid = (response: RpcResponseAndContext<AccountInfo<Buffer> | null>) =>
    Number.isSafeInteger(response.context.slot) && response.context.slot >= minimumSlot &&
    response.value !== null && !response.value.executable && response.value.owner.equals(program) &&
    response.value.data.length === size && response.value.data.subarray(0, 8).equals(disc(name));
  if (!valid(one) || !valid(two)) fail(`V4 ${name} is unavailable from both finalized providers`);
  const left = one.value!.data;
  const right = two.value!.data;
  if (spans.some(([start, end]) => !left.subarray(start, end).equals(right.subarray(start, end)))) {
    fail(`V4 ${name} immutable attribution differs between finalized providers`);
  }
  return left;
}

export class SourceOnlyReferralV4Archive {
  private readonly db: DatabaseSync;
  private readonly primary: V4ArchiveReader;
  private readonly audit: V4ArchiveReader;
  private readonly program: PublicKey;
  private readonly vault: PublicKey;
  private readonly genesisHash: string;
  private readonly deploymentSlot: number;
  private readonly activationSlot: number;
  private readonly programDataSha256: string;
  private readonly namespace: string;
  private queue: Promise<void> = Promise.resolve();
  private readinessReason: string | null = null;

  constructor(options: { db: DatabaseSync; primary: V4ArchiveReader; audit: V4ArchiveReader;
    primaryProviderId: string; auditProviderId: string; programId: string; vaultAddress: string;
    genesisHash: string; deploymentSlot: number; activationSlot: number;
    reviewedProgramDataSha256: string }) {
    const { db, primary, audit, programId, vaultAddress, genesisHash, deploymentSlot,
      activationSlot } = options;
    const pin = options.reviewedProgramDataSha256.toLowerCase();
    if (primary === audit || !options.primaryProviderId || !options.auditProviderId ||
        options.primaryProviderId === options.auditProviderId ||
        !canonicalKey(programId) || !canonicalKey(vaultAddress) || !canonicalKey(genesisHash) ||
        !Number.isSafeInteger(deploymentSlot) || deploymentSlot < 0 ||
        !Number.isSafeInteger(activationSlot) || activationSlot !== deploymentSlot + 1 ||
        !SHA256.test(pin)) {
      throw new ReferralV4ArchiveError("V4 archive requires two independent providers and exact post-deployment activation pin");
    }
    const program = new PublicKey(programId);
    const expectedVault = PublicKey.findProgramAddressSync([Buffer.from("vault")], program)[0];
    if (expectedVault.toBase58() !== vaultAddress) fail("V4 archive vault is not canonical");
    this.db = db;
    this.primary = primary;
    this.audit = audit;
    this.program = program;
    this.vault = expectedVault;
    this.genesisHash = genesisHash;
    this.deploymentSlot = deploymentSlot;
    this.activationSlot = activationSlot;
    this.programDataSha256 = pin;
    // V3 starts a fresh post-activation scan. An older placement-only archive
    // cannot retroactively prove terminal messages after RPC pruning.
    this.namespace = createHash("sha256").update("PARABOLA_REFERRAL_V4_ARCHIVE_V4_MIXED_PLAY_JOURNAL\n")
      .update([genesisHash, programId, vaultAddress, deploymentSlot, activationSlot, pin].join(":"))
      .digest("hex");
    db.exec("CREATE TABLE IF NOT EXISTS referral_v4_index_cursor (" +
      "namespace TEXT PRIMARY KEY, genesis_hash TEXT NOT NULL, program_id TEXT NOT NULL, " +
      "vault_address TEXT NOT NULL, deployment_slot INTEGER NOT NULL, activation_slot INTEGER NOT NULL, " +
      "programdata_sha256 TEXT NOT NULL, covered_slot INTEGER NOT NULL, " +
      "last_block_slot INTEGER, last_blockhash TEXT);" +
      "CREATE TABLE IF NOT EXISTS referral_v4_index_blocks (" +
      "namespace TEXT NOT NULL, slot INTEGER NOT NULL, parent_slot INTEGER NOT NULL, " +
      "blockhash TEXT NOT NULL, previous_blockhash TEXT NOT NULL, transaction_count INTEGER NOT NULL, " +
      "digest TEXT NOT NULL, PRIMARY KEY(namespace,slot));" +
      "CREATE TABLE IF NOT EXISTS referral_v4_index_transactions (" +
      "namespace TEXT NOT NULL, signature TEXT NOT NULL, slot INTEGER NOT NULL, " +
      "transaction_index INTEGER NOT NULL, message_hash TEXT NOT NULL, succeeded INTEGER NOT NULL, " +
      "PRIMARY KEY(namespace,signature), UNIQUE(namespace,slot,transaction_index));" +
      "CREATE TABLE IF NOT EXISTS referral_v4_index_placements (" +
      "namespace TEXT NOT NULL, bet_address TEXT NOT NULL, signature TEXT NOT NULL, " +
      "instruction_index INTEGER NOT NULL, slot INTEGER NOT NULL, round_address TEXT NOT NULL, " +
      "escrow_address TEXT NOT NULL, epoch_address TEXT NOT NULL, owner TEXT NOT NULL, " +
      "referrer TEXT NOT NULL, nonce TEXT NOT NULL, stake_lamports TEXT NOT NULL, " +
      "max_cashout_bps INTEGER NOT NULL, PRIMARY KEY(namespace,bet_address), " +
      "UNIQUE(namespace,signature,instruction_index));" +
      "CREATE TABLE IF NOT EXISTS referral_v4_index_play_placements (" +
      "namespace TEXT NOT NULL, bet_address TEXT NOT NULL, signature TEXT NOT NULL, " +
      "instruction_index INTEGER NOT NULL, slot INTEGER NOT NULL, round_address TEXT NOT NULL, " +
      "escrow_address TEXT NOT NULL, epoch_address TEXT NOT NULL, owner TEXT NOT NULL, " +
      "referrer TEXT NOT NULL, stake_lamports TEXT NOT NULL, max_cashout_bps INTEGER NOT NULL, " +
      "play_address TEXT NOT NULL, delegate TEXT NOT NULL, sponsor TEXT NOT NULL, " +
      "PRIMARY KEY(namespace,bet_address), UNIQUE(namespace,signature,instruction_index));" +
      "CREATE TABLE IF NOT EXISTS referral_v4_index_rounds (" +
      "namespace TEXT NOT NULL, round_address TEXT NOT NULL, signature TEXT NOT NULL, " +
      "instruction_index INTEGER NOT NULL, slot INTEGER NOT NULL, transaction_index INTEGER NOT NULL, " +
      "round_id TEXT NOT NULL, start_slot TEXT NOT NULL, end_slot TEXT NOT NULL, " +
      "PRIMARY KEY(namespace,round_address), UNIQUE(namespace,signature,instruction_index));" +
      "CREATE TABLE IF NOT EXISTS referral_v4_index_message_checkpoints (" +
      "namespace TEXT NOT NULL, slot INTEGER NOT NULL, message_count INTEGER NOT NULL, " +
      "message_digest TEXT NOT NULL, PRIMARY KEY(namespace,slot));" +
      "CREATE TABLE IF NOT EXISTS referral_v4_index_signed_messages (" +
      "namespace TEXT NOT NULL, signature TEXT NOT NULL, signed_shape TEXT NOT NULL, " +
      "PRIMARY KEY(namespace,signature));" +
      "CREATE TABLE IF NOT EXISTS referral_v4_index_deployment_anchor (" +
      "namespace TEXT PRIMARY KEY, slot INTEGER NOT NULL, blockhash TEXT NOT NULL, " +
      "digest TEXT NOT NULL);" +
      "CREATE TABLE IF NOT EXISTS referral_v4_index_coverage_windows (" +
      "namespace TEXT NOT NULL, start_slot INTEGER NOT NULL, end_slot INTEGER NOT NULL, " +
      "produced_count INTEGER NOT NULL, produced_digest TEXT NOT NULL, " +
      "PRIMARY KEY(namespace,start_slot), UNIQUE(namespace,end_slot));");
    db.prepare("INSERT OR IGNORE INTO referral_v4_index_cursor VALUES (?,?,?,?,?,?,?,?,?,?)")
      .run(this.namespace, genesisHash, programId, vaultAddress, deploymentSlot, activationSlot,
        pin, activationSlot - 1, null, null);
    this.cursor();
  }

  private cursor(): CursorRow {
    const row = this.db.prepare("SELECT * FROM referral_v4_index_cursor WHERE namespace = ?")
      .get(this.namespace) as unknown as CursorRow | undefined;
    if (!row || row.namespace !== this.namespace || row.genesis_hash !== this.genesisHash ||
        row.program_id !== this.program.toBase58() || row.vault_address !== this.vault.toBase58() ||
        row.deployment_slot !== this.deploymentSlot || row.activation_slot !== this.activationSlot ||
        row.programdata_sha256 !== this.programDataSha256 ||
        !Number.isSafeInteger(row.covered_slot) || row.covered_slot < this.activationSlot - 1 ||
        (row.last_block_slot === null && row.last_blockhash !== null) ||
        (row.last_block_slot !== null && (!Number.isSafeInteger(row.last_block_slot) ||
          row.last_block_slot < this.activationSlot || row.last_block_slot > row.covered_slot ||
          !row.last_blockhash || !canonicalKey(row.last_blockhash)))) {
      fail("V4 archive cursor is corrupt or belongs to another deployment");
    }
    return row;
  }

  status(): { activationSlot: number; coveredThroughSlot: number; lastProducedSlot: number | null;
    readinessReason: string | null } {
    const row = this.cursor();
    return { activationSlot: this.activationSlot, coveredThroughSlot: row.covered_slot,
      lastProducedSlot: row.last_block_slot, readinessReason: this.readinessReason };
  }

  lookup(betAddress: string, asOfSlot: number): V4PlacementReceipt | null {
    if (!canonicalKey(betAddress) || !Number.isSafeInteger(asOfSlot) ||
        asOfSlot < this.activationSlot || this.cursor().covered_slot < asOfSlot) return null;
    const row = this.db.prepare("SELECT p.*, t.slot AS transaction_slot, t.succeeded AS succeeded, " +
      "b.slot AS block_slot FROM referral_v4_index_placements p " +
      "JOIN referral_v4_index_transactions t ON t.namespace = p.namespace AND t.signature = p.signature " +
      "JOIN referral_v4_index_blocks b ON b.namespace = p.namespace AND b.slot = p.slot " +
      "WHERE p.namespace = ? AND p.bet_address = ?")
      .get(this.namespace, betAddress) as Record<string, unknown> | undefined;
    if (!row || row.succeeded !== 1 || row.transaction_slot !== row.slot ||
        row.block_slot !== row.slot || !SIGNATURE.test(String(row.signature)) ||
        !Number.isSafeInteger(row.instruction_index) || Number(row.instruction_index) < 0 ||
        !Number.isSafeInteger(row.slot) || Number(row.slot) < this.activationSlot ||
        Number(row.slot) > asOfSlot) return null;
    try {
      const nonce = BigInt(String(row.nonce));
      const stake = BigInt(String(row.stake_lamports));
      if (nonce < 0n || nonce > U64_MAX || stake < 10_000_000n || stake > 10_000_000_000n ||
          !Number.isSafeInteger(row.max_cashout_bps) ||
          Number(row.max_cashout_bps) < 10_103 || Number(row.max_cashout_bps) > 1_000_000) return null;
      return { betAddress, signature: String(row.signature), instructionIndex: Number(row.instruction_index),
        placementSlot: Number(row.slot), roundAddress: String(row.round_address),
        escrowAddress: String(row.escrow_address), epochAddress: String(row.epoch_address),
        owner: String(row.owner), referrer: String(row.referrer), nonce,
        stakeLamports: stake, maxCashoutBps: Number(row.max_cashout_bps) };
    } catch { return null; }
  }

  lookupPlay(betAddress: string, asOfSlot: number): V4PlayPlacementReceipt | null {
    if (!canonicalKey(betAddress) || !Number.isSafeInteger(asOfSlot) ||
        asOfSlot < this.activationSlot || this.cursor().covered_slot < asOfSlot) return null;
    const row = this.db.prepare("SELECT p.*, t.slot AS transaction_slot, t.succeeded AS succeeded, " +
      "b.slot AS block_slot FROM referral_v4_index_play_placements p " +
      "JOIN referral_v4_index_transactions t ON t.namespace = p.namespace AND t.signature = p.signature " +
      "JOIN referral_v4_index_blocks b ON b.namespace = p.namespace AND b.slot = p.slot " +
      "WHERE p.namespace = ? AND p.bet_address = ?")
      .get(this.namespace, betAddress) as Record<string, unknown> | undefined;
    if (!row || row.succeeded !== 1 || row.transaction_slot !== row.slot ||
        row.block_slot !== row.slot || !SIGNATURE.test(String(row.signature)) ||
        !Number.isSafeInteger(row.instruction_index) || Number(row.instruction_index) < 0 ||
        !Number.isSafeInteger(row.slot) || Number(row.slot) < this.activationSlot ||
        Number(row.slot) > asOfSlot ||
        ![row.round_address, row.escrow_address, row.epoch_address, row.owner,
          row.referrer, row.play_address, row.delegate, row.sponsor].every((item) =>
          canonicalKey(String(item)))) return null;
    try {
      const stake = BigInt(String(row.stake_lamports));
      if (stake < 10_000_000n || stake > 10_000_000_000n ||
          !Number.isSafeInteger(row.max_cashout_bps) ||
          Number(row.max_cashout_bps) < 10_103 || Number(row.max_cashout_bps) > 1_000_000) return null;
      return { kind: "play-balance", betAddress, signature: String(row.signature),
        instructionIndex: Number(row.instruction_index), placementSlot: Number(row.slot),
        roundAddress: String(row.round_address), escrowAddress: String(row.escrow_address),
        epochAddress: String(row.epoch_address), owner: String(row.owner),
        referrer: String(row.referrer), stakeLamports: stake,
        maxCashoutBps: Number(row.max_cashout_bps), playAddress: String(row.play_address),
        delegate: String(row.delegate), sponsor: String(row.sponsor) };
    } catch { return null; }
  }

  private deploymentAnchor(): { slot: number; blockhash: string; digest: string } | null {
    const row = this.db.prepare("SELECT slot,blockhash,digest FROM referral_v4_index_deployment_anchor " +
      "WHERE namespace = ?").get(this.namespace) as
      { slot: number; blockhash: string; digest: string } | undefined;
    if (!row) return null;
    if (row.slot !== this.deploymentSlot || !canonicalKey(row.blockhash) ||
        !SHA256.test(row.digest)) fail("V4 deployment anchor is corrupt");
    return row;
  }

  private persistDeploymentAnchor(block: ArchiveBlock): void {
    if (block.slot !== this.deploymentSlot) fail("V4 deployment anchor slot differs from pin");
    const existing = this.deploymentAnchor();
    if (existing) {
      if (existing.blockhash !== block.blockhash || existing.digest !== block.digest) {
        fail("V4 deployment anchor differs from both providers");
      }
      return;
    }
    this.db.prepare("INSERT INTO referral_v4_index_deployment_anchor VALUES (?,?,?,?)")
      .run(this.namespace, block.slot, block.blockhash, block.digest);
  }

  /** Every signed message in this row was compared with two finalized RPCs at
   * ingestion. The block checkpoint commits to the complete relevant list,
   * including failed messages, without storing unrelated chain traffic. */
  private archivedRelevant(slot: number, transactionCount: number): ArchivedRelevantTransaction[] {
    const checkpoint = this.db.prepare("SELECT message_count,message_digest FROM " +
      "referral_v4_index_message_checkpoints WHERE namespace = ? AND slot = ?")
      .get(this.namespace, slot) as
      { message_count: number; message_digest: string } | undefined;
    if (!checkpoint || !Number.isSafeInteger(checkpoint.message_count) ||
        checkpoint.message_count < 0 || checkpoint.message_count > transactionCount ||
        !SHA256.test(checkpoint.message_digest)) {
      fail(`V4 signed-message checkpoint is missing or corrupt at slot ${slot}`);
    }
    const rows = this.db.prepare("SELECT t.signature,t.transaction_index,t.message_hash," +
      "t.succeeded,m.signed_shape FROM referral_v4_index_transactions t " +
      "LEFT JOIN referral_v4_index_signed_messages m ON m.namespace = t.namespace " +
      "AND m.signature = t.signature WHERE t.namespace = ? AND t.slot = ? " +
      "ORDER BY t.transaction_index").all(this.namespace, slot) as Array<{
        signature: string; transaction_index: number; message_hash: string;
        succeeded: number; signed_shape: string | null;
      }>;
    if (rows.length !== checkpoint.message_count) {
      fail(`V4 signed-message count differs from verified block at slot ${slot}`);
    }
    const commitments: Array<{ signature: string; index: number; messageHash: string;
      succeeded: boolean }> = [];
    const result: ArchivedRelevantTransaction[] = [];
    for (const row of rows) {
      if (!SIGNATURE.test(row.signature) || !Number.isSafeInteger(row.transaction_index) ||
          row.transaction_index < 0 || row.transaction_index >= transactionCount ||
          (row.succeeded !== 0 && row.succeeded !== 1) ||
          !SHA256.test(row.message_hash) || typeof row.signed_shape !== "string") {
        fail(`V4 signed-message row is corrupt at slot ${slot}`);
      }
      const shape = parseArchivedShape(row.signed_shape, row.signature,
        row.message_hash, this.program.toBase58());
      commitments.push({ signature: row.signature, index: row.transaction_index,
        messageHash: row.message_hash, succeeded: row.succeeded === 1 });
      result.push({ signature: row.signature, index: row.transaction_index,
        succeeded: row.succeeded === 1, shape });
    }
    if (relevantMessageDigest(slot, commitments) !== checkpoint.message_digest) {
      fail(`V4 signed-message digest differs from verified block at slot ${slot}`);
    }
    return result;
  }

  private verifyCoverageWindows(startSlot: number, endSlot: number): void {
    let next = startSlot;
    const windows = this.db.prepare("SELECT start_slot,end_slot,produced_count,produced_digest " +
      "FROM referral_v4_index_coverage_windows WHERE namespace = ? AND end_slot >= ? " +
      "AND start_slot <= ? ORDER BY start_slot")
      .iterate(this.namespace, startSlot, endSlot) as Iterable<{
        start_slot: number; end_slot: number; produced_count: number; produced_digest: string;
      }>;
    for (const window of windows) {
      if (!Number.isSafeInteger(window.start_slot) || !Number.isSafeInteger(window.end_slot) ||
          window.start_slot < this.activationSlot || window.end_slot < window.start_slot ||
          window.end_slot - window.start_slot + 1 > MAX_ADVANCE_SLOTS ||
          !Number.isSafeInteger(window.produced_count) || window.produced_count < 0 ||
          !SHA256.test(window.produced_digest) ||
          window.start_slot > next || (next !== startSlot && window.start_slot !== next)) {
        fail("V4 verified coverage window is missing, overlapping, or corrupt");
      }
      const slots = this.db.prepare("SELECT slot FROM referral_v4_index_blocks " +
        "WHERE namespace = ? AND slot BETWEEN ? AND ? ORDER BY slot")
        .all(this.namespace, window.start_slot, window.end_slot) as Array<{ slot: number }>;
      if (slots.length !== window.produced_count ||
          producedWindowDigest(window.start_slot, window.end_slot,
            slots.map((row) => row.slot)) !== window.produced_digest) {
        fail("V4 verified produced-slot window differs from archive");
      }
      next = window.end_slot + 1;
      if (next > endSlot) return;
    }
    fail("V4 verified coverage windows do not reach requested slot");
  }

  /** Deterministic *placement coverage* digest for a completely indexed V4
   * range. It does not establish a settled wager, fee, or payable award. */
  coverageDigest(startSlot: number, endSlot: number): string | null {
    if (!Number.isSafeInteger(startSlot) || !Number.isSafeInteger(endSlot) ||
        startSlot < this.activationSlot || endSlot < startSlot ||
        this.cursor().covered_slot < endSlot) return null;
    this.verifyCoverageWindows(startSlot, endSlot);
    const digest = createHash("sha256").update("PARABOLA_REFERRAL_V4_PLACEMENT_COVERAGE_V4_MIXED_PLAY_JOURNAL\n")
      .update(`${this.namespace}:${startSlot}:${endSlot}\n`);
    const blocks = this.db.prepare("SELECT slot,parent_slot,blockhash,previous_blockhash,digest," +
      "transaction_count FROM referral_v4_index_blocks WHERE namespace = ? AND slot BETWEEN ? AND ? " +
      "ORDER BY slot").iterate(this.namespace, startSlot, endSlot) as Iterable<Record<string, unknown>>;
    for (const block of blocks) {
      if (!Number.isSafeInteger(block.slot) || !Number.isSafeInteger(block.parent_slot) ||
          !canonicalKey(String(block.blockhash)) || !canonicalKey(String(block.previous_blockhash)) ||
          !SHA256.test(String(block.digest)) || !Number.isSafeInteger(block.transaction_count)) {
        fail("V4 archival block receipt is corrupt");
      }
      this.archivedRelevant(Number(block.slot), Number(block.transaction_count));
      const checkpoint = this.db.prepare("SELECT message_digest FROM " +
        "referral_v4_index_message_checkpoints WHERE namespace = ? AND slot = ?")
        .get(this.namespace, Number(block.slot)) as { message_digest: string };
      digest.update(`${block.slot}:${block.parent_slot}:${block.blockhash}:${block.previous_blockhash}:` +
        `${block.transaction_count}:${block.digest}:${checkpoint.message_digest}\n`);
    }
    const rounds = this.db.prepare("SELECT r.*,t.succeeded,t.slot AS tx_slot," +
      "t.transaction_index AS indexed_transaction_index " +
      "FROM referral_v4_index_rounds r JOIN referral_v4_index_transactions t " +
      "ON t.namespace = r.namespace AND t.signature = r.signature " +
      "WHERE r.namespace = ? AND r.slot BETWEEN ? AND ? " +
      "ORDER BY r.slot,r.transaction_index,r.instruction_index")
      .iterate(this.namespace, startSlot, endSlot) as Iterable<Record<string, unknown>>;
    const roundTotal = this.db.prepare("SELECT COUNT(*) AS count FROM referral_v4_index_rounds " +
      "WHERE namespace = ? AND slot BETWEEN ? AND ?")
      .get(this.namespace, startSlot, endSlot) as { count: number };
    let roundCount = 0;
    for (const round of rounds) {
      roundCount += 1;
      if (round.succeeded !== 1 || round.tx_slot !== round.slot ||
          !Number.isSafeInteger(round.transaction_index) ||
          round.indexed_transaction_index !== round.transaction_index ||
          !Number.isSafeInteger(round.instruction_index)) {
        fail("V4 Round receipt is not a successful indexed transaction");
      }
      digest.update(["round", round.slot, round.transaction_index, round.instruction_index,
        round.signature, round.round_address, round.round_id, round.start_slot,
        round.end_slot].join(":") + "\n");
    }
    if (roundCount !== roundTotal.count) fail("V4 Round receipt is missing its transaction");
    const placements = this.db.prepare("SELECT p.*,t.transaction_index,t.succeeded,t.slot AS tx_slot " +
      "FROM referral_v4_index_placements p JOIN referral_v4_index_transactions t " +
      "ON t.namespace = p.namespace AND t.signature = p.signature " +
      "WHERE p.namespace = ? AND p.slot BETWEEN ? AND ? " +
      "ORDER BY p.slot,t.transaction_index,p.instruction_index")
      .iterate(this.namespace, startSlot, endSlot) as Iterable<Record<string, unknown>>;
    const total = this.db.prepare("SELECT COUNT(*) AS count FROM referral_v4_index_placements " +
      "WHERE namespace = ? AND slot BETWEEN ? AND ?")
      .get(this.namespace, startSlot, endSlot) as { count: number };
    let placementCount = 0;
    for (const placement of placements) {
      placementCount += 1;
      if (placement.succeeded !== 1 || placement.tx_slot !== placement.slot ||
          !Number.isSafeInteger(placement.transaction_index) ||
          !Number.isSafeInteger(placement.instruction_index)) {
        fail("V4 placement receipt is not a successful indexed transaction");
      }
      digest.update([placement.slot, placement.transaction_index, placement.instruction_index,
        placement.signature, placement.bet_address, placement.round_address,
        placement.escrow_address, placement.epoch_address, placement.owner,
        placement.referrer, placement.nonce, placement.stake_lamports,
        placement.max_cashout_bps].join(":") + "\n");
      // A placement may refer to a Round opened before this requested range.
      // Include that archived dependency in the digest, even though its block
      // receipt lives outside the caller's placement window.
      const opener = this.archivedRound(String(placement.round_address),
        Number(placement.slot), Number(placement.transaction_index),
        Number(placement.instruction_index), []);
      digest.update(["round-dependency", opener.openingSlot, opener.transactionIndex,
        opener.instructionIndex, opener.signature, opener.roundAddress, opener.roundId,
        opener.startSlot, opener.endSlot].join(":") + "\n");
    }
    if (placementCount !== total.count) fail("V4 placement receipt is missing its transaction");
    const playPlacements = this.db.prepare("SELECT p.*,t.transaction_index,t.succeeded,t.slot AS tx_slot " +
      "FROM referral_v4_index_play_placements p JOIN referral_v4_index_transactions t " +
      "ON t.namespace = p.namespace AND t.signature = p.signature " +
      "WHERE p.namespace = ? AND p.slot BETWEEN ? AND ? " +
      "ORDER BY p.slot,t.transaction_index,p.instruction_index")
      .iterate(this.namespace, startSlot, endSlot) as Iterable<Record<string, unknown>>;
    const playTotal = this.db.prepare("SELECT COUNT(*) AS count FROM referral_v4_index_play_placements " +
      "WHERE namespace = ? AND slot BETWEEN ? AND ?")
      .get(this.namespace, startSlot, endSlot) as { count: number };
    let playCount = 0;
    for (const placement of playPlacements) {
      playCount += 1;
      if (placement.succeeded !== 1 || placement.tx_slot !== placement.slot ||
          !Number.isSafeInteger(placement.transaction_index) ||
          !Number.isSafeInteger(placement.instruction_index)) {
        fail("V4 Play placement receipt is not a successful indexed transaction");
      }
      digest.update(["play", placement.slot, placement.transaction_index,
        placement.instruction_index, placement.signature, placement.bet_address,
        placement.round_address, placement.escrow_address, placement.epoch_address,
        placement.owner, placement.referrer, placement.stake_lamports,
        placement.max_cashout_bps, placement.play_address, placement.delegate,
        placement.sponsor].join(":") + "\n");
      const opener = this.archivedRound(String(placement.round_address),
        Number(placement.slot), Number(placement.transaction_index),
        Number(placement.instruction_index), []);
      digest.update(["round-dependency", opener.openingSlot, opener.transactionIndex,
        opener.instructionIndex, opener.signature, opener.roundAddress, opener.roundId,
        opener.startSlot, opener.endSlot].join(":") + "\n");
    }
    if (playCount !== playTotal.count) fail("V4 Play placement receipt is missing its transaction");
    return digest.digest("hex");
  }

  /** Replay a published cohort from the durable, dual-observed journal. The
   * archival RPCs must be available when ensureThrough() ingests each window;
   * replay itself can run after old finalized blocks have been pruned. */
  async replayPublishedEpoch(escrowAddress: string, epochAddress: string,
    publicationSlot: number): Promise<V4TerminalReplayProof> {
    if (!canonicalKey(escrowAddress) || !canonicalKey(epochAddress) ||
        !Number.isSafeInteger(publicationSlot) || publicationSlot < this.activationSlot ||
        this.cursor().covered_slot < publicationSlot) {
      fail("V4 terminal replay requires a completely indexed publication slot");
    }
    const escrowKey = new PublicKey(escrowAddress);
    const epochKey = new PublicKey(epochAddress);
    const [genesis, auditGenesis] = await Promise.all([
      this.primary.getGenesisHash(), this.audit.getGenesisHash(),
    ]);
    if (genesis !== this.genesisHash || auditGenesis !== this.genesisHash) {
      fail("V4 terminal replay providers are not on the pinned genesis");
    }
    await this.verifyPinnedProgramData(publicationSlot);
    await this.verifyCheckpoint(this.cursor());
    const [escrow, epoch, vault] = await Promise.all([
      immutableAccount(this.primary, this.audit, escrowKey, this.program, publicationSlot,
        "ReferralEscrowV4", REFERRAL_ESCROW_V4_ACCOUNT_BYTES, [[0, 228], [317, 318]]),
      immutableAccount(this.primary, this.audit, epochKey, this.program, publicationSlot,
        "ReferralEpochV4", REFERRAL_EPOCH_V4_ACCOUNT_BYTES,
        [[0, 104], [113, 161], [169, 204]]),
      immutableAccount(this.primary, this.audit, this.vault, this.program, publicationSlot,
        "Vault", 198, [[0, 104], [192, 194], [197, 198]]),
    ]);
    const index = epoch.readBigUInt64LE(40);
    const [canonicalEscrow, escrowBump] = PublicKey.findProgramAddressSync([
      Buffer.from("referral_escrow_v4"), escrow.subarray(104, 136),
    ], this.program);
    const [canonicalEpoch, epochBump] = PublicKey.findProgramAddressSync([
      Buffer.from("referral_epoch_v4"), escrowKey.toBuffer(), u64(index),
    ], this.program);
    const startsAt = escrow.readBigUInt64LE(168);
    const epochLength = escrow.readBigUInt64LE(176);
    const epochStart = startsAt + index * epochLength;
    const endSlot = epoch.readBigUInt64LE(48);
    const volumeBps = escrow.readUInt16LE(184);
    const feeAllocationBps = escrow.readUInt16LE(186);
    const maxEpochAward = escrow.readBigUInt64LE(188);
    const feeBps = vault.readUInt16LE(192);
    if (!canonicalEscrow.equals(escrowKey) || escrow[317] !== escrowBump ||
        !escrow.subarray(8, 40).equals(this.vault.toBuffer()) ||
        !canonicalEpoch.equals(epochKey) || epoch[203] !== epochBump ||
        !epoch.subarray(8, 40).equals(escrowKey.toBuffer()) ||
        epochLength === 0n || epochStart < BigInt(this.activationSlot) ||
        epochStart > BigInt(publicationSlot) ||
        endSlot !== startsAt + (index + 1n) * epochLength - 1n ||
        BigInt(publicationSlot) <= endSlot + REFERRAL_FINALITY_DELAY_SLOTS ||
        volumeBps === 0 || volumeBps > 10_000 ||
        feeAllocationBps > 10_000 || maxEpochAward === 0n || feeBps > 50 ||
        epoch[201] !== 1 || epoch[202] !== 1 || epoch.readBigUInt64LE(56) !== 0n ||
        le128(epoch, 64) !== 0n) {
      fail("V4 published epoch, policy, or vault fee is invalid");
    }
    const placementTotal = this.db.prepare("SELECT COUNT(*) AS count FROM (" +
      "SELECT bet_address FROM referral_v4_index_placements WHERE namespace = ? " +
      "AND escrow_address = ? AND epoch_address = ? AND slot <= ? UNION ALL " +
      "SELECT bet_address FROM referral_v4_index_play_placements WHERE namespace = ? " +
      "AND escrow_address = ? AND epoch_address = ? AND slot <= ?)")
      .get(this.namespace, escrowAddress, epochAddress, publicationSlot,
        this.namespace, escrowAddress, epochAddress, publicationSlot) as { count: number };
    if (!Number.isSafeInteger(placementTotal.count) || placementTotal.count < 1 ||
        placementTotal.count > MAX_REPLAY_PLACEMENTS) {
      fail("V4 published epoch has no bounded placement set");
    }
    const rawPlacements = this.db.prepare("SELECT bet_address,play FROM (" +
      "SELECT bet_address,0 AS play,slot,signature,instruction_index FROM referral_v4_index_placements " +
      "WHERE namespace = ? AND escrow_address = ? AND epoch_address = ? AND slot <= ? UNION ALL " +
      "SELECT bet_address,1 AS play,slot,signature,instruction_index FROM referral_v4_index_play_placements " +
      "WHERE namespace = ? AND escrow_address = ? AND epoch_address = ? AND slot <= ?) " +
      "ORDER BY slot,signature,instruction_index")
      .all(this.namespace, escrowAddress, epochAddress, publicationSlot,
        this.namespace, escrowAddress, epochAddress, publicationSlot) as
      Array<{ bet_address: string; play: number }>;
    if (rawPlacements.length !== placementTotal.count) {
      fail("V4 published epoch has no bounded placement set");
    }
    const placements = rawPlacements.map(({ bet_address, play }) => {
      if (play !== 0 && play !== 1) fail("V4 replay placement kind is invalid");
      const receipt = play === 1 ? this.lookupPlay(bet_address, publicationSlot)
        : this.lookup(bet_address, publicationSlot);
      if (!receipt || receipt.escrowAddress !== escrowAddress ||
          receipt.epochAddress !== epochAddress) fail("V4 replay placement receipt is corrupt");
      const tx = this.db.prepare("SELECT transaction_index FROM referral_v4_index_transactions " +
        "WHERE namespace = ? AND signature = ? AND slot = ? AND succeeded = 1")
        .get(this.namespace, receipt.signature, receipt.placementSlot) as
        { transaction_index: number } | undefined;
      if (!tx || !Number.isSafeInteger(tx.transaction_index)) {
        fail("V4 replay placement lacks a successful transaction ordinal");
      }
      return { ...receipt, transactionIndex: tx.transaction_index };
    });
    // Begin at the epoch boundary, not at the first archived bet. Otherwise
    // a missing earlier refunded wager could disappear without changing the
    // permanent settled-volume/fee counters.
    const fromSlot = Number(epochStart);
    if (placements.some((item) => item.placementSlot < fromSlot)) {
      fail("V4 replay placement precedes its epoch boundary");
    }
    const coverage = this.coverageDigest(fromSlot, publicationSlot);
    if (!coverage) fail("V4 replay has no complete placement coverage digest");
    const byBet = new Map(placements.map((item) => [item.betAddress, item] as const));
    if (byBet.size !== placements.length) fail("V4 replay has duplicate direct/Play Bet PDA");
    const rounds = new Map<string, { endSlot: bigint; terminal?: {
      kind: "revealed" | "cancelled"; slot: number; transactionIndex: number;
      instructionIndex: number; signature: string } }>();
    for (const placement of placements) {
      if (rounds.has(placement.roundAddress)) continue;
      const opened = this.db.prepare("SELECT r.end_slot,r.slot,t.succeeded,t.slot AS tx_slot " +
        "FROM referral_v4_index_rounds r JOIN referral_v4_index_transactions t " +
        "ON t.namespace = r.namespace AND t.signature = r.signature " +
        "WHERE r.namespace = ? AND r.round_address = ?")
        .get(this.namespace, placement.roundAddress) as
        { end_slot: string; slot: number; succeeded: number; tx_slot: number } | undefined;
      if (!opened || opened.succeeded !== 1 || opened.tx_slot !== opened.slot) {
        fail("V4 replay Round opener receipt is missing");
      }
      rounds.set(placement.roundAddress, { endSlot: BigInt(opened.end_slot) });
    }
    const terminal = new Map<string, { kind: "settled" | "refunded";
      slot: number; transactionIndex: number; instructionIndex: number;
      signature: string; payout: bigint }>();
    const seenPlacements = new Set<string>();
    let publication: { slot: number; transactionIndex: number;
      instructionIndex: number; signature: string; pool: bigint } | null = null;
    const [head, auditHead] = await Promise.all([
      this.primary.getSlot("finalized"), this.audit.getSlot("finalized"),
    ]);
    if (!Number.isSafeInteger(head) || !Number.isSafeInteger(auditHead) ||
        head <= publicationSlot || auditHead <= publicationSlot) {
      fail("V4 terminal replay publication has not passed both finalized heads");
    }
    const previous = this.db.prepare("SELECT slot,blockhash,digest,transaction_count " +
      "FROM referral_v4_index_blocks " +
      "WHERE namespace = ? AND slot < ? ORDER BY slot DESC LIMIT 1")
      .get(this.namespace, fromSlot) as
      { slot: number; blockhash: string; digest: string; transaction_count: number } | undefined;
    let previousSlot = previous?.slot ?? this.deploymentSlot;
    let previousHash: string;
    if (previous) {
      if (!canonicalKey(previous.blockhash) || !SHA256.test(previous.digest) ||
          !Number.isSafeInteger(previous.transaction_count)) {
        fail("V4 terminal replay previous block receipt is corrupt");
      }
      this.archivedRelevant(previous.slot, previous.transaction_count);
      previousHash = previous.blockhash;
    } else {
      const anchor = this.deploymentAnchor();
      if (!anchor) fail("V4 terminal replay lacks its dual-observed deployment anchor");
      previousHash = anchor.blockhash;
    }
    const proofDigest = createHash("sha256").update("PARABOLA_REFERRAL_V4_TERMINAL_REPLAY_V3_MIXED_PLAY_JOURNAL\n")
      .update(`${this.namespace}:${escrowAddress}:${epochAddress}:${fromSlot}:${publicationSlot}:${coverage}\n`);
    const blocks = this.db.prepare("SELECT slot,parent_slot,blockhash,previous_blockhash," +
      "transaction_count,digest FROM referral_v4_index_blocks WHERE namespace = ? " +
      "AND slot BETWEEN ? AND ? ORDER BY slot")
      .iterate(this.namespace, fromSlot, publicationSlot) as Iterable<{
        slot: number; parent_slot: number; blockhash: string;
        previous_blockhash: string; transaction_count: number; digest: string;
      }>;
    for (const block of blocks) {
      const slot = block.slot;
      if (!Number.isSafeInteger(slot) || slot < fromSlot || slot > publicationSlot ||
          !Number.isSafeInteger(block.parent_slot) || block.parent_slot !== previousSlot ||
          !canonicalKey(block.blockhash) || !canonicalKey(block.previous_blockhash) ||
          block.previous_blockhash !== previousHash || !SHA256.test(block.digest) ||
          !Number.isSafeInteger(block.transaction_count) || block.transaction_count < 0) {
        fail(`V4 terminal replay block gap or archive disagreement at slot ${slot}`);
      }
      previousSlot = slot;
      previousHash = block.blockhash;
      proofDigest.update(`${slot}:${block.digest}\n`);
      for (const tx of this.archivedRelevant(slot, block.transaction_count)) {
        if (!tx.succeeded) continue;
        for (const [instructionIndex, instruction] of tx.shape.instructions.entries()) {
            if (instruction.program !== this.program.toBase58()) continue;
            if (instruction.data === null || instruction.accounts === null) {
              fail("V4 replay program instruction is not a raw top-level instruction");
            }
            let data: Buffer;
            try { data = decodeBase58(instruction.data); }
            catch { fail("malformed V4 replay instruction data"); }
            const keys = instruction.accounts;
            const place = data.subarray(0, 8).equals(PLACE_DISC);
            const placePlay = data.subarray(0, 8).equals(PLACE_PLAY_DISC);
            const reveal = data.subarray(0, 8).equals(REVEAL_ROUND_DISC);
            const cancel = data.subarray(0, 8).equals(CANCEL_ROUND_DISC);
            const settle = data.subarray(0, 8).equals(SETTLE_V4_DISC);
            const refund = data.subarray(0, 8).equals(REFUND_V4_DISC);
            const settlePlay = data.subarray(0, 8).equals(SETTLE_PLAY_V4_DISC);
            const refundPlay = data.subarray(0, 8).equals(REFUND_PLAY_V4_DISC);
            const publish = data.subarray(0, 8).equals(PUBLISH_V4_DISC);
            if (place) {
              if (data.length !== 28 || keys.length !== 11) fail("V4 replay placement ABI changed");
              if (keys[4] !== epochAddress && keys[3] !== escrowAddress) continue;
              if (keys[3] !== escrowAddress || keys[4] !== epochAddress) {
                fail("V4 replay placement cohort mismatch");
              }
              const receipt = byBet.get(keys[8]);
              if (!receipt || isPlayPlacement(receipt) || seenPlacements.has(keys[8]) || receipt.signature !== tx.signature ||
                  receipt.placementSlot !== slot || receipt.transactionIndex !== tx.index ||
                  receipt.instructionIndex !== instructionIndex ||
                  receipt.roundAddress !== keys[1] || receipt.owner !== keys[9] ||
                  receipt.nonce !== data.readBigUInt64LE(8) ||
                  receipt.stakeLamports !== data.readBigUInt64LE(16) ||
                  receipt.maxCashoutBps !== data.readUInt32LE(24)) {
                fail("V4 replay placement differs from archived receipt");
              }
              seenPlacements.add(keys[8]);
            } else if (placePlay) {
              if (data.length !== 20 || keys.length !== 14) fail("V4 replay Play placement ABI changed");
              if (keys[6] !== epochAddress && keys[5] !== escrowAddress) continue;
              if (keys[5] !== escrowAddress || keys[6] !== epochAddress) {
                fail("V4 replay Play placement cohort mismatch");
              }
              const receipt = byBet.get(keys[10]);
              if (!receipt || !isPlayPlacement(receipt) || seenPlacements.has(keys[10]) ||
                  receipt.signature !== tx.signature || receipt.placementSlot !== slot ||
                  receipt.transactionIndex !== tx.index ||
                  receipt.instructionIndex !== instructionIndex ||
                  receipt.roundAddress !== keys[1] || receipt.playAddress !== keys[2] ||
                  receipt.delegate !== keys[11] || receipt.sponsor !== keys[12] ||
                  receipt.stakeLamports !== data.readBigUInt64LE(8) ||
                  receipt.maxCashoutBps !== data.readUInt32LE(16)) {
                fail("V4 replay Play placement differs from archived receipt");
              }
              seenPlacements.add(keys[10]);
            } else if (reveal || cancel) {
              if (data.length !== (reveal ? 40 : 8) || keys.length !== 2 ||
                  keys[0] !== this.vault.toBase58()) fail("V4 replay Round terminal ABI changed");
              const round = rounds.get(keys[1]);
              if (!round) continue;
              const earliest = reveal ? round.endSlot :
                round.endSlot + 1n + ENTROPY_CAPTURE_WINDOW + REVEAL_GRACE_SLOTS;
              if (round.terminal || BigInt(slot) <= earliest) {
                fail("V4 replay Round has duplicate or premature terminal action");
              }
              round.terminal = { kind: reveal ? "revealed" : "cancelled", slot,
                transactionIndex: tx.index, instructionIndex, signature: tx.signature };
            } else if (settle || refund || settlePlay || refundPlay) {
              const playTerminal = settlePlay || refundPlay;
              const settling = settle || settlePlay;
              if (data.length !== (settling ? 16 : 8) || keys.length !== 8 ||
                  keys[0] !== this.vault.toBase58()) fail("V4 replay Bet terminal ABI changed");
              const receipt = byBet.get(keys[3]);
              if (!receipt) continue;
              if (isPlayPlacement(receipt) !== playTerminal) {
                fail("V4 replay terminal instruction kind contradicts placement");
              }
              const [exitGuard] = PublicKey.findProgramAddressSync([
                Buffer.from("exit_guard"), this.vault.toBuffer(),
              ], this.program);
              const [ownerPda] = PublicKey.findProgramAddressSync([
                Buffer.from("referral_owner_epoch_v4"), escrowKey.toBuffer(), u64(index),
                new PublicKey(receipt.owner).toBuffer(),
              ], this.program);
              const position = { slot, transactionIndex: tx.index, instructionIndex };
              const placed = { slot: receipt.placementSlot,
                transactionIndex: receipt.transactionIndex,
                instructionIndex: receipt.instructionIndex };
              const round = rounds.get(receipt.roundAddress);
              if (terminal.has(keys[3]) || !orderedAfter(position, placed) ||
                  keys[1] !== exitGuard.toBase58() || keys[2] !== receipt.roundAddress ||
                  keys[4] !== (playTerminal ? (receipt as V4PlayPlacementReceipt).playAddress : escrowAddress) ||
                  keys[5] !== (playTerminal ? escrowAddress : epochAddress) ||
                  keys[6] !== (playTerminal ? epochAddress : ownerPda.toBase58()) ||
                  keys[7] !== (playTerminal ? ownerPda.toBase58() : receipt.owner) ||
                  !round?.terminal || !orderedAfter(position, round.terminal) ||
                  round.terminal.kind !== (settling ? "revealed" : "cancelled")) {
                fail("V4 replay terminal is duplicate, misattributed, or contradicts cancellation");
              }
              const payout = settling ? data.readBigUInt64LE(8) : 0n;
              if (payout > receipt.stakeLamports * BigInt(receipt.maxCashoutBps) / 10_000n) {
                fail("V4 replay checked payout exceeds placement cap");
              }
              terminal.set(keys[3], { kind: settling ? "settled" : "refunded", ...position,
                signature: tx.signature, payout });
            } else if (publish) {
              if (data.length !== 24 || keys.length !== 2) fail("V4 replay publication ABI changed");
              if (keys[1] !== epochAddress && keys[0] !== escrowAddress) continue;
              if (publication || keys[0] !== escrowAddress || keys[1] !== epochAddress ||
                  data.readBigUInt64LE(8) !== index) {
                fail("V4 replay publication is duplicate or misattributed");
              }
              publication = { slot, transactionIndex: tx.index, instructionIndex,
                signature: tx.signature, pool: data.readBigUInt64LE(16) };
            }
        }
      }
    }
    if (seenPlacements.size !== placements.length || terminal.size !== placements.length ||
        !publication || publication.slot !== publicationSlot) {
      fail("V4 replay lacks a placement, terminal action, or exact publication receipt");
    }
    const owners = new Map<string, V4TerminalReplayOwner>();
    let settledStake = 0n;
    let earnedFees = 0n;
    let refundedStake = 0n;
    let grossReserve = 0n;
    let settlementCount = 0;
    let refundCount = 0;
    for (const receipt of placements) {
      const action = terminal.get(receipt.betAddress)!;
      const actionPosition = { slot: action.slot, transactionIndex: action.transactionIndex,
        instructionIndex: action.instructionIndex };
      if (!orderedAfter(publication, actionPosition)) {
        fail("V4 replay terminal action does not precede publication");
      }
      const owner = owners.get(receipt.owner) ?? { owner: receipt.owner,
        referrer: receipt.referrer, settledStakeLamports: 0n,
        earnedProtocolFeesLamports: 0n, refundedStakeLamports: 0n,
        openPendingBets: 0 as const, pendingStakeLamports: 0n as const };
      if (owner.referrer !== receipt.referrer) fail("V4 replay owner changed referrer within cohort");
      if (action.kind === "settled") {
        const fee = action.payout === 0n ? receipt.stakeLamports * BigInt(feeBps) / 10_000n : 0n;
        settledStake += receipt.stakeLamports;
        earnedFees += fee;
        grossReserve += (receipt.stakeLamports * BigInt(volumeBps) + 9_999n) / 10_000n;
        owner.settledStakeLamports += receipt.stakeLamports;
        owner.earnedProtocolFeesLamports += fee;
        settlementCount += 1;
      } else {
        refundedStake += receipt.stakeLamports;
        owner.refundedStakeLamports += receipt.stakeLamports;
        refundCount += 1;
      }
      owners.set(receipt.owner, owner);
      proofDigest.update([isPlayPlacement(receipt) ? "play" : "wallet",
        receipt.placementSlot, receipt.signature, receipt.instructionIndex,
        receipt.betAddress, receipt.owner, receipt.referrer, receipt.stakeLamports,
        ...(isPlayPlacement(receipt)
          ? [receipt.playAddress, receipt.delegate, receipt.sponsor]
          : [receipt.nonce]),
        action.kind, action.slot, action.signature, action.instructionIndex, action.payout].join(":") + "\n");
    }
    const lockedMax = grossReserve < maxEpochAward ? grossReserve : maxEpochAward;
    const volumeCap = (settledStake * BigInt(volumeBps) / 10_000n) < maxEpochAward
      ? settledStake * BigInt(volumeBps) / 10_000n : maxEpochAward;
    const feeCap = (earnedFees * BigInt(feeAllocationBps) / 10_000n) < maxEpochAward
      ? earnedFees * BigInt(feeAllocationBps) / 10_000n : maxEpochAward;
    const pool = [volumeCap, feeCap, lockedMax].reduce((a, b) => a < b ? a : b);
    const ownerCount = epoch.readBigUInt64LE(96);
    const summary = createHash("sha256")
      .update("PARABOLA_REFERRAL_V4_SUMMARY_V1")
      .update(escrowKey.toBuffer()).update(u64(index)).update(u64(endSlot))
      .update(escrow.subarray(136, 168)).update(u128(settledStake))
      .update(u128(earnedFees)).update(u64(lockedMax)).update(u64(pool))
      .update(u64(BigInt(owners.size))).digest();
    if (ownerCount !== BigInt(owners.size) || le128(epoch, 80) !== settledStake ||
        le128(epoch, 113) !== earnedFees || le128(epoch, 129) !== grossReserve ||
        epoch.readBigUInt64LE(145) !== lockedMax || epoch.readBigUInt64LE(153) !== pool ||
        publication.pool !== pool || !epoch.subarray(169, 201).equals(summary)) {
      fail("V4 replayed epoch totals, pool, or summary differ from canonical account");
    }
    const outputOwners = [...owners.values()].sort((a, b) => a.owner.localeCompare(b.owner));
    for (const owner of outputOwners) {
      const [ownerPda, bump] = PublicKey.findProgramAddressSync([
        Buffer.from("referral_owner_epoch_v4"), escrowKey.toBuffer(), u64(index),
        new PublicKey(owner.owner).toBuffer(),
      ], this.program);
      const data = await immutableAccount(this.primary, this.audit, ownerPda, this.program,
        publicationSlot, "OwnerEpochVolumeV4", OWNER_EPOCH_VOLUME_V4_ACCOUNT_BYTES,
        [[0, 192], [201, 202]]);
      if (!data.subarray(8, 40).equals(escrowKey.toBuffer()) ||
          !data.subarray(40, 72).equals(epochKey.toBuffer()) ||
          !data.subarray(72, 104).equals(new PublicKey(owner.owner).toBuffer()) ||
          !data.subarray(104, 136).equals(new PublicKey(owner.referrer).toBuffer()) ||
          data[201] !== bump || le128(data, 136) !== 0n ||
          le128(data, 152) !== owner.settledStakeLamports ||
          le128(data, 168) !== owner.earnedProtocolFeesLamports ||
          data.readBigUInt64LE(184) !== 0n) {
        fail("V4 replayed owner counters differ from permanent owner epoch account");
      }
      proofDigest.update([owner.owner, owner.referrer, owner.settledStakeLamports,
        owner.earnedProtocolFeesLamports, owner.refundedStakeLamports].join(":") + "\n");
    }
    proofDigest.update(`${publication.slot}:${publication.signature}:${publication.instructionIndex}:` +
      `${pool}:${summary.toString("hex")}\n`);
    return { escrowAddress, epochAddress, publicationSlot, coveredFromSlot: fromSlot,
      coverageDigest: coverage, replayDigest: proofDigest.digest("hex"),
      placementCount: placements.length, settlementCount, refundCount,
      settledStakeLamports: settledStake, earnedProtocolFeesLamports: earnedFees,
      refundedStakeLamports: refundedStake, openPendingBets: 0,
      pendingStakeLamports: 0n, poolLamports: pool, owners: outputOwners };
  }

  private async verifyPinnedProgramData(minimumSlot: number): Promise<void> {
    const [one, two] = await Promise.all([
      this.primary.getAccountInfoAndContext(this.program, "finalized"),
      this.audit.getAccountInfoAndContext(this.program, "finalized"),
    ]);
    const [programDataAddress] = PublicKey.findProgramAddressSync([
      this.program.toBuffer(),
    ], UPGRADEABLE_LOADER);
    const validProgram = (response: RpcResponseAndContext<AccountInfo<Buffer> | null>) =>
      Number.isSafeInteger(response.context.slot) && response.context.slot >= minimumSlot &&
      response.value?.executable === true && response.value.owner.equals(UPGRADEABLE_LOADER) &&
      response.value.data.length === 36 && response.value.data.readUInt32LE(0) === 2 &&
      response.value.data.subarray(4, 36).equals(programDataAddress.toBuffer());
    if (!validProgram(one) || !validProgram(two)) {
      fail("V4 replay program is not the pinned finalized upgradeable deployment");
    }
    const [left, right] = await Promise.all([
      this.primary.getAccountInfoAndContext(programDataAddress, "finalized"),
      this.audit.getAccountInfoAndContext(programDataAddress, "finalized"),
    ]);
    const validProgramData = (response: RpcResponseAndContext<AccountInfo<Buffer> | null>) =>
      Number.isSafeInteger(response.context.slot) && response.context.slot >= minimumSlot &&
      response.value !== null && !response.value.executable &&
      response.value.owner.equals(UPGRADEABLE_LOADER) && response.value.data.length > 45 &&
      response.value.data.readUInt32LE(0) === 3 &&
      response.value.data.readBigUInt64LE(4) === BigInt(this.deploymentSlot) &&
      (response.value.data[12] === 0 || response.value.data[12] === 1) &&
      createHash("sha256").update(response.value.data).digest("hex") === this.programDataSha256;
    if (!validProgramData(left) || !validProgramData(right) ||
        !left.value!.data.equals(right.value!.data)) {
      fail("V4 replay ProgramData hash, deployment slot, or provider copy differs from reviewed pin");
    }
  }

  ensureThrough(endSlot: number): Promise<boolean> {
    const task = this.queue.then(async () => {
      try { return await this.advanceOnce(endSlot); }
      catch (error) {
        const reason = error instanceof ReferralV4ArchiveError ? error.message
          : "V4 archive RPC or SQLite read failed";
        this.readinessReason = reason;
        throw error instanceof ReferralV4ArchiveError ? error : new ReferralV4ArchiveError(reason);
      }
    });
    this.queue = task.then(() => undefined, () => undefined);
    return task;
  }

  private validBlock(slot: number, value: unknown): value is ArchiveBlockInput {
    return !!value && typeof value === "object" &&
      canonicalKey((value as ArchiveBlockInput).blockhash) &&
      canonicalKey((value as ArchiveBlockInput).previousBlockhash) &&
      Number.isSafeInteger((value as ArchiveBlockInput).parentSlot) &&
      (value as ArchiveBlockInput).parentSlot < slot &&
      Array.isArray((value as ArchiveBlockInput).transactions);
  }

  private blockReceipt(slot: number, block: ArchiveBlockInput): ArchiveBlock {
    const digest = createHash("sha256").update("PARABOLA_REFERRAL_V4_BLOCK_RECEIPT_V1\n")
      .update(`${slot}:${block.blockhash}:${block.previousBlockhash}:${block.parentSlot}\n`);
    const transactions: ArchiveBlock["transactions"] = [];
    const signatures = new Set<string>();
    for (const [index, item] of block.transactions.entries()) {
      const signature = item.transaction?.signatures?.[0];
      if (!signature || !SIGNATURE.test(signature) || signatures.has(signature) ||
          !item.meta || item.meta.err === undefined) {
        fail(`malformed finalized V4 transaction at block ${slot}`);
      }
      signatures.add(signature);
      const parsed = { slot, transaction: item.transaction, meta: item.meta } as ParsedTransactionWithMeta;
      let shape: string;
      try { shape = signedShape(parsed); }
      catch { fail(`malformed finalized V4 transaction at block ${slot}`); }
      const messageHash = createHash("sha256").update(shape).digest("hex");
      const succeeded = item.meta.err === null;
      digest.update(`${signature}:${succeeded ? 1 : 0}:${messageHash}\n`);
      const relevant = item.transaction.message.instructions.some((instruction) =>
        instruction.programId.equals(this.program));
      transactions.push({ signature, index, messageHash, signedShape: shape,
        succeeded, relevant, parsed });
    }
    return { slot, parentSlot: block.parentSlot, blockhash: block.blockhash,
      previousBlockhash: block.previousBlockhash, digest: digest.digest("hex"), transactions };
  }

  private async readBlock(slot: number): Promise<ArchiveBlock> {
    const config = { commitment: "finalized", maxSupportedTransactionVersion: 1,
      transactionDetails: "full", rewards: false } as const;
    const [one, two] = await Promise.all([
      this.primary.getParsedBlock(slot, config), this.audit.getParsedBlock(slot, config),
    ]);
    if (!this.validBlock(slot, one) || !this.validBlock(slot, two) ||
        one.blockhash !== two.blockhash ||
        one.previousBlockhash !== two.previousBlockhash || one.parentSlot !== two.parentSlot ||
        one.transactions.length !== two.transactions.length) {
      fail(`finalized V4 block ${slot} differs between archival providers`);
    }
    const left = this.blockReceipt(slot, one);
    const right = this.blockReceipt(slot, two);
    for (const [index, item] of left.transactions.entries()) {
      const other = right.transactions[index];
      if (item.signature !== other.signature || item.succeeded !== other.succeeded) {
        fail(`finalized V4 transaction list differs at block ${slot}`);
      }
      if (item.signedShape !== other.signedShape) {
        fail(`signed V4 transaction differs at block ${slot}`);
      }
    }
    return left;
  }

  private roundsFor(tx: ParsedTransactionWithMeta, transactionIndex: number): V4RoundReceipt[] {
    const rounds: V4RoundReceipt[] = [];
    for (const [instructionIndex, instruction] of tx.transaction.message.instructions.entries()) {
      if (!instruction.programId.equals(this.program)) continue;
      if (!("data" in instruction) || !("accounts" in instruction)) {
        fail("V4 program instruction is not a raw top-level instruction");
      }
      let data: Buffer;
      try { data = decodeBase58(instruction.data); }
      catch { fail("malformed V4 instruction data"); }
      if (!data.subarray(0, 8).equals(OPEN_ROUND_DISC)) continue;
      if (data.length !== 32 || instruction.accounts.length !== 5) {
        fail("V4 Round opener ABI differs from pinned source");
      }
      const [vault, exitGuard, roundAddress, operator, system] =
        instruction.accounts.map((item) => item.toBase58());
      const roundId = data.readBigUInt64LE(8);
      const startSlot = data.readBigUInt64LE(16);
      const duration = data.readBigUInt64LE(24);
      const endSlot = startSlot + duration;
      const [expectedRound] = PublicKey.findProgramAddressSync([
        Buffer.from("round"), data.subarray(8, 16),
      ], this.program);
      const [expectedExitGuard] = PublicKey.findProgramAddressSync([
        Buffer.from("exit_guard"), this.vault.toBuffer(),
      ], this.program);
      if (vault !== this.vault.toBase58() || exitGuard !== expectedExitGuard.toBase58() ||
          roundAddress !== expectedRound.toBase58() || system !== SystemProgram.programId.toBase58() ||
          !tx.transaction.message.accountKeys.some((item) => item.signer &&
            item.pubkey.toBase58() === operator) ||
          startSlot < BigInt(tx.slot) + 10n || startSlot > BigInt(tx.slot) + 150n ||
          duration < 10n || duration > 300n || endSlot > U64_MAX) {
        fail("V4 Round opener is not canonical or violates pinned slot bounds");
      }
      rounds.push({ roundAddress, signature: tx.transaction.signatures[0], instructionIndex,
        openingSlot: tx.slot, transactionIndex, roundId, startSlot, endSlot });
    }
    if (new Set(rounds.map((item) => item.roundAddress)).size !== rounds.length) {
      fail("ambiguous V4 Round opener within one transaction");
    }
    return rounds;
  }

  private archivedRound(roundAddress: string, placementSlot: number, transactionIndex: number,
    instructionIndex: number, currentBlockRounds: readonly V4RoundReceipt[]): V4RoundReceipt {
    const sameBlock = currentBlockRounds.filter((item) => item.roundAddress === roundAddress &&
      item.openingSlot === placementSlot && (item.transactionIndex < transactionIndex ||
        (item.transactionIndex === transactionIndex && item.instructionIndex < instructionIndex)));
    if (sameBlock.length > 1) fail("ambiguous V4 Round opener in current block");
    if (sameBlock.length === 1) return sameBlock[0];
    const row = this.db.prepare("SELECT r.*,t.succeeded,t.slot AS transaction_slot," +
      "t.transaction_index AS indexed_transaction_index," +
      "b.slot AS block_slot FROM referral_v4_index_rounds r " +
      "JOIN referral_v4_index_transactions t ON t.namespace = r.namespace AND t.signature = r.signature " +
      "JOIN referral_v4_index_blocks b ON b.namespace = r.namespace AND b.slot = r.slot " +
      "WHERE r.namespace = ? AND r.round_address = ?")
      .get(this.namespace, roundAddress) as Record<string, unknown> | undefined;
    if (!row || row.succeeded !== 1 || row.transaction_slot !== row.slot ||
        row.block_slot !== row.slot || !SIGNATURE.test(String(row.signature)) ||
        !Number.isSafeInteger(row.instruction_index) || Number(row.instruction_index) < 0 ||
        !Number.isSafeInteger(row.transaction_index) || Number(row.transaction_index) < 0 ||
        row.indexed_transaction_index !== row.transaction_index ||
        !Number.isSafeInteger(row.slot) || Number(row.slot) < this.activationSlot ||
        Number(row.slot) > placementSlot ||
        (Number(row.slot) === placementSlot &&
          (Number(row.transaction_index) > transactionIndex ||
            (Number(row.transaction_index) === transactionIndex &&
              Number(row.instruction_index) >= instructionIndex)))) {
      fail("V4 placement lacks an earlier archived canonical Round opener");
    }
    try {
      const roundId = BigInt(String(row.round_id));
      const startSlot = BigInt(String(row.start_slot));
      const endSlot = BigInt(String(row.end_slot));
      if (roundId < 0n || roundId > U64_MAX) fail("V4 archived Round receipt is corrupt");
      const roundIdBytes = Buffer.alloc(8);
      roundIdBytes.writeBigUInt64LE(roundId);
      const [canonical] = PublicKey.findProgramAddressSync([
        Buffer.from("round"), roundIdBytes,
      ], this.program);
      if (startSlot < BigInt(Number(row.slot)) + 10n ||
          startSlot > BigInt(Number(row.slot)) + 150n || endSlot < startSlot + 10n ||
          endSlot > startSlot + 300n || endSlot > U64_MAX ||
          canonical.toBase58() !== roundAddress) fail("V4 archived Round receipt is corrupt");
      return { roundAddress, signature: String(row.signature),
        instructionIndex: Number(row.instruction_index), openingSlot: Number(row.slot),
        transactionIndex: Number(row.transaction_index), roundId, startSlot, endSlot };
    } catch { fail("V4 archived Round receipt is corrupt"); }
  }

  private async placementsFor(tx: ParsedTransactionWithMeta, transactionIndex: number,
    currentBlockRounds: readonly V4RoundReceipt[]): Promise<AnyV4PlacementReceipt[]> {
    const placements: AnyV4PlacementReceipt[] = [];
    for (const [instructionIndex, instruction] of tx.transaction.message.instructions.entries()) {
      if (!instruction.programId.equals(this.program)) continue;
      if (!("data" in instruction) || !("accounts" in instruction)) {
        fail("V4 program instruction is not a raw top-level instruction");
      }
      let data: Buffer;
      try { data = decodeBase58(instruction.data); }
      catch { fail("malformed V4 instruction data"); }
      if (data.subarray(0, 8).equals(PLACE_PLAY_DISC)) {
        if (data.length !== 20 || instruction.accounts.length !== 14) {
          fail("V4 Play placement instruction ABI differs from pinned source");
        }
        const [vault, round, play, session, router, escrow, epoch, binding,
          referrerAccount, ownerVolume, bet, delegate, sponsor, system] =
          instruction.accounts.map((item) => item.toBase58());
        const signed = tx.transaction.message.accountKeys;
        if (vault !== this.vault.toBase58() || system !== SystemProgram.programId.toBase58() ||
            !signed.some((item) => item.signer && item.pubkey.toBase58() === delegate) ||
            !signed.some((item) => item.signer && item.writable &&
              item.pubkey.toBase58() === sponsor) ||
            ![round, play, session, router, escrow, epoch, binding, referrerAccount,
              ownerVolume, bet, delegate, sponsor].every(canonicalKey)) {
          fail("V4 Play placement accounts or delegate/sponsor signers are invalid");
        }
        const stakeLamports = data.readBigUInt64LE(8);
        const maxCashoutBps = data.readUInt32LE(16);
        if (stakeLamports < 10_000_000n || stakeLamports > 10_000_000_000n ||
            maxCashoutBps < 10_103 || maxCashoutBps > 1_000_000) {
          fail("V4 Play placement stake or cashout cap is invalid");
        }
        const roundKey = new PublicKey(round);
        const escrowKey = new PublicKey(escrow);
        const epochKey = new PublicKey(epoch);
        const playKey = new PublicKey(play);
        const playData = await immutableAccount(this.primary, this.audit, playKey,
          this.program, tx.slot, "PlayAccount", PLAY_ACCOUNT_BYTES, [[0, 40], [80, 81]]);
        const ownerKey = new PublicKey(playData.subarray(8, 40));
        const owner = ownerKey.toBase58();
        const [expectedPlay, playBump] = PublicKey.findProgramAddressSync([
          Buffer.from("play"), ownerKey.toBuffer(),
        ], this.program);
        const [expectedSession] = PublicKey.findProgramAddressSync([
          Buffer.from("play_session"), ownerKey.toBuffer(),
        ], this.program);
        const [expectedBet] = PublicKey.findProgramAddressSync([
          Buffer.from("play_bet_v4"), roundKey.toBuffer(), ownerKey.toBuffer(),
        ], this.program);
        const [expectedRouter] = PublicKey.findProgramAddressSync([
          Buffer.from("referral_router_v4"), this.vault.toBuffer(),
        ], this.program);
        const [expectedBinding, bindingBump] = PublicKey.findProgramAddressSync([
          Buffer.from("referral_binding"), ownerKey.toBuffer(),
        ], this.program);
        if (expectedPlay.toBase58() !== play || playData[80] !== playBump ||
            expectedSession.toBase58() !== session || expectedBet.toBase58() !== bet ||
            expectedRouter.toBase58() !== router || expectedBinding.toBase58() !== binding) {
          fail("V4 Play placement PDA differs from source ABI");
        }
        const [escrowData, epochData, bindingData, ownerData] = await Promise.all([
          immutableAccount(this.primary, this.audit, escrowKey, this.program, tx.slot,
            "ReferralEscrowV4", REFERRAL_ESCROW_V4_ACCOUNT_BYTES, [[0, 228], [317, 318]]),
          immutableAccount(this.primary, this.audit, epochKey, this.program, tx.slot,
            "ReferralEpochV4", REFERRAL_EPOCH_V4_ACCOUNT_BYTES, [[0, 56], [203, 204]]),
          immutableAccount(this.primary, this.audit, new PublicKey(binding), this.program, tx.slot,
            "ReferralBinding", BINDING_BYTES, [[0, BINDING_BYTES]]),
          immutableAccount(this.primary, this.audit, new PublicKey(ownerVolume), this.program, tx.slot,
            "OwnerEpochVolumeV4", OWNER_EPOCH_VOLUME_V4_ACCOUNT_BYTES,
            [[0, 136], [201, 202]]),
        ]);
        const roundReceipt = this.archivedRound(round, tx.slot, transactionIndex,
          instructionIndex, currentBlockRounds);
        if (BigInt(tx.slot) >= roundReceipt.startSlot) {
          fail("V4 Play placement is after the archived Round betting window");
        }
        const [expectedEscrow, escrowBump] = PublicKey.findProgramAddressSync([
          Buffer.from("referral_escrow_v4"), escrowData.subarray(104, 136),
        ], this.program);
        const campaignStart = escrowData.readBigUInt64LE(168);
        const epochLength = escrowData.readBigUInt64LE(176);
        if (expectedEscrow.toBase58() !== escrow || escrowData[317] !== escrowBump ||
            !escrowData.subarray(8, 40).equals(this.vault.toBuffer()) ||
            epochLength === 0n || BigInt(tx.slot) < campaignStart) {
          fail("V4 Play placement escrow is invalid");
        }
        const epochIndex = epochData.readBigUInt64LE(40);
        const epochEnd = epochData.readBigUInt64LE(48);
        const cohort = (BigInt(tx.slot) - campaignStart) / epochLength;
        const expectedEnd = campaignStart + (epochIndex + 1n) * epochLength - 1n;
        const [expectedEpoch, epochBump] = PublicKey.findProgramAddressSync([
          Buffer.from("referral_epoch_v4"), escrowKey.toBuffer(), epochData.subarray(40, 48),
        ], this.program);
        const [expectedOwner, ownerBump] = PublicKey.findProgramAddressSync([
          Buffer.from("referral_owner_epoch_v4"), escrowKey.toBuffer(),
          epochData.subarray(40, 48), ownerKey.toBuffer(),
        ], this.program);
        if (epochIndex !== cohort || expectedEnd > U64_MAX || epochEnd !== expectedEnd ||
            epochData[203] !== epochBump || !epochData.subarray(8, 40).equals(escrowKey.toBuffer()) ||
            expectedEpoch.toBase58() !== epoch || expectedOwner.toBase58() !== ownerVolume) {
          fail("V4 Play placement cohort is invalid");
        }
        const referrer = new PublicKey(bindingData.subarray(40, 72));
        const boundAt = bindingData.readBigUInt64LE(72);
        if (!bindingData.subarray(8, 40).equals(ownerKey.toBuffer()) ||
            referrer.equals(ownerKey) || referrerAccount !== referrer.toBase58() ||
            bindingData[80] !== bindingBump || ownerData[201] !== ownerBump ||
            boundAt >= BigInt(tx.slot) ||
            !ownerData.subarray(8, 40).equals(escrowKey.toBuffer()) ||
            !ownerData.subarray(40, 72).equals(epochKey.toBuffer()) ||
            !ownerData.subarray(72, 104).equals(ownerKey.toBuffer()) ||
            !ownerData.subarray(104, 136).equals(referrer.toBuffer())) {
          fail("V4 Play owner-epoch attribution differs from immutable binding");
        }
        placements.push({ kind: "play-balance", betAddress: bet,
          signature: tx.transaction.signatures[0], instructionIndex, placementSlot: tx.slot,
          roundAddress: round, escrowAddress: escrow, epochAddress: epoch,
          owner, referrer: referrer.toBase58(), stakeLamports, maxCashoutBps,
          playAddress: play, delegate, sponsor });
        continue;
      }
      if (!data.subarray(0, 8).equals(PLACE_DISC)) continue;
      if (data.length !== 28 || instruction.accounts.length !== 11) {
        fail("V4 placement instruction ABI differs from pinned source");
      }
      const [vault, round, router, escrow, epoch, binding, referrerAccount,
        ownerVolume, bet, owner, system] =
        instruction.accounts.map((item) => item.toBase58());
      if (vault !== this.vault.toBase58() || system !== SystemProgram.programId.toBase58() ||
          !tx.transaction.message.accountKeys.some((item) => item.signer &&
            item.pubkey.toBase58() === owner) || owner === null ||
          ![round, escrow, epoch, binding, referrerAccount, ownerVolume, bet, owner]
            .every(canonicalKey)) {
        fail("V4 placement accounts or player signer are invalid");
      }
      const nonce = data.readBigUInt64LE(8);
      const stakeLamports = data.readBigUInt64LE(16);
      const maxCashoutBps = data.readUInt32LE(24);
      if (stakeLamports < 10_000_000n || stakeLamports > 10_000_000_000n ||
          maxCashoutBps < 10_103 || maxCashoutBps > 1_000_000) {
        fail("V4 placement stake or cashout cap is invalid");
      }
      const roundKey = new PublicKey(round);
      const escrowKey = new PublicKey(escrow);
      const epochKey = new PublicKey(epoch);
      const ownerKey = new PublicKey(owner);
      const [expectedBet] = PublicKey.findProgramAddressSync([
        Buffer.from("bet_v4"), roundKey.toBuffer(), ownerKey.toBuffer(), data.subarray(8, 16),
      ], this.program);
      const [expectedRouter] = PublicKey.findProgramAddressSync([
        Buffer.from("referral_router_v4"), this.vault.toBuffer(),
      ], this.program);
      const [expectedBinding, bindingBump] = PublicKey.findProgramAddressSync([
        Buffer.from("referral_binding"), ownerKey.toBuffer(),
      ], this.program);
      if (expectedBet.toBase58() !== bet || expectedRouter.toBase58() !== router ||
          expectedBinding.toBase58() !== binding) fail("V4 placement PDA differs from source ABI");
      const [escrowData, epochData, bindingData, ownerData] = await Promise.all([
        immutableAccount(this.primary, this.audit, escrowKey, this.program, tx.slot,
          "ReferralEscrowV4", REFERRAL_ESCROW_V4_ACCOUNT_BYTES, [[0, 228], [317, 318]]),
        immutableAccount(this.primary, this.audit, epochKey, this.program, tx.slot,
          "ReferralEpochV4", REFERRAL_EPOCH_V4_ACCOUNT_BYTES, [[0, 56], [203, 204]]),
        immutableAccount(this.primary, this.audit, new PublicKey(binding), this.program, tx.slot,
          "ReferralBinding", BINDING_BYTES, [[0, BINDING_BYTES]]),
        immutableAccount(this.primary, this.audit, new PublicKey(ownerVolume), this.program, tx.slot,
          "OwnerEpochVolumeV4", OWNER_EPOCH_VOLUME_V4_ACCOUNT_BYTES,
          [[0, 136], [201, 202]]),
      ]);
      const roundReceipt = this.archivedRound(round, tx.slot, transactionIndex,
        instructionIndex, currentBlockRounds);
      if (BigInt(tx.slot) >= roundReceipt.startSlot) {
        fail("V4 placement is after the archived Round betting window");
      }
      const campaignHash = escrowData.subarray(104, 136);
      const [expectedEscrow, escrowBump] = PublicKey.findProgramAddressSync([
        Buffer.from("referral_escrow_v4"), campaignHash,
      ], this.program);
      const campaignStart = escrowData.readBigUInt64LE(168);
      const epochLength = escrowData.readBigUInt64LE(176);
      if (expectedEscrow.toBase58() !== escrow || escrowData[317] !== escrowBump ||
          !escrowData.subarray(8, 40).equals(this.vault.toBuffer()) ||
          epochLength === 0n || BigInt(tx.slot) < campaignStart) {
        fail("V4 placement escrow is invalid");
      }
      const epochIndex = epochData.readBigUInt64LE(40);
      const epochEnd = epochData.readBigUInt64LE(48);
      const cohort = (BigInt(tx.slot) - campaignStart) / epochLength;
      const expectedEnd = campaignStart + (epochIndex + 1n) * epochLength - 1n;
      const [expectedEpoch, epochBump] = PublicKey.findProgramAddressSync([
        Buffer.from("referral_epoch_v4"), escrowKey.toBuffer(), epochData.subarray(40, 48),
      ], this.program);
      const [expectedOwner, ownerBump] = PublicKey.findProgramAddressSync([
        Buffer.from("referral_owner_epoch_v4"), escrowKey.toBuffer(),
        epochData.subarray(40, 48), ownerKey.toBuffer(),
      ], this.program);
      if (epochIndex !== cohort || expectedEnd > U64_MAX || epochEnd !== expectedEnd ||
          epochData[203] !== epochBump || !epochData.subarray(8, 40).equals(escrowKey.toBuffer()) ||
          expectedEpoch.toBase58() !== epoch || expectedOwner.toBase58() !== ownerVolume) {
        fail("V4 placement cohort is invalid");
      }
      const boundOwner = new PublicKey(bindingData.subarray(8, 40));
      const referrer = new PublicKey(bindingData.subarray(40, 72));
      const boundAt = bindingData.readBigUInt64LE(72);
      if (!boundOwner.equals(ownerKey) || referrer.equals(ownerKey) ||
          referrerAccount !== referrer.toBase58() ||
          bindingData[80] !== bindingBump || ownerData[201] !== ownerBump ||
          boundAt >= BigInt(tx.slot) || !ownerData.subarray(8, 40).equals(escrowKey.toBuffer()) ||
          !ownerData.subarray(40, 72).equals(epochKey.toBuffer()) ||
          !ownerData.subarray(72, 104).equals(ownerKey.toBuffer()) ||
          !ownerData.subarray(104, 136).equals(referrer.toBuffer())) {
        fail("V4 owner-epoch attribution differs from immutable binding");
      }
      placements.push({ betAddress: bet, signature: tx.transaction.signatures[0],
        instructionIndex, placementSlot: tx.slot, roundAddress: round,
        escrowAddress: escrow, epochAddress: epoch, owner,
        referrer: referrer.toBase58(), nonce, stakeLamports, maxCashoutBps });
    }
    if (new Set(placements.map((item) => item.betAddress)).size !== placements.length) {
      fail("ambiguous V4 Bet PDA within one transaction");
    }
    return placements;
  }

  private async verifyCheckpoint(cursor: CursorRow): Promise<void> {
    if (cursor.last_block_slot === null) {
      if (cursor.covered_slot >= this.activationSlot && !this.deploymentAnchor()) {
        fail("V4 covered archive has no deployment anchor");
      }
      return;
    }
    const row = this.db.prepare("SELECT blockhash,previous_blockhash,parent_slot," +
      "transaction_count,digest FROM referral_v4_index_blocks " +
      "WHERE namespace = ? AND slot = ?").get(this.namespace, cursor.last_block_slot) as
      { blockhash: string; previous_blockhash: string; parent_slot: number;
        transaction_count: number; digest: string } | undefined;
    if (!row || row.blockhash !== cursor.last_blockhash || !SHA256.test(row.digest) ||
        !canonicalKey(row.previous_blockhash) || !Number.isSafeInteger(row.parent_slot) ||
        !Number.isSafeInteger(row.transaction_count) || row.transaction_count < 0) {
      fail("V4 archive checkpoint is missing or corrupt");
    }
    const [first, auditFirst] = await Promise.all([
      this.primary.getFirstAvailableBlock(), this.audit.getFirstAvailableBlock(),
    ]);
    if (!Number.isSafeInteger(first) || !Number.isSafeInteger(auditFirst)) {
      fail("V4 archival provider retention boundary is invalid");
    }
    let live: ArchiveBlock | null = null;
    if (first <= cursor.last_block_slot && auditFirst <= cursor.last_block_slot) {
      live = await this.readBlock(cursor.last_block_slot);
    } else if (first <= cursor.last_block_slot || auditFirst <= cursor.last_block_slot) {
      // This block was independently compared before commit. After one RPC
      // prunes it, compare the survivor against the durable receipt rather
      // than treating the checkpoint as unverifiable by every live source.
      const retained = first <= cursor.last_block_slot ? this.primary : this.audit;
      const block = await retained.getParsedBlock(cursor.last_block_slot, {
        commitment: "finalized", maxSupportedTransactionVersion: 1,
        transactionDetails: "full", rewards: false,
      });
      if (!this.validBlock(cursor.last_block_slot, block)) {
        fail("retained V4 archival provider lacks the finalized checkpoint block");
      }
      live = this.blockReceipt(cursor.last_block_slot, block);
    }
    if (live && (live.blockhash !== row.blockhash ||
        live.previousBlockhash !== row.previous_blockhash ||
        live.parentSlot !== row.parent_slot ||
        live.transactions.length !== row.transaction_count || live.digest !== row.digest)) {
      fail("finalized V4 archive checkpoint rolled back or changed");
    }
  }

  private persistBlock(expectedCovered: number, block: ArchiveBlock,
    rounds: V4RoundReceipt[], placements: AnyV4PlacementReceipt[]): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (this.cursor().covered_slot !== expectedCovered) fail("concurrent V4 archive cursor update");
      this.db.prepare("INSERT INTO referral_v4_index_blocks VALUES (?,?,?,?,?,?,?)")
        .run(this.namespace, block.slot, block.parentSlot, block.blockhash, block.previousBlockhash,
          block.transactions.length, block.digest);
      const transactionInsert = this.db.prepare("INSERT INTO referral_v4_index_transactions VALUES (?,?,?,?,?,?)");
      const relevant = block.transactions.filter((item) => item.relevant);
      const shapeInsert = this.db.prepare("INSERT INTO referral_v4_index_signed_messages VALUES (?,?,?)");
      for (const tx of relevant) {
        transactionInsert.run(this.namespace, tx.signature, block.slot, tx.index,
          tx.messageHash, tx.succeeded ? 1 : 0);
        shapeInsert.run(this.namespace, tx.signature, tx.signedShape);
      }
      this.db.prepare("INSERT INTO referral_v4_index_message_checkpoints VALUES (?,?,?,?)")
        .run(this.namespace, block.slot, relevant.length,
          relevantMessageDigest(block.slot, relevant));
      const windowStart = expectedCovered + 1;
      this.db.prepare("INSERT INTO referral_v4_index_coverage_windows VALUES (?,?,?,?,?)")
        .run(this.namespace, windowStart, block.slot, 1,
          producedWindowDigest(windowStart, block.slot, [block.slot]));
      const roundInsert = this.db.prepare("INSERT INTO referral_v4_index_rounds VALUES (?,?,?,?,?,?,?,?,?)");
      for (const round of rounds) {
        const tx = block.transactions.find((item) => item.signature === round.signature &&
          item.succeeded && item.relevant && item.index === round.transactionIndex &&
          item.parsed.transaction.message.instructions[round.instructionIndex]?.programId.equals(this.program));
        if (!tx) fail("V4 Round receipt has no successful indexed transaction");
        roundInsert.run(this.namespace, round.roundAddress, round.signature,
          round.instructionIndex, block.slot, round.transactionIndex, round.roundId.toString(),
          round.startSlot.toString(), round.endSlot.toString());
      }
      const placementInsert = this.db.prepare("INSERT INTO referral_v4_index_placements VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)");
      const playPlacementInsert = this.db.prepare("INSERT INTO referral_v4_index_play_placements VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)");
      for (const placement of placements) {
        const tx = block.transactions.find((item) => item.signature === placement.signature &&
          item.succeeded && item.relevant && item.parsed.slot === block.slot &&
          item.parsed.transaction.message.instructions[placement.instructionIndex]?.programId.equals(this.program));
        if (!tx) fail("V4 placement receipt has no successful indexed transaction");
        if (isPlayPlacement(placement)) {
          playPlacementInsert.run(this.namespace, placement.betAddress, placement.signature,
            placement.instructionIndex, block.slot, placement.roundAddress,
            placement.escrowAddress, placement.epochAddress, placement.owner,
            placement.referrer, placement.stakeLamports.toString(),
            placement.maxCashoutBps, placement.playAddress, placement.delegate,
            placement.sponsor);
        } else {
          placementInsert.run(this.namespace, placement.betAddress, placement.signature,
            placement.instructionIndex, block.slot, placement.roundAddress, placement.escrowAddress,
            placement.epochAddress, placement.owner, placement.referrer, placement.nonce.toString(),
            placement.stakeLamports.toString(), placement.maxCashoutBps);
        }
      }
      this.db.prepare("UPDATE referral_v4_index_cursor SET covered_slot = ?, last_block_slot = ?, " +
        "last_blockhash = ? WHERE namespace = ?")
        .run(block.slot, block.slot, block.blockhash, this.namespace);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      if (error instanceof ReferralV4ArchiveError) throw error;
      throw new ReferralV4ArchiveError("duplicate or corrupt V4 archive receipt: " +
        (error instanceof Error ? error.message : String(error)));
    }
  }

  private markCovered(expectedCovered: number, endSlot: number): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (this.cursor().covered_slot !== expectedCovered) fail("concurrent V4 archive cursor update");
      this.db.prepare("INSERT INTO referral_v4_index_coverage_windows VALUES (?,?,?,?,?)")
        .run(this.namespace, expectedCovered + 1, endSlot, 0,
          producedWindowDigest(expectedCovered + 1, endSlot, []));
      this.db.prepare("UPDATE referral_v4_index_cursor SET covered_slot = ? WHERE namespace = ?")
        .run(endSlot, this.namespace);
      this.db.exec("COMMIT");
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }

  private async advanceOnce(endSlot: number): Promise<boolean> {
    if (!Number.isSafeInteger(endSlot) || endSlot < this.activationSlot) {
      fail("V4 archive target precedes reviewed activation slot");
    }
    const [genesis, auditGenesis] = await Promise.all([
      this.primary.getGenesisHash(), this.audit.getGenesisHash(),
    ]);
    if (genesis !== this.genesisHash || auditGenesis !== this.genesisHash) {
      fail("V4 archive providers are not on the pinned genesis");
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
      this.readinessReason = `both finalized V4 heads must pass slot ${end}`;
      return false;
    }
    if (!Number.isSafeInteger(first) || !Number.isSafeInteger(auditFirst) ||
        first > (cursor.covered_slot === this.activationSlot - 1 ? this.deploymentSlot : start) ||
        auditFirst > (cursor.covered_slot === this.activationSlot - 1 ? this.deploymentSlot : start)) {
      fail("finalized V4 placement history has been pruned");
    }
    if (!sortedSlots(slots, start, end) || !sortedSlots(auditSlots, start, end) ||
        JSON.stringify(slots) !== JSON.stringify(auditSlots)) {
      fail("finalized V4 produced-slot history differs between providers");
    }
    // ProgramData.slot is the upgrade block. Its full finalized blockhash is
    // the exact parent anchor for the first post-upgrade produced block,
    // including when activation is followed by skipped slots.
    const savedAnchor = cursor.last_block_slot === null ? this.deploymentAnchor() : null;
    const deploymentBlock = cursor.last_block_slot === null && !savedAnchor
      ? await this.readBlock(this.deploymentSlot) : null;
    if (deploymentBlock) this.persistDeploymentAnchor(deploymentBlock);
    let covered = cursor.covered_slot;
    let lastProduced = cursor.last_block_slot ?? this.deploymentSlot;
    let lastBlockhash = cursor.last_blockhash ?? savedAnchor?.blockhash ?? deploymentBlock!.blockhash;
    for (const slot of slots) {
      const block = await this.readBlock(slot);
      if (block.parentSlot !== lastProduced || block.previousBlockhash !== lastBlockhash) {
        fail(`finalized V4 block gap before slot ${slot}`);
      }
      const rounds: V4RoundReceipt[] = [];
      const placements: AnyV4PlacementReceipt[] = [];
      for (const tx of block.transactions) {
        if (!tx.succeeded || !tx.relevant) continue;
        rounds.push(...this.roundsFor(tx.parsed, tx.index));
        placements.push(...await this.placementsFor(tx.parsed, tx.index, rounds));
      }
      this.persistBlock(covered, block, rounds, placements);
      covered = slot;
      lastProduced = slot;
      lastBlockhash = block.blockhash;
    }
    // An empty finalized window is useful evidence by itself. Its next
    // produced child may be arbitrarily far away; the child-parent hash is
    // checked whenever that future block is eventually ingested.
    if (covered < end) this.markCovered(covered, end);
    if (end < endSlot) {
      this.readinessReason = `V4 archive indexed through slot ${end}; target ${endSlot} remains`;
      return false;
    }
    this.readinessReason = null;
    return true;
  }
}
