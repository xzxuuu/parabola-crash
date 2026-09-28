import { createHash, createPublicKey, verify } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, realpathSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ComputeBudgetProgram, Message, Transaction, VersionedTransaction,
  PublicKey } from "@solana/web3.js";
import { auditDurableV4SponsorAbsenceTranscript }
  from "./referral-v4-sponsor-absence.ts";
import { auditDurableV4SponsorCloseAbsenceTranscript }
  from "./referral-v4-sponsor-close-absence.ts";
import { auditDurableV4SponsorCashoutAbsenceTranscript }
  from "./referral-v4-sponsor-cashout-absence.ts";

/** Source-only V4 placement admission journal. It has no RPC, signer, send, or
 * live V2 relay dependency. A future gateway must verify every chain fact and
 * exact transaction instruction before calling it. One file serves exactly
 * one sponsor across every configured campaign. */
export interface V4SponsorLedgerIdentity {
  genesisHash: string;
  programId: string;
  programDataSha256: string;
  sponsor: string;
}

export interface V4SponsorLedgerLimits {
  rollingDayPermanentLamports: bigint;
  outstandingPlayBetRentLamports: bigint;
  minimumWalletReserveLamports: bigint;
  uniqueOwnersPerEpoch: number;
  uniqueOwnersPerReferrerEpoch: number;
  ownerActionsPerWindow: number;
  referrerActionsPerWindow: number;
  globalActionsPerWindow: number;
  actionWindowMs: number;
  campaigns: Record<string, { permanentLamports: bigint }>;
}

export interface V4SponsorIntent {
  /** Omitted only for existing referral callers and migrated rows. */
  routeKind?: "referral" | "unbound";
  campaign: string;
  round: string;
  owner: string;
  referrer: string;
  epochIndex: bigint;
  playBetAddress: string;
  ownerVolumeAddress: string;
  /** Exact inspected transaction message, including its blockhash. */
  message: Buffer;
  lastValidBlockHeight: bigint;
  firstOwnerInEpoch: boolean;
  ownerRentLamports: bigint;
  playBetRentLamports: bigint;
  maximumFeeLamports: bigint;
  /** Finalized/dual-RPC checked sponsor balance at the admission point. */
  observedSponsorBalanceLamports: bigint;
  /** The consistent chain context used by the external quote checker. */
  observedSlot: bigint;
  observedBlockHeight: bigint;
  /** Optional finalized checkpoint captured before signing. Legacy NULL rows
   * cannot acquire a later checkpoint when an intent is retried. */
  finalizedFloorSlot?: bigint;
  finalizedFloorBlockHeight?: bigint;
  finalizedFloorBlockhash?: string;
}

export type V4SponsorIntentStatus = "reserved_unsigned" | "signed" |
  "finalized_success" | "finalized_failure" | "rent_recovered" | "proven_absent";

export interface V4SponsorAdmission {
  key: string;
  messageSha256: string;
  status: V4SponsorIntentStatus;
  /** If already signed, only these same bytes can be rebroadcast. */
  signedTransaction: Buffer | null;
  signatureHex: string | null;
}

export interface V4SponsorSigningContext {
  /** Current independently checked chain height immediately before signing or retry. */
  observedBlockHeight: bigint;
  nowMs: number;
}

export interface V4SponsorFinalizedPlacement {
  signatureHex: string;
  finalizedSlot: bigint;
  sponsorPreLamports: bigint;
  sponsorPostLamports: bigint;
  feeLamports: bigint;
  ownerRentLamports: bigint;
  playBetRentLamports: bigint;
}

export interface V4SponsorFinalizedClose {
  closeSignatureHex: string;
  finalizedSlot: bigint;
  retentionSlot: bigint;
  terminal: boolean;
  rentPayer: string;
  playBetAddress: string;
  sponsorPreLamports: bigint;
  sponsorPostLamports: bigint;
  closeFeeLamports: bigint;
  rentReturnedLamports: bigint;
}

/** One immutable close attempt for a successfully placed PlayBetV4. A failed
 * finalized attempt may be followed by a new attempt; an uncertain one may
 * never be replaced with a different blockhash. */
export interface V4SponsorCloseFeeIntent {
  placementKey: string;
  message: Buffer;
  lastValidBlockHeight: bigint;
  observedSlot: bigint;
  observedBlockHeight: bigint;
  observedSponsorBalanceLamports: bigint;
  maximumFeeLamports: bigint;
  retentionSlot: bigint;
  /** Exact terminal PlayBet data observed by the external dual-RPC quote. */
  playBetDataSha256: string;
  finalizedFloorSlot: bigint;
  finalizedFloorBlockHeight: bigint;
  finalizedFloorBlockhash: string;
}

export interface V4SponsorCloseAdmission extends V4SponsorAdmission {
  placementKey: string;
  attempt: number;
}

export interface V4SponsorFinalizedCloseFailure {
  closeSignatureHex: string;
  finalizedSlot: bigint;
  sponsorPreLamports: bigint;
  sponsorPostLamports: bigint;
  closeFeeLamports: bigint;
}

/** One fee-only PlayBetV4 cashout attempt linked to a finalized placement.
 * The delegate has already signed; the sponsor has not. */
export interface V4SponsorCashoutFeeIntent {
  placementKey: string;
  delegateSignedTransaction: Buffer;
  lastValidBlockHeight: bigint;
  observedSlot: bigint;
  observedBlockHeight: bigint;
  observedSponsorBalanceLamports: bigint;
  maximumFeeLamports: bigint;
  finalizedFloorSlot: bigint;
  finalizedFloorBlockHeight: bigint;
  finalizedFloorBlockhash: string;
}

export interface V4SponsorCashoutAdmission extends V4SponsorAdmission {
  placementKey: string;
  attempt: number;
}

export interface V4SponsorFinalizedCashout {
  signatureHex: string;
  finalizedSlot: bigint;
  sponsorPreLamports: bigint;
  sponsorPostLamports: bigint;
  feeLamports: bigint;
  success: boolean;
}

type IntentRow = {
  intent_key: string; route_kind: "referral" | "unbound";
  campaign: string; round: string; owner: string;
  referrer: string; epoch_index: string; play_bet_address: string;
  owner_volume_address: string; message_sha256: string; last_valid_block_height: string;
  observed_balance: string; observed_slot: string; observed_block_height: string;
  finalized_floor_slot: string | null; finalized_floor_block_height: string | null;
  finalized_floor_blockhash: string | null;
  status: V4SponsorIntentStatus; first_owner: number; owner_rent: string;
  bet_rent: string; max_fee: string; actual_owner_rent: string | null;
  actual_bet_rent: string | null; actual_fee: string | null;
  signed_transaction: Uint8Array | null; signed_sha256: string | null;
  signature_hex: string | null; created_at: number; finalized_slot: string | null;
  close_signature_hex: string | null; close_finalized_slot: string | null;
  close_fee: string | null; close_recorded_at: number | null;
  absence_digest: string | null; absence_terminal_slot: string | null;
  absence_terminal_block_height: string | null;
};

type CloseRow = {
  close_key: string; placement_key: string; attempt: number;
  message_sha256: string; last_valid_block_height: string;
  observed_balance: string; observed_slot: string;
  observed_block_height: string; maximum_fee: string;
  retention_slot: string; play_bet_data_sha256: string;
  finalized_floor_slot: string | null; finalized_floor_block_height: string | null;
  finalized_floor_blockhash: string | null;
  absence_digest: string | null; absence_terminal_slot: string | null;
  absence_terminal_block_height: string | null;
  status: "reserved_unsigned" | "signed" | "finalized_success" | "finalized_failure" |
    "proven_absent";
  signed_transaction: Uint8Array | null; signed_sha256: string | null;
  signature_hex: string | null; created_at: number;
  actual_fee: string | null; finalized_slot: string | null;
  rent_returned: string | null; recorded_at: number | null;
};

type CashoutRow = {
  cashout_key: string; placement_key: string; attempt: number;
  message_sha256: string; delegate_signed_transaction: Uint8Array;
  delegate_signed_sha256: string; last_valid_block_height: string;
  observed_balance: string; observed_slot: string;
  observed_block_height: string; maximum_fee: string;
  finalized_floor_slot: string; finalized_floor_block_height: string;
  finalized_floor_blockhash: string;
  status: "reserved_unsigned" | "signed" | "finalized_success" | "finalized_failure" |
    "proven_absent";
  signed_transaction: Uint8Array | null; signed_sha256: string | null;
  signature_hex: string | null; created_at: number;
  actual_fee: string | null; finalized_slot: string | null;
  recorded_at: number | null;
  absence_digest: string | null; absence_terminal_slot: string | null;
  absence_terminal_block_height: string | null;
};

const DAY_MS = 86_400_000;
const MAX_PENDING_MS = 120_000;
const MAX_U64 = (1n << 64n) - 1n;
const ACTION = "place_referral_play_bet_v4";
const UNBOUND_ACTION = "place_play_bet";
export const V4_UNBOUND_CAMPAIGN = "unbound-play-v4";
const CLOSE_ACTION = "close_referral_play_bet_v4";
const UNBOUND_CLOSE_ACTION = "close_play_bet";
const CASHOUT_ACTION = "request_referral_play_cashout_v4";
const UNBOUND_CASHOUT_ACTION = "request_play_cashout";
const ABSENCE_SCAN_HALT = "V4 sponsor absence proof in progress";
const CLOSE_ABSENCE_SCAN_HALT = "V4 sponsor close absence proof in progress";
const CASHOUT_ABSENCE_SCAN_HALT = "V4 sponsor cashout absence proof in progress";
const RESTART_RECONCILIATION_HALT =
  "unfinalized placement, close, or cashout intent after restart; reconcile on chain";
const CLOSE_DISC = createHash("sha256").update(`global:${CLOSE_ACTION}`).digest().subarray(0, 8);
const UNBOUND_CLOSE_DISC = createHash("sha256").update(`global:${UNBOUND_CLOSE_ACTION}`).digest().subarray(0, 8);
const CASHOUT_DISC = createHash("sha256").update(`global:${CASHOUT_ACTION}`).digest().subarray(0, 8);
const UNBOUND_CASHOUT_DISC = createHash("sha256")
  .update(`global:${UNBOUND_CASHOUT_ACTION}`).digest().subarray(0, 8);
const statuses = new Set<V4SponsorIntentStatus>([
  "reserved_unsigned", "signed", "finalized_success", "finalized_failure", "rent_recovered",
  "proven_absent",
]);

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function requireAmount(value: bigint, label: string, positive = false): bigint {
  if (typeof value !== "bigint" || value < (positive ? 1n : 0n) || value > MAX_U64) {
    throw new Error(`invalid V4 sponsor ${label}`);
  }
  return value;
}

function requireJournalAmount(value: string, label: string): bigint {
  if (!/^(0|[1-9][0-9]*)$/.test(value)) {
    throw new Error(`invalid V4 sponsor ${label}`);
  }
  return requireAmount(BigInt(value), label);
}

function requireCount(value: number, label: string, maximum = Number.MAX_SAFE_INTEGER): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > maximum) {
    throw new Error(`invalid V4 sponsor ${label}`);
  }
  return value;
}

function nonempty(value: string, label: string): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 128 || !/^[A-Za-z0-9_-]+$/.test(value)) {
    throw new Error(`invalid V4 sponsor ${label}`);
  }
  return value;
}

function signatureHex(value: string): string {
  if (!/^[0-9a-f]{128}$/.test(value)) throw new Error("invalid V4 sponsor signature hex");
  return value;
}

function canonicalBlockhash(value: string): string {
  try {
    if (new PublicKey(value).toBase58() === value) return value;
  } catch { /* Invalid base58 or wrong key size. */ }
  throw new Error("invalid V4 sponsor finalized floor blockhash");
}

function verifyAllRequiredSignatures(transaction: VersionedTransaction): boolean {
  const required = transaction.message.header.numRequiredSignatures;
  if (required < 1 || transaction.signatures.length !== required ||
      transaction.message.staticAccountKeys.length < required) return false;
  const message = transaction.message.serialize();
  for (let index = 0; index < required; index++) {
    const signature = transaction.signatures[index];
    const signer = transaction.message.staticAccountKeys[index];
    if (!signature || signature.length !== 64 || signature.every((byte) => byte === 0) ||
        !signer) return false;
    const key = createPublicKey({
      key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), signer.toBuffer()]),
      format: "der", type: "spki",
    });
    if (!verify(null, message, key, signature)) return false;
  }
  return true;
}

function canonicalSettings(identity: V4SponsorLedgerIdentity, limits: V4SponsorLedgerLimits): string {
  const campaigns = Object.entries(limits.campaigns).sort(([a], [b]) => a.localeCompare(b));
  if (campaigns.length === 0) throw new Error("V4 sponsor campaign budgets are required");
  for (const [id, policy] of campaigns) {
    nonempty(id, "campaign");
    requireAmount(policy.permanentLamports, "campaign permanent cap", true);
  }
  for (const [label, value] of [
    ["rolling day permanent cap", limits.rollingDayPermanentLamports],
    ["outstanding PlayBet cap", limits.outstandingPlayBetRentLamports],
    ["minimum wallet reserve", limits.minimumWalletReserveLamports],
  ] as const) requireAmount(value, label, true);
  requireCount(limits.uniqueOwnersPerEpoch, "epoch owner cap", 1_024);
  requireCount(limits.uniqueOwnersPerReferrerEpoch, "referrer epoch owner cap", 1_024);
  requireCount(limits.ownerActionsPerWindow, "owner action cap");
  requireCount(limits.referrerActionsPerWindow, "referrer action cap");
  requireCount(limits.globalActionsPerWindow, "global action cap");
  requireCount(limits.actionWindowMs, "action window");
  if (limits.actionWindowMs > DAY_MS) throw new Error("invalid V4 sponsor action window");
  for (const [label, value] of Object.entries(identity)) nonempty(value, label);
  if (!/^[0-9a-f]{64}$/.test(identity.programDataSha256)) throw new Error("invalid ProgramData hash");
  return JSON.stringify({ identity, limits: {
    rollingDayPermanentLamports: limits.rollingDayPermanentLamports.toString(),
    outstandingPlayBetRentLamports: limits.outstandingPlayBetRentLamports.toString(),
    minimumWalletReserveLamports: limits.minimumWalletReserveLamports.toString(),
    uniqueOwnersPerEpoch: limits.uniqueOwnersPerEpoch,
    uniqueOwnersPerReferrerEpoch: limits.uniqueOwnersPerReferrerEpoch,
    ownerActionsPerWindow: limits.ownerActionsPerWindow,
    referrerActionsPerWindow: limits.referrerActionsPerWindow,
    globalActionsPerWindow: limits.globalActionsPerWindow,
    actionWindowMs: limits.actionWindowMs,
    campaigns: campaigns.map(([id, policy]) => [id, policy.permanentLamports.toString()]),
  } });
}

export function v4SponsorIntentKey(campaign: string, round: string, owner: string,
  routeKind: "referral" | "unbound" = "referral"): string {
  // JSON encoding is unambiguous even if the identifiers contain delimiters.
  return JSON.stringify([campaign, round, owner,
    routeKind === "unbound" ? UNBOUND_ACTION : ACTION]);
}

function checkedRow(row: IntentRow | undefined): IntentRow | null {
  if (!row) return null;
  if (!statuses.has(row.status) ||
      (row.route_kind !== "referral" && row.route_kind !== "unbound") ||
      row.intent_key !== v4SponsorIntentKey(row.campaign, row.round,
        row.owner, row.route_kind) ||
      !/^[0-9a-f]{64}$/.test(row.message_sha256) ||
      !Number.isSafeInteger(row.created_at) || row.created_at < 0 ||
      row.first_owner !== 0 && row.first_owner !== 1) {
    throw new Error("V4 sponsor journal row is corrupt");
  }
  if (row.route_kind === "unbound" &&
      (row.campaign !== V4_UNBOUND_CAMPAIGN ||
       row.referrer !== row.owner ||
       row.owner_volume_address !== row.play_bet_address ||
       row.epoch_index !== "0" || row.first_owner !== 0 ||
       row.owner_rent !== "0")) {
    throw new Error("V4 unbound journal row is corrupt");
  }
  if (row.route_kind === "referral" &&
      row.campaign === V4_UNBOUND_CAMPAIGN) {
    throw new Error("V4 referral journal row uses unbound budget");
  }
  for (const value of [row.owner_rent, row.bet_rent, row.max_fee,
    row.observed_balance, row.observed_slot, row.observed_block_height,
    row.last_valid_block_height, row.finalized_floor_slot,
    row.finalized_floor_block_height, row.absence_terminal_slot,
    row.absence_terminal_block_height,
    row.actual_owner_rent, row.actual_bet_rent, row.actual_fee, row.close_fee,
    row.close_finalized_slot]) {
    if (value !== null) requireJournalAmount(value, "journal amount");
  }
  const floor = [row.finalized_floor_slot, row.finalized_floor_block_height,
    row.finalized_floor_blockhash];
  if (floor.some((value) => value !== null)) {
    if (floor.some((value) => value === null) ||
        BigInt(row.finalized_floor_slot!) >= BigInt(row.observed_slot) ||
        BigInt(row.finalized_floor_block_height!) >= BigInt(row.observed_block_height)) {
      throw new Error("V4 sponsor finalized floor journal row is corrupt");
    }
    canonicalBlockhash(row.finalized_floor_blockhash!);
  }
  const absence = [row.absence_digest, row.absence_terminal_slot,
    row.absence_terminal_block_height];
  if (row.status === "proven_absent") {
    if (absence.some((value) => value === null) ||
        !/^[0-9a-f]{64}$/.test(row.absence_digest!) ||
        BigInt(row.absence_terminal_slot!) === 0n ||
        BigInt(row.absence_terminal_block_height!) <= BigInt(row.last_valid_block_height) ||
        row.finalized_slot !== null || row.close_signature_hex !== null ||
        row.close_finalized_slot !== null || row.close_fee !== null ||
        row.close_recorded_at !== null || row.actual_owner_rent !== "0" ||
        row.actual_bet_rent !== "0" || row.actual_fee !== "0") {
      throw new Error("V4 sponsor proven-absence journal row is corrupt");
    }
  } else if (absence.some((value) => value !== null)) {
    throw new Error("V4 sponsor non-absence journal row contains absence proof");
  }
  if (row.signed_transaction !== null &&
      (row.signed_sha256 === null || sha256(row.signed_transaction) !== row.signed_sha256 ||
       row.signature_hex === null)) {
    throw new Error("V4 sponsor signed transaction journal mismatch");
  }
  if (row.signed_transaction !== null) {
    let saved: VersionedTransaction;
    try { saved = VersionedTransaction.deserialize(row.signed_transaction); }
    catch { throw new Error("V4 sponsor saved transaction is malformed"); }
    if (!verifyAllRequiredSignatures(saved) || saved.signatures[0] === undefined ||
        Buffer.from(saved.signatures[0]).toString("hex") !== row.signature_hex ||
        sha256(saved.message.serialize()) !== row.message_sha256) {
      throw new Error("V4 sponsor saved signature or message does not match journal");
    }
  }
  if (row.status !== "reserved_unsigned" && row.status !== "proven_absent" &&
      row.signed_transaction === null) {
    throw new Error("V4 sponsor signed transaction is missing");
  }
  if (row.status === "reserved_unsigned" && row.signed_transaction !== null) {
    throw new Error("V4 sponsor unsigned reservation contains signed bytes");
  }
  if (row.signed_transaction === null &&
      (row.signed_sha256 !== null || row.signature_hex !== null)) {
    throw new Error("V4 sponsor unsigned reservation contains a signature record");
  }
  return row;
}

function checkedCloseRow(row: CloseRow | undefined): CloseRow | null {
  if (!row) return null;
  if (!Number.isSafeInteger(row.attempt) || row.attempt < 0 ||
      !Number.isSafeInteger(row.created_at) || row.created_at < 0 ||
      !["reserved_unsigned", "signed", "finalized_success", "finalized_failure",
        "proven_absent"].includes(row.status) ||
      !/^[0-9a-f]{64}$/.test(row.message_sha256) ||
      !/^[0-9a-f]{64}$/.test(row.play_bet_data_sha256)) {
    throw new Error("V4 sponsor close journal row is corrupt");
  }
  for (const value of [row.last_valid_block_height, row.observed_balance,
    row.observed_slot, row.observed_block_height, row.maximum_fee,
    row.retention_slot, row.finalized_floor_slot, row.finalized_floor_block_height,
    row.absence_terminal_slot, row.absence_terminal_block_height,
    row.actual_fee, row.finalized_slot, row.rent_returned]) {
    if (value !== null) requireAmount(BigInt(value), "close journal amount");
  }
  const floor = [row.finalized_floor_slot, row.finalized_floor_block_height,
    row.finalized_floor_blockhash];
  if (floor.some((value) => value !== null) &&
      (floor.some((value) => value === null) ||
       BigInt(row.finalized_floor_block_height!) >= BigInt(row.last_valid_block_height))) {
    throw new Error("V4 sponsor close floor journal row is corrupt");
  }
  if (row.finalized_floor_blockhash !== null) canonicalBlockhash(row.finalized_floor_blockhash);
  if (row.status === "reserved_unsigned" && row.signed_transaction !== null ||
      row.status !== "reserved_unsigned" && row.status !== "proven_absent" &&
        row.signed_transaction === null) {
    throw new Error("V4 sponsor close signed-byte state is corrupt");
  }
  if (row.signed_transaction === null
      ? row.signed_sha256 !== null || row.signature_hex !== null
      : row.signed_sha256 === null || row.signature_hex === null) {
    throw new Error("V4 sponsor close signature journal row is corrupt");
  }
  const finalized = row.status === "finalized_success" || row.status === "finalized_failure";
  const finalFields = [row.actual_fee, row.finalized_slot, row.rent_returned, row.recorded_at];
  const absent = row.status === "proven_absent";
  const absence = [row.absence_digest, row.absence_terminal_slot,
    row.absence_terminal_block_height];
  if ((finalized ? finalFields.some((value) => value === null) :
        absent ? row.actual_fee !== "0" || row.finalized_slot !== null ||
          row.rent_returned !== "0" || row.recorded_at === null :
          finalFields.some((value) => value !== null)) ||
      (absent ? absence.some((value) => value === null) ||
        !/^[0-9a-f]{64}$/.test(row.absence_digest ?? "") ||
        BigInt(row.absence_terminal_block_height ?? "0") <=
          BigInt(row.last_valid_block_height) || floor.some((value) => value === null)
        : absence.some((value) => value !== null)) ||
      row.recorded_at !== null && (!Number.isSafeInteger(row.recorded_at) ||
        row.recorded_at < row.created_at) ||
      row.status === "finalized_failure" && row.rent_returned !== "0" ||
      row.status === "finalized_success" && BigInt(row.rent_returned ?? "0") <= 0n) {
    throw new Error("V4 sponsor close finality journal row is corrupt");
  }
  if (row.signed_transaction !== null) {
    let transaction: Transaction;
    try { transaction = Transaction.from(Buffer.from(row.signed_transaction)); }
    catch { throw new Error("V4 sponsor saved close transaction is malformed"); }
    if (row.signed_sha256 !== sha256(row.signed_transaction) ||
        !transaction.verifySignatures() ||
        transaction.signatures[0]?.signature?.toString("hex") !== row.signature_hex ||
        sha256(transaction.serializeMessage()) !== row.message_sha256 ||
        !transaction.serialize({ requireAllSignatures: true }).equals(Buffer.from(row.signed_transaction))) {
      throw new Error("V4 sponsor saved close signature or message does not match journal");
    }
  }
  return row;
}

function checkedCashoutRow(row: CashoutRow | undefined,
  identity: V4SponsorLedgerIdentity): CashoutRow | null {
  if (!row) return null;
  if (!Number.isSafeInteger(row.attempt) || row.attempt < 0 ||
      !Number.isSafeInteger(row.created_at) || row.created_at < 0 ||
      !["reserved_unsigned", "signed", "finalized_success", "finalized_failure",
        "proven_absent"]
        .includes(row.status) ||
      !/^[0-9a-f]{64}$/.test(row.message_sha256) ||
      !/^[0-9a-f]{64}$/.test(row.delegate_signed_sha256) ||
      sha256(row.delegate_signed_transaction) !== row.delegate_signed_sha256) {
    throw new Error("V4 sponsor cashout journal row is corrupt");
  }
  for (const value of [row.last_valid_block_height, row.observed_balance,
    row.observed_slot, row.observed_block_height, row.maximum_fee,
    row.finalized_floor_slot, row.finalized_floor_block_height,
    row.actual_fee, row.finalized_slot, row.absence_terminal_slot,
    row.absence_terminal_block_height]) {
    if (value !== null) requireJournalAmount(value, "cashout journal amount");
  }
  if (BigInt(row.finalized_floor_slot) >= BigInt(row.observed_slot) ||
      BigInt(row.finalized_floor_block_height) >= BigInt(row.observed_block_height) ||
      BigInt(row.observed_block_height) >= BigInt(row.last_valid_block_height)) {
    throw new Error("V4 sponsor cashout floor or blockhash height is corrupt");
  }
  canonicalBlockhash(row.finalized_floor_blockhash);
  let delegate: Transaction;
  try { delegate = Transaction.from(Buffer.from(row.delegate_signed_transaction)); }
  catch { throw new Error("V4 sponsor saved delegate cashout is malformed"); }
  const game = delegate.instructions.at(-1);
  const sponsor = new PublicKey(identity.sponsor);
  const program = new PublicKey(identity.programId);
  if (!delegate.serialize({ requireAllSignatures: false, verifySignatures: false })
    .equals(Buffer.from(row.delegate_signed_transaction)) ||
      sha256(delegate.serializeMessage()) !== row.message_sha256 ||
      !delegate.feePayer?.equals(sponsor) ||
      delegate.instructions.length < 1 || delegate.instructions.length > 3 ||
      delegate.instructions.slice(0, -1).some((ix) =>
        !ix.programId.equals(ComputeBudgetProgram.programId) || ix.keys.length !== 0) ||
      !game?.programId.equals(program) ||
      !(game.data.equals(CASHOUT_DISC) ||
        game.data.equals(UNBOUND_CASHOUT_DISC)) ||
      row.cashout_key !== JSON.stringify([row.placement_key, row.attempt,
        game.data.equals(UNBOUND_CASHOUT_DISC)
          ? UNBOUND_CASHOUT_ACTION : CASHOUT_ACTION]) ||
      game.keys.length !== 5 ||
      !game.keys[3]?.isSigner || game.keys[3].isWritable ||
      !game.keys[4]?.pubkey.equals(sponsor) ||
      !game.keys[4].isSigner || !game.keys[4].isWritable ||
      delegate.signatures.length !== 2 ||
      !delegate.signatures[0]?.publicKey.equals(sponsor) ||
      delegate.signatures[0].signature !== null ||
      !delegate.signatures[1]?.publicKey.equals(game.keys[3].pubkey) ||
      !delegate.signatures[1].signature || !delegate.verifySignatures(false)) {
    throw new Error("V4 sponsor saved delegate cashout differs from policy");
  }
  const finalized = row.status === "finalized_success" || row.status === "finalized_failure";
  const absent = row.status === "proven_absent";
  if (finalized ? row.actual_fee === null || row.finalized_slot === null ||
      row.recorded_at === null || BigInt(row.actual_fee) > BigInt(row.maximum_fee)
    : absent ? row.actual_fee !== "0" || row.finalized_slot !== null ||
      row.recorded_at === null
    : row.actual_fee !== null || row.finalized_slot !== null || row.recorded_at !== null) {
    throw new Error("V4 sponsor cashout finality fields are corrupt");
  }
  const absence = [row.absence_digest, row.absence_terminal_slot,
    row.absence_terminal_block_height];
  if (absent ? absence.some((value) => value === null) ||
      !/^[0-9a-f]{64}$/.test(row.absence_digest ?? "") ||
      BigInt(row.absence_terminal_block_height ?? "0") <=
        BigInt(row.last_valid_block_height)
    : absence.some((value) => value !== null)) {
    throw new Error("V4 sponsor cashout absence fields are corrupt");
  }
  if (row.recorded_at !== null && (!Number.isSafeInteger(row.recorded_at) ||
      row.recorded_at < row.created_at) ||
      (row.status === "reserved_unsigned" && row.signed_transaction !== null) ||
      (row.status !== "reserved_unsigned" && !absent && row.signed_transaction === null) ||
      (row.signed_transaction === null
        ? row.signed_sha256 !== null || row.signature_hex !== null
        : row.signed_sha256 === null || row.signature_hex === null)) {
    throw new Error("V4 sponsor cashout signed-byte state is corrupt");
  }
  if (row.signed_transaction !== null) {
    let signed: Transaction;
    try { signed = Transaction.from(Buffer.from(row.signed_transaction)); }
    catch { throw new Error("V4 sponsor signed cashout is malformed"); }
    if (sha256(row.signed_transaction) !== row.signed_sha256 ||
        !signed.serialize().equals(Buffer.from(row.signed_transaction)) ||
        !signed.verifySignatures() || signed.signatures.length !== 2 ||
        signed.signatures[0]?.signature?.toString("hex") !== row.signature_hex ||
        !signed.signatures[1]?.signature?.equals(delegate.signatures[1]!.signature!) ||
        sha256(signed.serializeMessage()) !== row.message_sha256) {
      throw new Error("V4 sponsor signed cashout differs from delegate authorization");
    }
  }
  return row;
}

export class V4SponsorLedger {
  readonly journalPath: string | null;
  readonly db: DatabaseSync;
  readonly identity: V4SponsorLedgerIdentity;
  readonly limits: V4SponsorLedgerLimits;
  private readonly settings: string;
  private readonly activeReservations = new Set<string>();
  private readonly activeCloseReservations = new Set<string>();
  private readonly activeCashoutReservations = new Set<string>();
  private closed = false;

  constructor(path: string, identity: V4SponsorLedgerIdentity,
    limits: V4SponsorLedgerLimits) {
    this.identity = Object.freeze({ ...identity });
    this.limits = Object.freeze({ ...limits,
      campaigns: Object.freeze(Object.fromEntries(Object.entries(limits.campaigns).map(
        ([id, policy]) => [id, Object.freeze({ ...policy })])),
      ),
    });
    this.settings = canonicalSettings(this.identity, this.limits);
    if (path !== ":memory:") {
      const directory = dirname(path);
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      const parent = lstatSync(directory);
      if (!parent.isDirectory() || parent.isSymbolicLink() ||
          (parent.mode & 0o077) !== 0) {
        throw new Error("V4 sponsor journal directory must be owner-only");
      }
      let file: ReturnType<typeof lstatSync> | null = null;
      try { file = lstatSync(path); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      if (file) {
        if (!file.isFile() || file.isSymbolicLink() || file.nlink !== 1 ||
            (file.mode & 0o077) !== 0) {
          throw new Error("V4 sponsor journal must be an owner-only regular file");
        }
      }
    }
    this.db = new DatabaseSync(path, { timeout: 5000 });
    if (path !== ":memory:") chmodSync(path, 0o600);
    this.journalPath = path === ":memory:" ? null : realpathSync(path);
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON;");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS v4_sponsor_meta (
        id INTEGER PRIMARY KEY CHECK(id = 1), settings TEXT NOT NULL,
        last_clock_ms INTEGER NOT NULL DEFAULT 0, halt_reason TEXT
      );
      CREATE TABLE IF NOT EXISTS v4_sponsor_intents (
        intent_key TEXT PRIMARY KEY,
        route_kind TEXT NOT NULL DEFAULT 'referral',
        campaign TEXT NOT NULL, round TEXT NOT NULL,
        owner TEXT NOT NULL, referrer TEXT NOT NULL, epoch_index TEXT NOT NULL,
        play_bet_address TEXT NOT NULL, owner_volume_address TEXT NOT NULL,
        message_sha256 TEXT NOT NULL UNIQUE, last_valid_block_height TEXT NOT NULL,
        observed_balance TEXT NOT NULL, observed_slot TEXT NOT NULL,
        observed_block_height TEXT NOT NULL,
        finalized_floor_slot TEXT, finalized_floor_block_height TEXT,
        finalized_floor_blockhash TEXT,
        status TEXT NOT NULL, first_owner INTEGER NOT NULL,
        owner_rent TEXT NOT NULL, bet_rent TEXT NOT NULL, max_fee TEXT NOT NULL,
        actual_owner_rent TEXT, actual_bet_rent TEXT, actual_fee TEXT,
        signed_transaction BLOB, signed_sha256 TEXT, signature_hex TEXT UNIQUE,
        created_at INTEGER NOT NULL, finalized_slot TEXT,
        close_signature_hex TEXT UNIQUE, close_finalized_slot TEXT,
        close_fee TEXT, close_recorded_at INTEGER,
        absence_digest TEXT, absence_terminal_slot TEXT,
        absence_terminal_block_height TEXT,
        UNIQUE(campaign, round, owner)
      );
      CREATE INDEX IF NOT EXISTS v4_sponsor_by_time ON v4_sponsor_intents(created_at);
      CREATE INDEX IF NOT EXISTS v4_sponsor_by_campaign ON v4_sponsor_intents(campaign);
      CREATE INDEX IF NOT EXISTS v4_sponsor_by_owner_epoch ON v4_sponsor_intents(campaign, epoch_index, owner);
      CREATE TABLE IF NOT EXISTS v4_sponsor_close_intents (
        close_key TEXT PRIMARY KEY, placement_key TEXT NOT NULL,
        attempt INTEGER NOT NULL, message_sha256 TEXT NOT NULL UNIQUE,
        last_valid_block_height TEXT NOT NULL, observed_balance TEXT NOT NULL,
        observed_slot TEXT NOT NULL, observed_block_height TEXT NOT NULL,
        maximum_fee TEXT NOT NULL, retention_slot TEXT NOT NULL,
        play_bet_data_sha256 TEXT NOT NULL,
        status TEXT NOT NULL, signed_transaction BLOB, signed_sha256 TEXT,
        signature_hex TEXT UNIQUE, created_at INTEGER NOT NULL,
        actual_fee TEXT, finalized_slot TEXT, rent_returned TEXT,
        recorded_at INTEGER, finalized_floor_slot TEXT,
        finalized_floor_block_height TEXT, finalized_floor_blockhash TEXT,
        absence_digest TEXT, absence_terminal_slot TEXT,
        absence_terminal_block_height TEXT,
        UNIQUE(placement_key, attempt),
        FOREIGN KEY(placement_key) REFERENCES v4_sponsor_intents(intent_key)
      );
      CREATE INDEX IF NOT EXISTS v4_sponsor_close_by_placement
        ON v4_sponsor_close_intents(placement_key);
      CREATE TABLE IF NOT EXISTS v4_sponsor_cashout_intents (
        cashout_key TEXT PRIMARY KEY, placement_key TEXT NOT NULL,
        attempt INTEGER NOT NULL, message_sha256 TEXT NOT NULL UNIQUE,
        delegate_signed_transaction BLOB NOT NULL,
        delegate_signed_sha256 TEXT NOT NULL,
        last_valid_block_height TEXT NOT NULL, observed_balance TEXT NOT NULL,
        observed_slot TEXT NOT NULL, observed_block_height TEXT NOT NULL,
        maximum_fee TEXT NOT NULL, finalized_floor_slot TEXT NOT NULL,
        finalized_floor_block_height TEXT NOT NULL,
        finalized_floor_blockhash TEXT NOT NULL,
        status TEXT NOT NULL, signed_transaction BLOB, signed_sha256 TEXT,
        signature_hex TEXT UNIQUE, created_at INTEGER NOT NULL,
        actual_fee TEXT, finalized_slot TEXT, recorded_at INTEGER,
        absence_digest TEXT, absence_terminal_slot TEXT,
        absence_terminal_block_height TEXT,
        UNIQUE(placement_key, attempt),
        FOREIGN KEY(placement_key) REFERENCES v4_sponsor_intents(intent_key)
      );
      CREATE INDEX IF NOT EXISTS v4_sponsor_cashout_by_placement
        ON v4_sponsor_cashout_intents(placement_key);
    `);
    // Additive migration only: old reservations retain NULL floor columns.
    // Assigning a current checkpoint to a legacy row would make a historical
    // absence scan appear complete when it was not.
    const intentColumns = new Set((this.db.prepare("PRAGMA table_info(v4_sponsor_intents)")
      .all() as { name: string }[]).map((column) => column.name));
    const additions = ["finalized_floor_slot", "finalized_floor_block_height",
      "finalized_floor_blockhash", "absence_digest", "absence_terminal_slot",
      "absence_terminal_block_height"];
    const closeColumns = new Set((this.db.prepare("PRAGMA table_info(v4_sponsor_close_intents)")
      .all() as { name: string }[]).map((column) => column.name));
    const cashoutColumns = new Set((this.db.prepare("PRAGMA table_info(v4_sponsor_cashout_intents)")
      .all() as { name: string }[]).map((column) => column.name));
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (!intentColumns.has("route_kind")) {
        this.db.exec(`ALTER TABLE v4_sponsor_intents
          ADD COLUMN route_kind TEXT NOT NULL DEFAULT 'referral'`);
      }
      for (const column of additions) {
        if (!intentColumns.has(column)) {
          this.db.exec(`ALTER TABLE v4_sponsor_intents ADD COLUMN ${column} TEXT`);
        }
      }
      for (const column of additions) {
        if (!closeColumns.has(column)) {
          this.db.exec(`ALTER TABLE v4_sponsor_close_intents ADD COLUMN ${column} TEXT`);
        }
      }
      for (const column of ["absence_digest", "absence_terminal_slot",
        "absence_terminal_block_height"]) {
        if (!cashoutColumns.has(column)) {
          this.db.exec(`ALTER TABLE v4_sponsor_cashout_intents ADD COLUMN ${column} TEXT`);
        }
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      this.db.close();
      throw error;
    }
    const meta = this.db.prepare("SELECT settings, halt_reason FROM v4_sponsor_meta WHERE id = 1")
      .get() as { settings: string; halt_reason: string | null } | undefined;
    if (meta && meta.settings !== this.settings) {
      this.db.close();
      throw new Error("V4 sponsor journal identity or hard limits changed");
    }
    if (!meta) {
      const orphaned = this.db.prepare("SELECT COUNT(*) AS count FROM v4_sponsor_intents")
        .get() as { count: number };
      if (orphaned.count !== 0) {
        this.db.close();
        throw new Error("V4 sponsor journal binding is missing while intents exist");
      }
      const orphanedCloses = this.db.prepare("SELECT COUNT(*) AS count FROM v4_sponsor_close_intents")
        .get() as { count: number };
      if (orphanedCloses.count !== 0) {
        this.db.close();
        throw new Error("V4 sponsor journal binding is missing while close attempts exist");
      }
      const orphanedCashouts = this.db.prepare("SELECT COUNT(*) AS count FROM v4_sponsor_cashout_intents")
        .get() as { count: number };
      if (orphanedCashouts.count !== 0) {
        this.db.close();
        throw new Error("V4 sponsor journal binding is missing while cashout attempts exist");
      }
      this.db.prepare("INSERT INTO v4_sponsor_meta(id, settings) VALUES (1, ?)").run(this.settings);
    }
    // Replay every durable absence release before the journal can admit a
    // new action. A valid-looking proven_absent row without its transcript
    // must never reduce commitments after restart.
    try {
      this.allRows(); this.allCloseRows(); this.allCashoutRows();
      const transcriptFamilies = [
        ["v4_sponsor_intents", "v4_sponsor_absence_transcripts",
          "v4_sponsor_absence_transcript_blocks"],
        ["v4_sponsor_close_intents", "v4_sponsor_close_absence_transcripts",
          "v4_sponsor_close_absence_blocks"],
        ["v4_sponsor_cashout_intents", "v4_sponsor_cashout_absence_transcripts",
          "v4_sponsor_cashout_absence_blocks"],
      ] as const;
      for (const [intents, transcripts, blocks] of transcriptFamilies) {
        const present = this.db.prepare(`SELECT COUNT(*) AS count FROM sqlite_master
          WHERE type='table' AND name IN (?, ?)`).get(transcripts, blocks) as
            { count: number };
        if (present.count !== 0 && present.count !== 2) {
          throw new Error("V4 sponsor absence transcript schema is incomplete");
        }
        const absent = this.db.prepare(`SELECT COUNT(*) AS count FROM ${intents}
          WHERE status='proven_absent'`).get() as { count: number };
        const saved = present.count === 2
          ? this.db.prepare(`SELECT COUNT(*) AS count FROM ${transcripts}`)
            .get() as { count: number } : { count: 0 };
        if (saved.count !== absent.count) {
          throw new Error("V4 sponsor absence transcript cardinality differs");
        }
      }
      const placementAbsences = this.db.prepare(`SELECT intent_key FROM v4_sponsor_intents
        WHERE status='proven_absent' ORDER BY intent_key`).all() as
          Array<{ intent_key: string }>;
      for (const row of placementAbsences) {
        auditDurableV4SponsorAbsenceTranscript(this, row.intent_key);
      }
      const closeAbsences = this.db.prepare(`SELECT close_key FROM v4_sponsor_close_intents
        WHERE status='proven_absent' ORDER BY close_key`).all() as
          Array<{ close_key: string }>;
      for (const row of closeAbsences) {
        auditDurableV4SponsorCloseAbsenceTranscript(this, row.close_key);
      }
      const cashoutAbsences = this.db.prepare(`SELECT cashout_key
        FROM v4_sponsor_cashout_intents WHERE status='proven_absent'
        ORDER BY cashout_key`).all() as Array<{ cashout_key: string }>;
      for (const row of cashoutAbsences) {
        auditDurableV4SponsorCashoutAbsenceTranscript(this, row.cashout_key);
      }
    }
    catch (error) { this.db.close(); throw error; }
    // A restart with any unfinalized intent requires canonical chain
    // reconciliation. Crucially, an unsigned reservation may have been signed
    // in memory before a crash; this process must never sign it anew.
    const pending = this.db.prepare(`SELECT COUNT(*) AS count FROM v4_sponsor_intents
      WHERE status IN ('reserved_unsigned', 'signed')`).get() as { count: number };
    const pendingClose = this.db.prepare(`SELECT COUNT(*) AS count FROM v4_sponsor_close_intents
      WHERE status IN ('reserved_unsigned', 'signed')`).get() as { count: number };
    const pendingCashout = this.db.prepare(`SELECT COUNT(*) AS count FROM v4_sponsor_cashout_intents
      WHERE status IN ('reserved_unsigned', 'signed')`).get() as { count: number };
    if ((pending.count > 0 || pendingClose.count > 0 || pendingCashout.count > 0) &&
        this.haltReason() === null) {
      this.halt(RESTART_RECONCILIATION_HALT);
    }
  }

  close(): void {
    if (!this.closed) { this.db.close(); this.closed = true; }
  }

  halt(reason: string): void {
    if (!reason.trim()) throw new Error("V4 sponsor halt reason is required");
    this.db.prepare("UPDATE v4_sponsor_meta SET halt_reason = ? WHERE id = 1").run(reason.slice(0, 256));
  }

  haltReason(): string | null {
    return (this.db.prepare("SELECT halt_reason FROM v4_sponsor_meta WHERE id = 1")
      .get() as { halt_reason: string | null }).halt_reason;
  }

  /** Only a separately audited chain reconciliation worker may clear a halt.
   * Replay every absence release under the same writer lock so no caller can
   * bypass the durable transcript check through this method. */
  clearHaltAfterReconciliation(): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const pending = this.db.prepare(`SELECT COUNT(*) AS count FROM v4_sponsor_intents
        WHERE status IN ('reserved_unsigned', 'signed')`).get() as { count: number };
      const pendingClose = this.db.prepare(`SELECT COUNT(*) AS count FROM v4_sponsor_close_intents
        WHERE status IN ('reserved_unsigned', 'signed')`).get() as { count: number };
      const pendingCashout = this.db.prepare(`SELECT COUNT(*) AS count FROM v4_sponsor_cashout_intents
        WHERE status IN ('reserved_unsigned', 'signed')`).get() as { count: number };
      if (pending.count !== 0 || pendingClose.count !== 0 || pendingCashout.count !== 0) {
        throw new Error("V4 sponsor unfinalized intents need reconciliation");
      }
      const absenceKeys = (this.db.prepare(`SELECT intent_key FROM v4_sponsor_intents
        WHERE status='proven_absent' ORDER BY intent_key`).all() as Array<{ intent_key: string }>)
        .map((row) => row.intent_key);
      for (const key of absenceKeys) auditDurableV4SponsorAbsenceTranscript(this, key);
      const closeAbsenceKeys = (this.db.prepare(`SELECT close_key FROM v4_sponsor_close_intents
        WHERE status='proven_absent' ORDER BY close_key`).all() as Array<{ close_key: string }>)
        .map((row) => row.close_key);
      for (const key of closeAbsenceKeys) auditDurableV4SponsorCloseAbsenceTranscript(this, key);
      const cashoutAbsenceKeys = (this.db.prepare(`SELECT cashout_key
        FROM v4_sponsor_cashout_intents WHERE status='proven_absent'
        ORDER BY cashout_key`).all() as Array<{ cashout_key: string }>)
        .map((row) => row.cashout_key);
      for (const key of cashoutAbsenceKeys) {
        auditDurableV4SponsorCashoutAbsenceTranscript(this, key);
      }
      this.db.prepare("UPDATE v4_sponsor_meta SET halt_reason = NULL WHERE id = 1").run();
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private getRow(key: string): IntentRow | null {
    return checkedRow(this.db.prepare("SELECT * FROM v4_sponsor_intents WHERE intent_key = ?")
      .get(key) as IntentRow | undefined);
  }

  private allRows(): IntentRow[] {
    return (this.db.prepare("SELECT * FROM v4_sponsor_intents").all() as IntentRow[])
      .map((row) => checkedRow(row)!);
  }

  private getCloseRow(key: string): CloseRow | null {
    return checkedCloseRow(this.db.prepare("SELECT * FROM v4_sponsor_close_intents WHERE close_key = ?")
      .get(key) as CloseRow | undefined);
  }

  private allCloseRows(): CloseRow[] {
    return (this.db.prepare("SELECT * FROM v4_sponsor_close_intents").all() as CloseRow[])
      .map((row) => checkedCloseRow(row)!);
  }

  private getCashoutRow(key: string): CashoutRow | null {
    const row = checkedCashoutRow(this.db.prepare("SELECT * FROM v4_sponsor_cashout_intents WHERE cashout_key = ?")
      .get(key) as CashoutRow | undefined, this.identity);
    if (row) this.assertCashoutPlacementLink(row);
    return row;
  }

  private assertCashoutPlacementLink(row: CashoutRow): void {
    const placed = this.getRow(row.placement_key);
    if (!placed || (placed.status !== "finalized_success" &&
        placed.status !== "rent_recovered")) {
      throw new Error("V4 sponsor cashout is not linked to a finalized placement");
    }
    const game = Transaction.from(Buffer.from(row.delegate_signed_transaction))
      .instructions.at(-1)!;
    if (!game.data.equals(placed.route_kind === "unbound"
      ? UNBOUND_CASHOUT_DISC : CASHOUT_DISC)) {
      throw new Error("V4 sponsor cashout route differs from placement");
    }
    const session = PublicKey.findProgramAddressSync([
      Buffer.from("play_session"), new PublicKey(placed.owner).toBuffer(),
    ], new PublicKey(this.identity.programId))[0];
    if (!game.keys[0]?.pubkey.equals(new PublicKey(placed.round)) ||
        game.keys[0].isWritable || game.keys[0].isSigner ||
        !game.keys[1]?.pubkey.equals(new PublicKey(placed.play_bet_address)) ||
        !game.keys[1].isWritable || game.keys[1].isSigner ||
        !game.keys[2]?.pubkey.equals(session) ||
        game.keys[2].isWritable || game.keys[2].isSigner) {
      throw new Error("V4 sponsor cashout journal placement link is corrupt");
    }
  }

  private allCashoutRows(): CashoutRow[] {
    return (this.db.prepare("SELECT * FROM v4_sponsor_cashout_intents").all() as CashoutRow[])
      .map((row) => {
        const checked = checkedCashoutRow(row, this.identity)!;
        this.assertCashoutPlacementLink(checked);
        return checked;
      });
  }

  private closeAdmission(row: CloseRow): V4SponsorCloseAdmission {
    return { key: row.close_key, placementKey: row.placement_key,
      attempt: row.attempt, messageSha256: row.message_sha256,
      status: row.status, signatureHex: row.signature_hex,
      signedTransaction: row.signed_transaction === null ? null : Buffer.from(row.signed_transaction) };
  }

  private cashoutAdmission(row: CashoutRow): V4SponsorCashoutAdmission {
    return { key: row.cashout_key, placementKey: row.placement_key,
      attempt: row.attempt, messageSha256: row.message_sha256,
      status: row.status, signatureHex: row.signature_hex,
      signedTransaction: row.signed_transaction === null ? null :
        Buffer.from(row.signed_transaction) };
  }

  /** The same sponsor wallet journal reserves cashout fees before signing.
   * A caller must additionally provide a certified two-RPC quote and a
   * freshly claimed click ticket; this method independently fixes the ABI,
   * placement link, wallet liability, and hard spend caps. */
  reserveCashoutFee(input: V4SponsorCashoutFeeIntent,
    nowMs = Date.now()): V4SponsorCashoutAdmission {
    if (!Buffer.isBuffer(input.delegateSignedTransaction) ||
        input.delegateSignedTransaction.length === 0 ||
        input.delegateSignedTransaction.length > 1_232 ||
        !Number.isSafeInteger(nowMs) || nowMs < 0) {
      throw new Error("invalid V4 sponsor cashout request");
    }
    const maximumFee = requireAmount(input.maximumFeeLamports, "cashout maximum fee", true);
    const balance = requireAmount(input.observedSponsorBalanceLamports, "cashout wallet balance");
    const observedSlot = requireAmount(input.observedSlot, "cashout observed slot", true);
    const observedHeight = requireAmount(input.observedBlockHeight, "cashout observed height", true);
    const lastHeight = requireAmount(input.lastValidBlockHeight, "cashout last valid height", true);
    const floorSlot = requireAmount(input.finalizedFloorSlot, "cashout floor slot", true);
    const floorHeight = requireAmount(input.finalizedFloorBlockHeight,
      "cashout floor height", true);
    const floorHash = canonicalBlockhash(input.finalizedFloorBlockhash);
    if (maximumFee > 20_000n || floorSlot >= observedSlot ||
        floorHeight >= observedHeight || observedHeight + 20n >= lastHeight) {
      throw new Error("V4 sponsor cashout fee or finalized floor is unsafe");
    }
    let transaction: Transaction;
    try { transaction = Transaction.from(input.delegateSignedTransaction); }
    catch { throw new Error("V4 sponsor delegate cashout is malformed"); }
    const game = transaction.instructions.at(-1);
    if (!transaction.serialize({ requireAllSignatures: false, verifySignatures: false })
      .equals(input.delegateSignedTransaction) ||
        !transaction.feePayer?.equals(new PublicKey(this.identity.sponsor)) ||
        transaction.signatures.length !== 2 ||
        !transaction.signatures[0]?.publicKey.equals(new PublicKey(this.identity.sponsor)) ||
        transaction.signatures[0].signature !== null ||
        !transaction.signatures[1]?.signature || !transaction.verifySignatures(false) ||
        transaction.instructions.length < 1 || transaction.instructions.length > 3 ||
        transaction.instructions.slice(0, -1).some((ix) =>
          !ix.programId.equals(ComputeBudgetProgram.programId) || ix.keys.length !== 0) ||
        !game?.programId.equals(new PublicKey(this.identity.programId)) ||
        !(game.data.equals(CASHOUT_DISC) ||
          game.data.equals(UNBOUND_CASHOUT_DISC)) ||
        game.keys.length !== 5 ||
        !game.keys[3]?.pubkey.equals(transaction.signatures[1].publicKey) ||
        !game.keys[3].isSigner || game.keys[3].isWritable ||
        !game.keys[4]?.pubkey.equals(new PublicKey(this.identity.sponsor)) ||
        !game.keys[4].isSigner || !game.keys[4].isWritable) {
      throw new Error("V4 sponsor cashout differs from exact delegate authority or ABI");
    }
    const digest = sha256(transaction.serializeMessage());
    const delegateBytes = Buffer.from(input.delegateSignedTransaction);
    this.db.exec("BEGIN IMMEDIATE");
    let committed = false;
    try {
      const meta = this.db.prepare("SELECT last_clock_ms,halt_reason FROM v4_sponsor_meta WHERE id=1")
        .get() as { last_clock_ms: number; halt_reason: string | null };
      if (meta.halt_reason !== null) throw new Error(`V4 sponsor unavailable: ${meta.halt_reason}`);
      if (nowMs < meta.last_clock_ms) throw new Error("V4 sponsor cashout clock moved backwards");
      const placed = this.getRow(input.placementKey);
      if (!placed ||
          !game.data.equals(placed.route_kind === "unbound"
            ? UNBOUND_CASHOUT_DISC : CASHOUT_DISC) ||
          placed.status !== "finalized_success" ||
          !game.keys[0]?.pubkey.equals(new PublicKey(placed.round)) ||
          game.keys[0].isWritable || game.keys[0].isSigner ||
          !game.keys[1]?.pubkey.equals(new PublicKey(placed.play_bet_address)) ||
          !game.keys[1].isWritable || game.keys[1].isSigner ||
          !game.keys[2]?.pubkey.equals(PublicKey.findProgramAddressSync([
            Buffer.from("play_session"), new PublicKey(placed.owner).toBuffer(),
          ], new PublicKey(this.identity.programId))[0]) ||
          game.keys[2].isWritable || game.keys[2].isSigner) {
        throw new Error("V4 sponsor cashout does not match a finalized sponsored PlayBet");
      }
      const attempts = this.allCashoutRows().filter((row) =>
        row.placement_key === input.placementKey);
      const pending = attempts.find((row) => row.status === "reserved_unsigned" ||
        row.status === "signed");
      if (pending) {
        if (pending.message_sha256 !== digest ||
            pending.delegate_signed_sha256 !== sha256(delegateBytes) ||
            pending.last_valid_block_height !== lastHeight.toString() ||
            pending.maximum_fee !== maximumFee.toString()) {
          throw new Error("V4 sponsor uncertain cashout cannot change its signed message");
        }
        if (pending.status === "signed") {
          throw new Error("V4 sponsor signed cashout requires exact retry");
        }
        this.db.exec("COMMIT"); committed = true;
        return this.cashoutAdmission(pending);
      }
      if (attempts.some((row) => row.status === "finalized_success") ||
          attempts.length >= 8) {
        throw new Error("V4 sponsor cashout was already confirmed or retry cap reached");
      }
      const snapshot = this.snapshot(nowMs);
      if (snapshot.dailyPermanentLamports + maximumFee > this.limits.rollingDayPermanentLamports ||
          (snapshot.campaignPermanentLamports[placed.campaign] ?? 0n) + maximumFee >
            this.limits.campaigns[placed.campaign]!.permanentLamports) {
        throw new Error("V4 sponsor cashout fee budget reached");
      }
      const recentPlacements = this.allRows().filter((row) =>
        row.created_at > nowMs - this.limits.actionWindowMs);
      const recentCashouts = this.allCashoutRows().filter((row) =>
        row.created_at > nowMs - this.limits.actionWindowMs);
      if (recentPlacements.length + recentCashouts.length + 1 >
            this.limits.globalActionsPerWindow ||
          recentPlacements.filter((row) => row.owner === placed.owner).length +
            recentCashouts.filter((row) => this.getRow(row.placement_key)?.owner === placed.owner)
              .length + 1 > this.limits.ownerActionsPerWindow) {
        throw new Error("V4 sponsor cashout action rate cap reached");
      }
      const pendingWallet = this.pendingWalletCommitmentLamports();
      if (balance < pendingWallet + maximumFee + this.limits.minimumWalletReserveLamports) {
        throw new Error("V4 sponsor cashout wallet reserve would be breached");
      }
      const attempt = attempts.length;
      const key = JSON.stringify([input.placementKey, attempt,
        placed.route_kind === "unbound" ? UNBOUND_CASHOUT_ACTION : CASHOUT_ACTION]);
      this.db.prepare(`INSERT INTO v4_sponsor_cashout_intents (
        cashout_key,placement_key,attempt,message_sha256,
        delegate_signed_transaction,delegate_signed_sha256,
        last_valid_block_height,observed_balance,observed_slot,
        observed_block_height,maximum_fee,finalized_floor_slot,
        finalized_floor_block_height,finalized_floor_blockhash,status,created_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,'reserved_unsigned',?)`).run(
        key, input.placementKey, attempt, digest, delegateBytes,
        sha256(delegateBytes), lastHeight.toString(), balance.toString(),
        observedSlot.toString(), observedHeight.toString(), maximumFee.toString(),
        floorSlot.toString(), floorHeight.toString(), floorHash, nowMs);
      this.db.prepare("UPDATE v4_sponsor_meta SET last_clock_ms=? WHERE id=1").run(nowMs);
      const admission = this.cashoutAdmission(this.getCashoutRow(key)!);
      this.db.exec("COMMIT"); committed = true;
      this.activeCashoutReservations.add(key);
      return admission;
    } catch (error) {
      if (!committed) this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /** Only the process that made a fresh reservation may retrieve the
   * delegate-signed bytes for local sponsor signing. */
  reservedCashoutDelegateTransaction(key: string): Buffer {
    if (!this.activeCashoutReservations.has(key) || this.haltReason() !== null) {
      throw new Error("V4 sponsor cashout reservation is not signable in this process");
    }
    const row = this.getCashoutRow(key);
    if (!row || row.status !== "reserved_unsigned") {
      throw new Error("V4 sponsor cashout is not unsigned");
    }
    return Buffer.from(row.delegate_signed_transaction);
  }

  /** Persist the exact two-signature bytes before any broadcast. */
  recordSignedCashout(key: string, signedTransaction: Buffer,
    context: V4SponsorSigningContext): V4SponsorCashoutAdmission {
    if (!this.activeCashoutReservations.has(key) || this.haltReason() !== null) {
      throw new Error("V4 sponsor cashout reservation is not signable in this process");
    }
    const row = this.getCashoutRow(key);
    if (!row || row.status !== "reserved_unsigned") {
      throw new Error("V4 sponsor cashout is not unsigned");
    }
    this.requireFreshPending({ created_at: row.created_at,
      last_valid_block_height: row.last_valid_block_height } as IntentRow, context);
    if (!Buffer.isBuffer(signedTransaction) || signedTransaction.length > 1_232) {
      throw new Error("V4 sponsor signed cashout bytes are invalid");
    }
    let transaction: Transaction;
    try { transaction = Transaction.from(signedTransaction); }
    catch { throw new Error("V4 sponsor signed cashout bytes are malformed"); }
    const delegate = Transaction.from(Buffer.from(row.delegate_signed_transaction));
    if (!transaction.serialize().equals(signedTransaction) ||
        !transaction.verifySignatures() || transaction.signatures.length !== 2 ||
        transaction.signatures[0]?.publicKey.toBase58() !== this.identity.sponsor ||
        !transaction.signatures[0]?.signature ||
        !transaction.signatures[1]?.signature?.equals(delegate.signatures[1]!.signature!) ||
        sha256(transaction.serializeMessage()) !== row.message_sha256) {
      throw new Error("V4 sponsor cashout signature differs from reserved delegate message");
    }
    const signature = transaction.signatures[0].signature.toString("hex");
    const changed = this.db.prepare(`UPDATE v4_sponsor_cashout_intents SET
      status='signed',signed_transaction=?,signed_sha256=?,signature_hex=?
      WHERE cashout_key=? AND status='reserved_unsigned'`).run(
        signedTransaction, sha256(signedTransaction), signature, key).changes;
    if (changed !== 1) {
      this.halt("cashout signed-byte persistence race; reconcile before broadcast");
      throw new Error("V4 sponsor cashout signed-byte persistence failed");
    }
    this.activeCashoutReservations.delete(key);
    return this.cashoutAdmission(this.getCashoutRow(key)!);
  }

  exactCashoutRetry(key: string, originalMessage: Buffer,
    context: V4SponsorSigningContext): V4SponsorCashoutAdmission {
    const halt = this.haltReason();
    if (halt?.startsWith(ABSENCE_SCAN_HALT) ||
        halt?.startsWith(CLOSE_ABSENCE_SCAN_HALT) ||
        halt?.startsWith(CASHOUT_ABSENCE_SCAN_HALT)) {
      throw new Error("V4 sponsor cashout retry is paused during absence proof");
    }
    if (halt !== null && halt !== RESTART_RECONCILIATION_HALT) {
      throw new Error("V4 sponsor cashout retry requires manual halt reconciliation");
    }
    const row = this.getCashoutRow(key);
    if (!row || row.status !== "signed" ||
        row.message_sha256 !== sha256(originalMessage)) {
      throw new Error("V4 sponsor cashout has no matching uncertain signed bytes");
    }
    this.requireFreshPending({ created_at: row.created_at,
      last_valid_block_height: row.last_valid_block_height } as IntentRow, context);
    return this.cashoutAdmission(row);
  }

  /** Internal finalized receipt sink. A separate two-provider checker must
   * verify the exact transaction and sponsor balances before calling it. */
  recordFinalizedCashout(key: string, proof: V4SponsorFinalizedCashout,
    nowMs = Date.now()): void {
    const row = this.getCashoutRow(key);
    if (!row || row.status !== "signed" ||
        signatureHex(proof.signatureHex) !== row.signature_hex ||
        !Number.isSafeInteger(nowMs) || nowMs < row.created_at) {
      throw new Error("V4 sponsor finalized cashout differs from signed attempt");
    }
    requireAmount(proof.finalizedSlot, "cashout finalized slot", true);
    requireAmount(proof.sponsorPreLamports, "cashout pre balance");
    requireAmount(proof.sponsorPostLamports, "cashout post balance");
    requireAmount(proof.feeLamports, "cashout fee", true);
    if (typeof proof.success !== "boolean" ||
        proof.finalizedSlot < BigInt(row.observed_slot) ||
        proof.feeLamports > BigInt(row.maximum_fee) ||
        proof.sponsorPreLamports - proof.sponsorPostLamports !== proof.feeLamports) {
      this.halt("finalized cashout fee or outcome disagrees with reserved attempt");
      throw new Error("V4 sponsor finalized cashout proof is inconsistent");
    }
    const status = proof.success ? "finalized_success" : "finalized_failure";
    const changed = this.db.prepare(`UPDATE v4_sponsor_cashout_intents SET
      status=?,actual_fee=?,finalized_slot=?,recorded_at=?
      WHERE cashout_key=? AND status='signed'`).run(
        status, proof.feeLamports.toString(), proof.finalizedSlot.toString(),
        nowMs, key).changes;
    if (changed !== 1) throw new Error("V4 sponsor finalized cashout state changed concurrently");
  }

  /** Authoritative wallet liability still held by uncertain signatures. Use
   * this with a fresh independently checked wallet balance before signing. */
  pendingWalletCommitmentLamports(): bigint {
    let total = 0n;
    for (const row of this.allRows()) {
      if (row.status === "reserved_unsigned" || row.status === "signed") {
        total += BigInt(row.owner_rent) + BigInt(row.bet_rent) + BigInt(row.max_fee);
      }
    }
    for (const row of this.allCloseRows()) {
      if (row.status === "reserved_unsigned" || row.status === "signed") {
        total += BigInt(row.maximum_fee);
      }
    }
    for (const row of this.allCashoutRows()) {
      if (row.status === "reserved_unsigned" || row.status === "signed") {
        total += BigInt(row.maximum_fee);
      }
    }
    return total;
  }

  private admission(row: IntentRow): V4SponsorAdmission {
    return { key: row.intent_key, messageSha256: row.message_sha256,
      status: row.status, signatureHex: row.signature_hex,
      signedTransaction: row.signed_transaction === null ? null : Buffer.from(row.signed_transaction) };
  }

  private requireFreshPending(row: IntentRow, context: V4SponsorSigningContext): void {
    if (!Number.isSafeInteger(context.nowMs) || context.nowMs < row.created_at ||
        typeof context.observedBlockHeight !== "bigint" ||
        context.observedBlockHeight < 0n) {
      throw new Error("invalid V4 sponsor signing context");
    }
    if (context.nowMs - row.created_at >= MAX_PENDING_MS ||
        context.observedBlockHeight > BigInt(row.last_valid_block_height)) {
      this.halt("stale unresolved intent; reconcile finalized chain status before signing");
      throw new Error("V4 sponsor intent expired before signing or exact retry");
    }
  }

  /** Atomic admission happens before signing. An existing intent is returned
   * only for identical message bytes, and is never re-reserved. */
  reserve(input: V4SponsorIntent, nowMs = Date.now()): V4SponsorAdmission {
    if (!Number.isSafeInteger(nowMs) || nowMs < 0) throw new Error("invalid V4 sponsor clock");
    const routeKind = input.routeKind ?? "referral";
    if (routeKind !== "referral" && routeKind !== "unbound") {
      throw new Error("V4 sponsor route kind is invalid");
    }
    const key = v4SponsorIntentKey(input.campaign, input.round,
      input.owner, routeKind);
    if (!Object.hasOwn(this.limits.campaigns, input.campaign)) {
      throw new Error("V4 sponsor campaign has no budget");
    }
    for (const [label, value] of [["round", input.round], ["owner", input.owner],
      ["referrer", input.referrer], ["PlayBet address", input.playBetAddress],
      ["owner volume address", input.ownerVolumeAddress]] as const) nonempty(value, label);
    if (!Buffer.isBuffer(input.message) || input.message.length === 0 || input.message.length > 1232) {
      throw new Error("invalid V4 sponsor exact message");
    }
    const digest = sha256(input.message);
    requireAmount(input.epochIndex, "epoch index");
    requireAmount(input.lastValidBlockHeight, "last valid block height", true);
    const ownerRent = requireAmount(input.ownerRentLamports, "owner rent");
    const betRent = requireAmount(input.playBetRentLamports, "PlayBet rent", true);
    const fee = requireAmount(input.maximumFeeLamports, "maximum fee", true);
    const balance = requireAmount(input.observedSponsorBalanceLamports, "wallet balance");
    requireAmount(input.observedSlot, "observed slot", true);
    requireAmount(input.observedBlockHeight, "observed block height", true);
    const floorFields = [input.finalizedFloorSlot, input.finalizedFloorBlockHeight,
      input.finalizedFloorBlockhash];
    if (floorFields.some((value) => value !== undefined)) {
      if (floorFields.some((value) => value === undefined)) {
        throw new Error("V4 sponsor finalized floor must have slot, height, and blockhash");
      }
      requireAmount(input.finalizedFloorSlot!, "finalized floor slot", true);
      requireAmount(input.finalizedFloorBlockHeight!, "finalized floor height", true);
      canonicalBlockhash(input.finalizedFloorBlockhash!);
      if (input.finalizedFloorSlot! >= input.observedSlot ||
          input.finalizedFloorBlockHeight! >= input.observedBlockHeight) {
        throw new Error("V4 sponsor finalized floor must precede observed placement context");
      }
    }
    if (input.observedBlockHeight > input.lastValidBlockHeight) {
      throw new Error("V4 sponsor proposed transaction blockhash has expired");
    }
    if (typeof input.firstOwnerInEpoch !== "boolean" ||
        input.firstOwnerInEpoch !== (ownerRent > 0n)) {
      throw new Error("V4 sponsor first-owner quote is inconsistent");
    }
    if (routeKind === "unbound" &&
        (input.campaign !== V4_UNBOUND_CAMPAIGN ||
         input.referrer !== input.owner ||
         input.ownerVolumeAddress !== input.playBetAddress ||
         input.epochIndex !== 0n || input.firstOwnerInEpoch ||
         ownerRent !== 0n)) {
      throw new Error("V4 unbound reservation identity or rent is invalid");
    }
    if (routeKind === "referral" &&
        input.campaign === V4_UNBOUND_CAMPAIGN) {
      throw new Error("V4 referral placement cannot use unbound budget");
    }
    this.db.exec("BEGIN IMMEDIATE");
    let committed = false;
    try {
      const meta = this.db.prepare("SELECT last_clock_ms, halt_reason FROM v4_sponsor_meta WHERE id = 1")
        .get() as { last_clock_ms: number; halt_reason: string | null };
      const existing = this.getRow(key);
      if (existing) {
        if (existing.message_sha256 !== digest) throw new Error("V4 sponsor intent bytes changed; new blockhash denied");
        if (existing.route_kind !== routeKind ||
            existing.referrer !== input.referrer ||
            existing.epoch_index !== input.epochIndex.toString() ||
            existing.play_bet_address !== input.playBetAddress ||
            existing.owner_volume_address !== input.ownerVolumeAddress ||
            existing.last_valid_block_height !== input.lastValidBlockHeight.toString() ||
            existing.first_owner !== Number(input.firstOwnerInEpoch) ||
            existing.owner_rent !== ownerRent.toString() ||
            existing.bet_rent !== betRent.toString() ||
            existing.max_fee !== fee.toString() ||
            existing.observed_balance !== balance.toString() ||
            existing.observed_slot !== input.observedSlot.toString() ||
            existing.observed_block_height !== input.observedBlockHeight.toString() ||
            existing.finalized_floor_slot !== (input.finalizedFloorSlot?.toString() ?? null) ||
            existing.finalized_floor_block_height !==
              (input.finalizedFloorBlockHeight?.toString() ?? null) ||
            existing.finalized_floor_blockhash !== (input.finalizedFloorBlockhash ?? null)) {
          throw new Error("V4 sponsor duplicate intent quote or account binding changed");
        }
        if (meta.halt_reason !== null) throw new Error(`V4 sponsor unavailable: ${meta.halt_reason}`);
        if (nowMs < meta.last_clock_ms || nowMs < existing.created_at) {
          throw new Error("V4 sponsor clock moved backwards");
        }
        if (existing.status !== "reserved_unsigned") {
          throw new Error(existing.status === "signed"
            ? "V4 sponsor signed intent requires exactRetry with fresh chain height"
            : "V4 sponsor intent is already finalized");
        }
        if (nowMs - existing.created_at >= MAX_PENDING_MS) {
          this.db.prepare("UPDATE v4_sponsor_meta SET halt_reason = ? WHERE id = 1")
            .run("stale unresolved intent; reconcile finalized chain status before signing");
          this.db.exec("COMMIT");
          committed = true;
          throw new Error("V4 sponsor unavailable: stale unresolved intent");
        }
        this.db.exec("COMMIT");
        committed = true;
        return this.admission(existing);
      }
      if (meta.halt_reason !== null) throw new Error(`V4 sponsor unavailable: ${meta.halt_reason}`);
      if (nowMs < meta.last_clock_ms) throw new Error("V4 sponsor clock moved backwards");
      const rows = this.allRows();
      let campaignPermanent = 0n;
      let dailyPermanent = 0n;
      let outstandingBet = 0n;
      let pendingWalletCommitment = 0n;
      let epochOwners = new Set<string>();
      let referrerEpochOwners = new Set<string>();
      let ownerActions = 0, referrerActions = 0, globalActions = 0;
      for (const row of rows) {
        const pending = row.status === "reserved_unsigned" || row.status === "signed";
        if (pending && (nowMs - row.created_at >= MAX_PENDING_MS ||
            input.observedBlockHeight > BigInt(row.last_valid_block_height))) {
          this.db.prepare("UPDATE v4_sponsor_meta SET halt_reason = ? WHERE id = 1")
            .run("stale unresolved intent; reconcile finalized chain status before signing");
          this.db.exec("COMMIT");
          committed = true;
          throw new Error("V4 sponsor unavailable: stale unresolved intent");
        }
        const failed = row.status === "finalized_failure" || row.status === "proven_absent";
        const placementPermanent = pending
          ? BigInt(row.owner_rent) + BigInt(row.max_fee)
          : BigInt(row.actual_owner_rent ?? "0") + BigInt(row.actual_fee ?? "0");
        if (row.campaign === input.campaign) campaignPermanent += placementPermanent;
        if (row.created_at > nowMs - DAY_MS) dailyPermanent += placementPermanent;
        if (!failed && row.status !== "rent_recovered") {
          outstandingBet += pending ? BigInt(row.bet_rent) : BigInt(row.actual_bet_rent ?? "0");
        }
        if (pending) pendingWalletCommitment += BigInt(row.owner_rent) +
          BigInt(row.bet_rent) + BigInt(row.max_fee);
        if (row.status !== "finalized_failure" && row.first_owner === 1 &&
            row.campaign === input.campaign &&
            row.epoch_index === input.epochIndex.toString()) {
          epochOwners.add(row.owner);
          if (row.referrer === input.referrer) referrerEpochOwners.add(row.owner);
        }
        if (row.created_at > nowMs - this.limits.actionWindowMs) {
          globalActions++;
          if (row.owner === input.owner) ownerActions++;
          if (row.referrer === input.referrer) referrerActions++;
        }
      }
      for (const close of this.allCloseRows()) {
        const pending = close.status === "reserved_unsigned" || close.status === "signed";
        if (pending && (nowMs - close.created_at >= MAX_PENDING_MS ||
            input.observedBlockHeight > BigInt(close.last_valid_block_height))) {
          this.db.prepare("UPDATE v4_sponsor_meta SET halt_reason = ? WHERE id = 1")
            .run("stale unresolved close; reconcile finalized chain status before signing");
          this.db.exec("COMMIT"); committed = true;
          throw new Error("V4 sponsor unavailable: stale unresolved close");
        }
        const placement = rows.find((row) => row.intent_key === close.placement_key);
        if (!placement) throw new Error("V4 sponsor close placement is missing");
        const expense = pending ? BigInt(close.maximum_fee) : BigInt(close.actual_fee ?? "0");
        if (placement.campaign === input.campaign) campaignPermanent += expense;
        if ((pending ? close.created_at : close.recorded_at ?? close.created_at) > nowMs - DAY_MS) {
          dailyPermanent += expense;
        }
        if (pending) pendingWalletCommitment += BigInt(close.maximum_fee);
      }
      for (const cashout of this.allCashoutRows()) {
        const pending = cashout.status === "reserved_unsigned" || cashout.status === "signed";
        if (pending && (nowMs - cashout.created_at >= MAX_PENDING_MS ||
            input.observedBlockHeight > BigInt(cashout.last_valid_block_height))) {
          this.db.prepare("UPDATE v4_sponsor_meta SET halt_reason = ? WHERE id = 1")
            .run("stale unresolved cashout; reconcile finalized chain status before signing");
          this.db.exec("COMMIT"); committed = true;
          throw new Error("V4 sponsor unavailable: stale unresolved cashout");
        }
        const placed = rows.find((row) => row.intent_key === cashout.placement_key);
        if (!placed) throw new Error("V4 sponsor cashout placement is missing");
        const expense = pending ? BigInt(cashout.maximum_fee) :
          BigInt(cashout.actual_fee ?? "0");
        if (placed.campaign === input.campaign) campaignPermanent += expense;
        if ((pending ? cashout.created_at : cashout.recorded_at ?? cashout.created_at) >
            nowMs - DAY_MS) dailyPermanent += expense;
        if (pending) pendingWalletCommitment += BigInt(cashout.maximum_fee);
        if (cashout.created_at > nowMs - this.limits.actionWindowMs) {
          globalActions++;
        }
      }
      const nextPermanent = ownerRent + fee;
      if (campaignPermanent + nextPermanent > this.limits.campaigns[input.campaign]!.permanentLamports ||
          dailyPermanent + nextPermanent > this.limits.rollingDayPermanentLamports ||
          outstandingBet + betRent > this.limits.outstandingPlayBetRentLamports) {
        throw new Error("V4 sponsor permanent spend or outstanding rent cap reached");
      }
      if (input.firstOwnerInEpoch) {
        epochOwners.add(input.owner);
        referrerEpochOwners.add(input.owner);
      }
      if (epochOwners.size > this.limits.uniqueOwnersPerEpoch ||
          referrerEpochOwners.size > this.limits.uniqueOwnersPerReferrerEpoch) {
        throw new Error("V4 sponsor unique-owner cap reached");
      }
      if (ownerActions + 1 > this.limits.ownerActionsPerWindow ||
          referrerActions + 1 > this.limits.referrerActionsPerWindow ||
          globalActions + 1 > this.limits.globalActionsPerWindow) {
        throw new Error("V4 sponsor action rate cap reached");
      }
      if (balance < pendingWalletCommitment + ownerRent + betRent + fee +
          this.limits.minimumWalletReserveLamports) {
        throw new Error("V4 sponsor wallet reserve would be breached");
      }
      this.db.prepare(`INSERT INTO v4_sponsor_intents (
        intent_key,route_kind,campaign,round,owner,referrer,epoch_index,play_bet_address,
        owner_volume_address,message_sha256,last_valid_block_height,
        observed_balance,observed_slot,observed_block_height,
        finalized_floor_slot,finalized_floor_block_height,finalized_floor_blockhash,status,
        first_owner,owner_rent,bet_rent,max_fee,created_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'reserved_unsigned',?,?,?,?,?)`).run(
        key, routeKind, input.campaign, input.round, input.owner, input.referrer,
        input.epochIndex.toString(), input.playBetAddress, input.ownerVolumeAddress,
        digest, input.lastValidBlockHeight.toString(), balance.toString(),
        input.observedSlot.toString(), input.observedBlockHeight.toString(),
        input.finalizedFloorSlot?.toString() ?? null,
        input.finalizedFloorBlockHeight?.toString() ?? null,
        input.finalizedFloorBlockhash ?? null,
        Number(input.firstOwnerInEpoch),
        ownerRent.toString(), betRent.toString(), fee.toString(), nowMs);
      this.db.prepare("UPDATE v4_sponsor_meta SET last_clock_ms = ? WHERE id = 1").run(nowMs);
      const inserted = this.getRow(key)!;
      this.db.exec("COMMIT");
      committed = true;
      this.activeReservations.add(key);
      return this.admission(inserted);
    } catch (error) {
      if (!committed) this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /** Persist the exact signed bytes and derived first signature before any
   * broadcast. Only the process that made the reservation may sign it. */
  recordSigned(key: string, signedTransaction: Buffer,
    context: V4SponsorSigningContext): V4SponsorAdmission {
    if (!this.activeReservations.has(key)) throw new Error("V4 sponsor reservation is not signable in this process");
    if (this.haltReason() !== null) throw new Error("V4 sponsor journal is halted before signing");
    if (!Buffer.isBuffer(signedTransaction) || signedTransaction.length === 0 ||
        signedTransaction.length > 1232) throw new Error("invalid V4 sponsor signed bytes");
    const row = this.getRow(key);
    if (!row || row.status !== "reserved_unsigned") throw new Error("V4 sponsor intent is not unsigned");
    this.requireFreshPending(row, context);
    let transaction: VersionedTransaction;
    try { transaction = VersionedTransaction.deserialize(signedTransaction); }
    catch { throw new Error("invalid V4 sponsor serialized transaction"); }
    if (sha256(transaction.message.serialize()) !== row.message_sha256) {
      throw new Error("V4 sponsor signed message differs from reserved bytes");
    }
    const signature = transaction.signatures[0];
    if (!signature || signature.length !== 64 || signature.every((byte) => byte === 0)) {
      throw new Error("V4 sponsor signature is missing");
    }
    const payer = transaction.message.staticAccountKeys[0];
    if (!payer || payer.toBase58() !== this.identity.sponsor) {
      throw new Error("V4 sponsor signed transaction has a different fee payer");
    }
    if (!verifyAllRequiredSignatures(transaction)) {
      throw new Error("V4 sponsor signed transaction signatures do not verify against reserved message");
    }
    const changed = this.db.prepare(`UPDATE v4_sponsor_intents SET status = 'signed',
      signed_transaction = ?, signed_sha256 = ?, signature_hex = ?
      WHERE intent_key = ? AND status = 'reserved_unsigned'`).run(
      signedTransaction, sha256(signedTransaction), Buffer.from(signature).toString("hex"), key).changes;
    if (changed !== 1) {
      this.halt("signed-byte persistence race; reconcile intent before any broadcast");
      throw new Error("V4 sponsor signed-byte persistence failed");
    }
    this.activeReservations.delete(key);
    return this.admission(this.getRow(key)!);
  }

  /** Return only the originally persisted bytes. A caller with a new blockhash
   * or different message cannot turn this into a fresh signed attempt. */
  exactRetry(key: string, originalMessage: Buffer,
    context: V4SponsorSigningContext): V4SponsorAdmission {
    const halt = this.haltReason();
    if (halt?.startsWith(ABSENCE_SCAN_HALT) ||
        halt?.startsWith(CLOSE_ABSENCE_SCAN_HALT) ||
        halt?.startsWith(CASHOUT_ABSENCE_SCAN_HALT)) {
      throw new Error("V4 sponsor exact retry is paused during absence proof");
    }
    if (halt !== null && halt !== RESTART_RECONCILIATION_HALT) {
      throw new Error("V4 sponsor exact retry requires manual halt reconciliation");
    }
    const row = this.getRow(key);
    if (!row || row.message_sha256 !== sha256(originalMessage)) {
      throw new Error("V4 sponsor retry message does not match journal");
    }
    if (row.status !== "signed" || row.signed_transaction === null) {
      throw new Error("V4 sponsor has no uncertain signed bytes to rebroadcast");
    }
    this.requireFreshPending(row, context);
    return this.admission(row);
  }

  /** Only after an external checker has proved a finalized successful receipt,
   * account ownership/rent payer, and the sponsor's exact balance delta. */
  recordFinalizedSuccess(key: string, proof: V4SponsorFinalizedPlacement): void {
    const row = this.getRow(key);
    if (!row || row.status !== "signed" || signatureHex(proof.signatureHex) !== row.signature_hex) {
      throw new Error("V4 sponsor success does not match signed intent");
    }
    requireAmount(proof.finalizedSlot, "finalized slot", true);
    for (const [label, value] of [["fee", proof.feeLamports], ["owner rent", proof.ownerRentLamports],
      ["PlayBet rent", proof.playBetRentLamports], ["pre balance", proof.sponsorPreLamports],
      ["post balance", proof.sponsorPostLamports]] as const) requireAmount(value, label);
    if (proof.feeLamports > BigInt(row.max_fee) ||
        proof.ownerRentLamports > BigInt(row.owner_rent) ||
        proof.playBetRentLamports !== BigInt(row.bet_rent) ||
        proof.sponsorPreLamports - proof.sponsorPostLamports !==
          proof.feeLamports + proof.ownerRentLamports + proof.playBetRentLamports) {
      this.halt("finalized placement cost disagrees with reserved quote");
      throw new Error("V4 sponsor finalized placement cost mismatch");
    }
    const changed = this.db.prepare(`UPDATE v4_sponsor_intents SET status='finalized_success',
      actual_owner_rent=?, actual_bet_rent=?, actual_fee=?, finalized_slot=?
      WHERE intent_key=? AND status='signed'`).run(
      proof.ownerRentLamports.toString(), proof.playBetRentLamports.toString(),
      proof.feeLamports.toString(), proof.finalizedSlot.toString(), key).changes;
    if (changed !== 1) throw new Error("V4 sponsor finalized success journal state changed concurrently");
  }

  /** Failed on-chain transaction: finalized receipt and balance delta prove
   * only the network fee was paid; unspent account rent can be released. */
  recordFinalizedFailure(key: string, proof: V4SponsorFinalizedPlacement): void {
    const row = this.getRow(key);
    if (!row || row.status !== "signed" || signatureHex(proof.signatureHex) !== row.signature_hex) {
      throw new Error("V4 sponsor failure does not match signed intent");
    }
    requireAmount(proof.finalizedSlot, "finalized slot", true);
    requireAmount(proof.feeLamports, "failed fee", true);
    requireAmount(proof.sponsorPreLamports, "pre balance");
    requireAmount(proof.sponsorPostLamports, "post balance");
    if (proof.ownerRentLamports !== 0n || proof.playBetRentLamports !== 0n ||
        proof.feeLamports > BigInt(row.max_fee) ||
        proof.sponsorPreLamports - proof.sponsorPostLamports !== proof.feeLamports) {
      this.halt("finalized failure cost disagrees with reserved quote");
      throw new Error("V4 sponsor finalized failure cost mismatch");
    }
    const changed = this.db.prepare(`UPDATE v4_sponsor_intents SET status='finalized_failure',
      actual_owner_rent='0', actual_bet_rent='0', actual_fee=?, finalized_slot=?
      WHERE intent_key=? AND status='signed'`).run(
      proof.feeLamports.toString(), proof.finalizedSlot.toString(), key).changes;
    if (changed !== 1) throw new Error("V4 sponsor finalized failure journal state changed concurrently");
  }

  /** Reserve the exact one-instruction close message before any sponsor
   * signature. The caller must first obtain a dual-RPC terminal-account and
   * fee quote; this journal independently fixes its ABI and budget. */
  reserveCloseFee(input: V4SponsorCloseFeeIntent, nowMs = Date.now()): V4SponsorCloseAdmission {
    if (!Number.isSafeInteger(nowMs) || nowMs < 0 || !Buffer.isBuffer(input.message) ||
        input.message.length === 0 || input.message.length > 1232 ||
        !/^[0-9a-f]{64}$/.test(input.playBetDataSha256)) {
      throw new Error("invalid V4 sponsor close intent");
    }
    const maximumFee = requireAmount(input.maximumFeeLamports, "close maximum fee", true);
    const balance = requireAmount(input.observedSponsorBalanceLamports, "close wallet balance");
    const observedSlot = requireAmount(input.observedSlot, "close observed slot", true);
    const observedHeight = requireAmount(input.observedBlockHeight, "close observed height", true);
    const lastHeight = requireAmount(input.lastValidBlockHeight, "close last valid height", true);
    const retentionSlot = requireAmount(input.retentionSlot, "close retention slot", true);
    const floorSlot = requireAmount(input.finalizedFloorSlot, "close finalized floor slot", true);
    const floorHeight = requireAmount(input.finalizedFloorBlockHeight,
      "close finalized floor height", true);
    const floorHash = canonicalBlockhash(input.finalizedFloorBlockhash);
    if (floorHeight >= lastHeight) {
      throw new Error("V4 sponsor close finalized floor is not before signing context");
    }
    if (observedHeight > lastHeight || observedSlot < retentionSlot) {
      throw new Error("V4 sponsor close is expired or before retention");
    }
    let transaction: Transaction;
    try { transaction = Transaction.populate(Message.from(input.message)); }
    catch { throw new Error("V4 sponsor close message is malformed"); }
    if (!transaction.serializeMessage().equals(input.message) ||
        !transaction.feePayer?.equals(new PublicKey(this.identity.sponsor)) ||
        transaction.instructions.length !== 1 ||
        transaction.compileMessage().header.numRequiredSignatures !== 1) {
      throw new Error("V4 sponsor close message or fee payer differs from policy");
    }
    const instruction = transaction.instructions[0]!;
    if (!instruction.programId.equals(new PublicKey(this.identity.programId)) ||
        !(instruction.data.equals(CLOSE_DISC) ||
          instruction.data.equals(UNBOUND_CLOSE_DISC)) ||
        instruction.keys.length !== 2 ||
        !instruction.keys[0]?.isWritable || instruction.keys[0].isSigner ||
        !instruction.keys[1]?.isWritable || !instruction.keys[1].isSigner ||
        !instruction.keys[1].pubkey.equals(new PublicKey(this.identity.sponsor))) {
      throw new Error("V4 sponsor close instruction differs from reviewed ABI");
    }
    const digest = sha256(input.message);
    this.db.exec("BEGIN IMMEDIATE");
    let committed = false;
    try {
      const meta = this.db.prepare("SELECT last_clock_ms, halt_reason FROM v4_sponsor_meta WHERE id = 1")
        .get() as { last_clock_ms: number; halt_reason: string | null };
      if (meta.halt_reason !== null) throw new Error(`V4 sponsor unavailable: ${meta.halt_reason}`);
      if (nowMs < meta.last_clock_ms) throw new Error("V4 sponsor close clock moved backwards");
      const placement = this.getRow(input.placementKey);
      if (!placement ||
          !instruction.data.equals(placement.route_kind === "unbound"
            ? UNBOUND_CLOSE_DISC : CLOSE_DISC) ||
          placement.status !== "finalized_success" ||
          !instruction.keys[0].pubkey.equals(new PublicKey(placement.play_bet_address)) ||
          BigInt(placement.actual_bet_rent ?? "0") <= 0n) {
        throw new Error("V4 sponsor close is not bound to an outstanding placed bet");
      }
      const attempts = this.allCloseRows().filter((row) => row.placement_key === input.placementKey);
      const pending = attempts.find((row) => row.status === "reserved_unsigned" || row.status === "signed");
      if (pending) {
        if (pending.message_sha256 !== digest ||
            pending.last_valid_block_height !== lastHeight.toString() ||
            pending.observed_balance !== balance.toString() ||
            pending.observed_slot !== observedSlot.toString() ||
            pending.observed_block_height !== observedHeight.toString() ||
            pending.maximum_fee !== maximumFee.toString() ||
            pending.retention_slot !== retentionSlot.toString() ||
            pending.play_bet_data_sha256 !== input.playBetDataSha256 ||
            pending.finalized_floor_slot !== floorSlot.toString() ||
            pending.finalized_floor_block_height !== floorHeight.toString() ||
            pending.finalized_floor_blockhash !== floorHash) {
          throw new Error("V4 sponsor pending close message or quote changed");
        }
        if (pending.status === "signed") throw new Error("V4 sponsor signed close requires exact retry");
        if (nowMs - pending.created_at >= MAX_PENDING_MS) {
          this.db.prepare("UPDATE v4_sponsor_meta SET halt_reason = ? WHERE id = 1")
            .run("stale unresolved close; reconcile finalized chain status before signing");
          this.db.exec("COMMIT"); committed = true;
          throw new Error("V4 sponsor unavailable: stale unresolved close");
        }
        this.db.exec("COMMIT"); committed = true;
        return this.closeAdmission(pending);
      }
      if (attempts.some((row) => row.status === "finalized_success")) {
        throw new Error("V4 sponsor PlayBet rent was already recovered");
      }
      const snapshot = this.snapshot(nowMs);
      if (snapshot.dailyPermanentLamports + maximumFee > this.limits.rollingDayPermanentLamports ||
          (snapshot.campaignPermanentLamports[placement.campaign] ?? 0n) + maximumFee >
            this.limits.campaigns[placement.campaign]!.permanentLamports) {
        throw new Error("V4 sponsor close fee permanent budget reached");
      }
      let pendingWallet = 0n;
      for (const row of this.allRows()) {
        if (row.status === "reserved_unsigned" || row.status === "signed") {
          pendingWallet += BigInt(row.owner_rent) + BigInt(row.bet_rent) + BigInt(row.max_fee);
        }
      }
      for (const row of this.allCloseRows()) {
        if (row.status === "reserved_unsigned" || row.status === "signed") {
          if (nowMs - row.created_at >= MAX_PENDING_MS ||
              observedHeight > BigInt(row.last_valid_block_height)) {
            this.db.prepare("UPDATE v4_sponsor_meta SET halt_reason = ? WHERE id = 1")
              .run("stale unresolved close; reconcile finalized chain status before signing");
            this.db.exec("COMMIT"); committed = true;
            throw new Error("V4 sponsor unavailable: stale unresolved close");
          }
          pendingWallet += BigInt(row.maximum_fee);
        }
      }
      for (const row of this.allCashoutRows()) {
        if (row.status === "reserved_unsigned" || row.status === "signed") {
          if (nowMs - row.created_at >= MAX_PENDING_MS ||
              observedHeight > BigInt(row.last_valid_block_height)) {
            this.db.prepare("UPDATE v4_sponsor_meta SET halt_reason = ? WHERE id = 1")
              .run("stale unresolved cashout; reconcile finalized chain status before signing");
            this.db.exec("COMMIT"); committed = true;
            throw new Error("V4 sponsor unavailable: stale unresolved cashout");
          }
          pendingWallet += BigInt(row.maximum_fee);
        }
      }
      if (balance < pendingWallet + maximumFee + this.limits.minimumWalletReserveLamports) {
        throw new Error("V4 sponsor close wallet reserve would be breached");
      }
      const attempt = attempts.length;
      const key = JSON.stringify([input.placementKey, attempt,
        placement.route_kind === "unbound" ? UNBOUND_CLOSE_ACTION : CLOSE_ACTION]);
      this.db.prepare(`INSERT INTO v4_sponsor_close_intents (
        close_key,placement_key,attempt,message_sha256,last_valid_block_height,
        observed_balance,observed_slot,observed_block_height,maximum_fee,
        retention_slot,play_bet_data_sha256,finalized_floor_slot,
        finalized_floor_block_height,finalized_floor_blockhash,status,created_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,'reserved_unsigned',?)`).run(
        key, input.placementKey, attempt, digest, lastHeight.toString(),
        balance.toString(), observedSlot.toString(), observedHeight.toString(),
        maximumFee.toString(), retentionSlot.toString(), input.playBetDataSha256,
        floorSlot.toString(), floorHeight.toString(), floorHash, nowMs);
      this.db.prepare("UPDATE v4_sponsor_meta SET last_clock_ms = ? WHERE id = 1").run(nowMs);
      const admitted = this.closeAdmission(this.getCloseRow(key)!);
      this.db.exec("COMMIT"); committed = true;
      this.activeCloseReservations.add(key);
      return admitted;
    } catch (error) {
      if (!committed) this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /** Persist the sponsor's exact close signature before any future broadcast. */
  recordSignedClose(key: string, signedTransaction: Buffer,
    context: V4SponsorSigningContext): V4SponsorCloseAdmission {
    if (!this.activeCloseReservations.has(key)) {
      throw new Error("V4 sponsor close reservation is not signable in this process");
    }
    if (this.haltReason() !== null) throw new Error("V4 sponsor journal is halted before close signing");
    const row = this.getCloseRow(key);
    if (!row || row.status !== "reserved_unsigned") throw new Error("V4 sponsor close is not unsigned");
    this.requireFreshPending({ created_at: row.created_at,
      last_valid_block_height: row.last_valid_block_height } as IntentRow, context);
    let transaction: Transaction;
    try { transaction = Transaction.from(signedTransaction); }
    catch { throw new Error("V4 sponsor signed close bytes are malformed"); }
    if (!Buffer.isBuffer(signedTransaction) || signedTransaction.length > 1232 ||
        !transaction.serialize({ requireAllSignatures: true }).equals(signedTransaction) ||
        !transaction.verifySignatures() || transaction.signatures.length !== 1 ||
        transaction.signatures[0]?.publicKey.toBase58() !== this.identity.sponsor ||
        !transaction.signatures[0]?.signature ||
        sha256(transaction.serializeMessage()) !== row.message_sha256) {
      throw new Error("V4 sponsor signed close differs from exact reserved message or signature");
    }
    const signature = transaction.signatures[0].signature.toString("hex");
    const changed = this.db.prepare(`UPDATE v4_sponsor_close_intents SET status='signed',
      signed_transaction=?, signed_sha256=?, signature_hex=?
      WHERE close_key=? AND status='reserved_unsigned'`).run(
      signedTransaction, sha256(signedTransaction), signature, key).changes;
    if (changed !== 1) {
      this.halt("close signed-byte persistence race; reconcile before any broadcast");
      throw new Error("V4 sponsor close signed-byte persistence failed");
    }
    this.activeCloseReservations.delete(key);
    return this.closeAdmission(this.getCloseRow(key)!);
  }

  exactCloseRetry(key: string, originalMessage: Buffer,
    context: V4SponsorSigningContext): V4SponsorCloseAdmission {
    const halt = this.haltReason();
    if (halt?.startsWith(ABSENCE_SCAN_HALT) ||
        halt?.startsWith(CLOSE_ABSENCE_SCAN_HALT) ||
        halt?.startsWith(CASHOUT_ABSENCE_SCAN_HALT)) {
      throw new Error("V4 sponsor exact close retry is paused during absence proof");
    }
    if (halt !== null && halt !== RESTART_RECONCILIATION_HALT) {
      throw new Error("V4 sponsor exact close retry requires manual halt reconciliation");
    }
    const row = this.getCloseRow(key);
    if (!row || row.message_sha256 !== sha256(originalMessage) || row.status !== "signed") {
      throw new Error("V4 sponsor close has no matching uncertain signed bytes");
    }
    this.requireFreshPending({ created_at: row.created_at,
      last_valid_block_height: row.last_valid_block_height } as IntentRow, context);
    return this.closeAdmission(row);
  }

  /** Internal receipt sink. Production callers must use the dual-RPC close
   * checker, never construct a proof from browser or operator assertions. */
  recordFinalizedClose(closeKey: string, proof: V4SponsorFinalizedClose, nowMs = Date.now()): void {
    const close = this.getCloseRow(closeKey);
    const row = close && this.getRow(close.placement_key);
    if (!close || close.status !== "signed" || !row || row.status !== "finalized_success") {
      throw new Error("V4 sponsor signed close is not pending for an outstanding bet");
    }
    if (!Number.isSafeInteger(nowMs) || nowMs < close.created_at) {
      throw new Error("invalid V4 sponsor close clock");
    }
    if (signatureHex(proof.closeSignatureHex) !== close.signature_hex) {
      throw new Error("V4 sponsor finalized close signature differs from saved attempt");
    }
    requireAmount(proof.finalizedSlot, "close finalized slot", true);
    requireAmount(proof.retentionSlot, "retention slot", true);
    requireAmount(proof.sponsorPreLamports, "close pre balance");
    requireAmount(proof.sponsorPostLamports, "close post balance");
    requireAmount(proof.closeFeeLamports, "close fee");
    requireAmount(proof.rentReturnedLamports, "rent returned", true);
    if (!proof.terminal || proof.rentPayer !== this.identity.sponsor ||
        proof.playBetAddress !== row.play_bet_address ||
        proof.retentionSlot !== BigInt(close.retention_slot) ||
        proof.finalizedSlot < proof.retentionSlot ||
        proof.finalizedSlot < BigInt(row.finalized_slot ?? "0") ||
        proof.rentReturnedLamports !== BigInt(row.actual_bet_rent ?? "0") ||
        proof.closeFeeLamports > BigInt(close.maximum_fee) ||
        proof.sponsorPostLamports - proof.sponsorPreLamports !==
          proof.rentReturnedLamports - proof.closeFeeLamports) {
      throw new Error("V4 sponsor finalized close proof is incomplete or inconsistent");
    }
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const closeChanged = this.db.prepare(`UPDATE v4_sponsor_close_intents SET
        status='finalized_success', actual_fee=?, finalized_slot=?, rent_returned=?, recorded_at=?
        WHERE close_key=? AND status='signed'`).run(
        proof.closeFeeLamports.toString(), proof.finalizedSlot.toString(),
        proof.rentReturnedLamports.toString(), nowMs, closeKey).changes;
      if (closeChanged !== 1) throw new Error("V4 sponsor close attempt changed concurrently");
      const changed = this.db.prepare(`UPDATE v4_sponsor_intents SET status='rent_recovered',
        close_signature_hex=?, close_finalized_slot=?, close_fee=?, close_recorded_at=?
        WHERE intent_key=? AND status='finalized_success'`).run(
        proof.closeSignatureHex, proof.finalizedSlot.toString(),
        proof.closeFeeLamports.toString(), nowMs, row.intent_key).changes;
      if (changed !== 1) throw new Error("V4 sponsor close journal state changed concurrently");
      const snapshot = this.snapshot(nowMs);
      if (snapshot.dailyPermanentLamports > this.limits.rollingDayPermanentLamports ||
          snapshot.campaignPermanentLamports[row.campaign]! >
            this.limits.campaigns[row.campaign]!.permanentLamports) {
        this.db.prepare("UPDATE v4_sponsor_meta SET halt_reason = ? WHERE id = 1")
          .run("close fee exceeded permanent sponsorship budget; new admissions disabled");
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /** Internal receipt sink. A finalized failed close pays only its verified
   * fee; PlayBet rent remains outstanding and a new close may be reserved. */
  recordFinalizedCloseFailure(closeKey: string,
    proof: V4SponsorFinalizedCloseFailure, nowMs = Date.now()): void {
    const close = this.getCloseRow(closeKey);
    const placement = close && this.getRow(close.placement_key);
    if (!close || close.status !== "signed" || !placement ||
        placement.status !== "finalized_success" ||
        signatureHex(proof.closeSignatureHex) !== close.signature_hex ||
        !Number.isSafeInteger(nowMs) || nowMs < close.created_at) {
      throw new Error("V4 sponsor failed close does not match a signed attempt");
    }
    requireAmount(proof.finalizedSlot, "failed close slot", true);
    requireAmount(proof.closeFeeLamports, "failed close fee", true);
    requireAmount(proof.sponsorPreLamports, "failed close pre balance");
    requireAmount(proof.sponsorPostLamports, "failed close post balance");
    if (proof.finalizedSlot < BigInt(close.observed_slot) ||
        proof.closeFeeLamports > BigInt(close.maximum_fee) ||
        proof.sponsorPreLamports - proof.sponsorPostLamports !== proof.closeFeeLamports) {
      this.halt("failed V4 close cost disagrees with reserved quote");
      throw new Error("V4 sponsor failed close proof is incomplete or inconsistent");
    }
    const changed = this.db.prepare(`UPDATE v4_sponsor_close_intents SET
      status='finalized_failure', actual_fee=?, finalized_slot=?, rent_returned='0', recorded_at=?
      WHERE close_key=? AND status='signed'`).run(
      proof.closeFeeLamports.toString(), proof.finalizedSlot.toString(), nowMs, closeKey).changes;
    if (changed !== 1) throw new Error("V4 sponsor failed close journal state changed concurrently");
  }

  /** Read-only counters are derived from immutable rows; there is no mutable
   * counter table that can drift independently of the reservation journal. */
  snapshot(nowMs = Date.now()): { dailyPermanentLamports: bigint;
    outstandingPlayBetRentLamports: bigint; campaignPermanentLamports: Record<string, bigint>;
    pendingIntentCount: number; haltReason: string | null } {
    if (!Number.isSafeInteger(nowMs) || nowMs < 0) throw new Error("invalid V4 sponsor clock");
    let dailyPermanentLamports = 0n;
    let outstandingPlayBetRentLamports = 0n;
    let pendingIntentCount = 0;
    const campaignPermanentLamports: Record<string, bigint> = {};
    for (const row of this.allRows()) {
      const pending = row.status === "reserved_unsigned" || row.status === "signed";
      const placementPermanent = pending ? BigInt(row.owner_rent) + BigInt(row.max_fee) :
        BigInt(row.actual_owner_rent ?? "0") + BigInt(row.actual_fee ?? "0");
      campaignPermanentLamports[row.campaign] = (campaignPermanentLamports[row.campaign] ?? 0n) +
        placementPermanent;
      if (row.created_at > nowMs - DAY_MS) dailyPermanentLamports += placementPermanent;
      if (row.status !== "finalized_failure" && row.status !== "rent_recovered" &&
          row.status !== "proven_absent") {
        outstandingPlayBetRentLamports += pending ? BigInt(row.bet_rent) :
          BigInt(row.actual_bet_rent ?? "0");
      }
      if (pending) pendingIntentCount++;
    }
    for (const close of this.allCloseRows()) {
      const placement = this.getRow(close.placement_key);
      if (!placement) throw new Error("V4 sponsor close placement is missing");
      if (close.status === "finalized_success" && placement.status !== "rent_recovered" ||
          placement.status === "rent_recovered" && close.status === "finalized_failure" &&
            !this.allCloseRows().some((attempt) => attempt.placement_key === close.placement_key &&
              attempt.status === "finalized_success")) {
        throw new Error("V4 sponsor close and placement finality disagree");
      }
      const pending = close.status === "reserved_unsigned" || close.status === "signed";
      const expense = pending ? BigInt(close.maximum_fee) : BigInt(close.actual_fee ?? "0");
      campaignPermanentLamports[placement.campaign] =
        (campaignPermanentLamports[placement.campaign] ?? 0n) + expense;
      if ((pending ? close.created_at : close.recorded_at ?? close.created_at) > nowMs - DAY_MS) {
        dailyPermanentLamports += expense;
      }
      if (pending) pendingIntentCount++;
    }
    for (const cashout of this.allCashoutRows()) {
      const placement = this.getRow(cashout.placement_key);
      if (!placement) throw new Error("V4 sponsor cashout placement is missing");
      const pending = cashout.status === "reserved_unsigned" || cashout.status === "signed";
      const expense = pending ? BigInt(cashout.maximum_fee) :
        BigInt(cashout.actual_fee ?? "0");
      campaignPermanentLamports[placement.campaign] =
        (campaignPermanentLamports[placement.campaign] ?? 0n) + expense;
      if ((pending ? cashout.created_at : cashout.recorded_at ?? cashout.created_at) >
          nowMs - DAY_MS) dailyPermanentLamports += expense;
      if (pending) pendingIntentCount++;
    }
    return { dailyPermanentLamports, outstandingPlayBetRentLamports,
      campaignPermanentLamports, pendingIntentCount, haltReason: this.haltReason() };
  }
}
