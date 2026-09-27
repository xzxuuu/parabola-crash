import { createHash } from "node:crypto";
import { PublicKey } from "@solana/web3.js";
import { verifiedReferralNetwork } from "./referrals.ts";
import type { EngineStore } from "./store.ts";

const U64_MAX = (1n << 64n) - 1n;
const BPS = 10_000n;
const SIGNATURE = /^[1-9A-HJ-NP-Za-km-z]{64,88}$/;
const CAMPAIGN_ID = /^[a-z0-9][a-z0-9-]{0,47}$/;

export function campaignIdHash(id: string): Buffer {
  if (!CAMPAIGN_ID.test(id)) throw new CampaignError("invalid campaign id");
  return createHash("sha256").update("PARABOLA_REFERRAL_CAMPAIGN_V1:" + id, "utf8").digest();
}

/** Fixed UTF-8 serialization; JSON keys and decimal u64 strings are part of the V2 protocol. */
export function campaignPolicyHash(policy: CampaignPolicy): Buffer {
  const canonical = {
    version: 2, id: policy.id, network: policy.network,
    playerProgramId: policy.playerProgramId, houseVaultAddress: policy.houseVaultAddress,
    promotionEscrowAddress: policy.promotionTreasuryAddress,
    promotionFunderAddress: policy.promotionFunderAddress,
    startsAtSlot: policy.startsAtSlot.toString(), epochLengthSlots: policy.epochLengthSlots.toString(),
    volumeCommissionBps: policy.volumeCommissionBps, feeAllocationBps: policy.feeAllocationBps,
    perOwnerCapLamports: policy.perPlayerCapLamports.toString(),
    minAwardLamports: policy.minAwardLamports.toString(),
    maxEpochAwardLamports: policy.maxEpochAwardLamports.toString(),
    budgetCapLamports: policy.budgetCapLamports.toString(),
  };
  return createHash("sha256").update("PARABOLA_REFERRAL_POLICY_V2\n", "utf8")
    .update(JSON.stringify(canonical), "utf8").digest();
}

export type CampaignNetwork = "devnet" | "localnet";
export type AwardStatus = "pending" | "approved" | "rejected" | "paid";

export interface VerifiedSettledWager {
  network: CampaignNetwork;
  programId: string;
  betKind: "wallet" | "play";
  betAddress: string;
  roundAddress: string;
  roundId: bigint;
  owner: string;
  stakeLamports: bigint;
  payoutLamports: bigint;
  placementSignature: string;
  placementInstructionIndex: number;
  placementSlot: bigint;
  settlementSignature: string;
  settlementInstructionIndex: number;
  settlementSlot: bigint;
}

export interface VerifiedFeeCollection {
  signature: string;
  instructionIndex: number;
  network: CampaignNetwork;
  programId: string;
  vaultAddress: string;
  feeRecipientAddress: string;
  amountLamports: bigint;
  slot: bigint;
}

export interface VerifiedEpochCompleteness {
  network: CampaignNetwork;
  programId: string;
  startSlot: bigint;
  endSlot: bigint;
  finalizedThroughSlot: bigint;
  /** Every successfully settled nonrefunded Bet/PlayBet in the epoch, including unbound players. */
  betAddresses: string[];
  /** Every successful protocol fee collection in the epoch, keyed by signature and instruction index. */
  feeCollectionKeys: string[];
  /** Replayed finalized transaction pairs to ingest before epoch reconciliation. */
  settlementProofs?: Array<{ placementSignature: string; settlementSignature: string; betAddress?: string }>;
  feeCollectionSignatures?: string[];
  /** An audit reference to the indexer's durable finalized signature and round reconciliation. */
  evidenceDigest: string;
}

export interface VerifiedCampaignFunding {
  signature: string;
  instructionIndex: number;
  network: CampaignNetwork;
  source: string;
  destination: string;
  amountLamports: bigint;
  slot: bigint;
}

export interface VerifiedCampaignPayout {
  signature: string;
  instructionIndex: number;
  network: CampaignNetwork;
  source: string;
  destination: string;
  amountLamports: bigint;
  awardReference: string;
}

export interface VerifiedReferralBinding {
  network: CampaignNetwork;
  programId: string;
  owner: string;
  referrer: string;
  boundSlot: bigint;
}

export interface VerifiedCampaignEscrow {
  network: CampaignNetwork;
  programId: string;
  address: string;
  campaignIdHash: string;
  policyHash: string;
  active: boolean;
  nextEpochIndex: bigint;
  totalFundedLamports: bigint;
  availableLamports: bigint;
  reservedLamports: bigint;
  totalPaidLamports: bigint;
  totalWithdrawnLamports: bigint;
  /** Immutable vault fee rate, verified from the finalized vault account. */
  protocolFeeBps: number;
  observedSlot: bigint;
}

export interface VerifiedPublishedEpoch {
  network: CampaignNetwork;
  programId: string;
  campaignId: string;
  epochIndex: bigint;
  endSlot: bigint;
  evidenceDigest: string;
  poolLamports: bigint;
  approvedLamports: bigint;
}

export interface VerifiedApprovedAward {
  network: CampaignNetwork;
  programId: string;
  campaignId: string;
  epochIndex: bigint;
  owner: string;
  referrer: string;
  settledVolumeLamports: bigint;
  amountLamports: bigint;
  claimed: boolean;
}

export interface CampaignProofVerifier {
  verifySettledWager(placementSignature: string, settlementSignature: string,
    betAddress?: string): Promise<VerifiedSettledWager | null>;
  /** Monetary eligibility needs a finalized on-chain binding made before placement. */
  verifyReferralBinding(owner: string): Promise<VerifiedReferralBinding | null>;
  verifyCampaignEscrow(): Promise<VerifiedCampaignEscrow | null>;
  verifyPublishedEpoch(epochIndex: bigint): Promise<VerifiedPublishedEpoch | null>;
  verifyApprovedAward(epochIndex: bigint, owner: string): Promise<VerifiedApprovedAward | null>;
  verifyFeeCollection(signature: string): Promise<VerifiedFeeCollection | null>;
  /** Every matching instruction, including bundled or inner program calls. */
  verifyFeeCollections?(signature: string): Promise<VerifiedFeeCollection[]>;
  /** Must fail closed until an archival indexer proves full epoch coverage. */
  verifyEpochComplete(startSlot: bigint, endSlot: bigint): Promise<VerifiedEpochCompleteness | null>;
  verifyCampaignFunding(signature: string): Promise<VerifiedCampaignFunding | null>;
  verifyCampaignPayout(signature: string): Promise<VerifiedCampaignPayout | null>;
  verifyCampaignPayouts?(signature: string): Promise<VerifiedCampaignPayout[]>;
}

export interface CampaignPolicy {
  id: string;
  network: CampaignNetwork;
  playerProgramId: string;
  houseVaultAddress: string;
  promotionTreasuryAddress: string;
  /** The vault's configured fee recipient. Only collected fees may fund this wallet. */
  promotionFunderAddress: string;
  startsAtSlot: bigint;
  epochLengthSlots: bigint;
  volumeCommissionBps: number;
  feeAllocationBps: number;
  perPlayerCapLamports: bigint;
  minAwardLamports: bigint;
  maxEpochAwardLamports: bigint;
  budgetCapLamports: bigint;
}

export interface CampaignSettlement {
  campaignId: string;
  betAddress: string;
  owner: string;
  referrer: string | null;
  epochIndex: bigint;
  stakeLamports: bigint;
  payoutLamports: bigint;
  placementSlot: bigint;
  settlementSlot: bigint;
}

export interface CampaignAward {
  campaignId: string;
  epochIndex: bigint;
  owner: string;
  referrer: string;
  settledVolumeLamports: bigint;
  awardLamports: bigint;
  status: AwardStatus;
  payoutSignature: string | null;
}

export interface PublicCampaignOffer {
  id: string;
  network: CampaignNetwork;
  volumeCommissionBps: number;
  feeAllocationBps: number;
  perPlayerCapLamports: string;
  minAwardLamports: string;
  acceptingWagers: boolean;
  review: "manual";
  proofCoverage: "complete-finalized-epoch-index";
}

export interface ReferrerCampaignActivity {
  settledBets: number;
  settledVolumeLamports: string;
  pending: number;
  approved: number;
  rejected: number;
  paid: number;
  paidLamports: string;
}

interface CampaignRow {
  id: string;
  network: CampaignNetwork;
  player_program_id: string;
  house_vault: string;
  promotion_treasury: string;
  promotion_funder: string;
  starts_at_slot: string;
  epoch_length_slots: string;
  volume_commission_bps: number;
  fee_allocation_bps: number;
  per_player_cap: string;
  min_award_lamports: string;
  max_epoch_award: string;
  budget_cap: string;
  funded: string;
  enabled: number;
}

interface SettlementRow {
  campaign_id: string;
  bet_address: string;
  owner: string;
  referrer: string | null;
  epoch_index: string;
  stake_lamports: string;
  payout_lamports: string;
  placement_slot: string;
  settlement_slot: string;
  placement_signature: string;
  placement_instruction_index: number;
  settlement_signature: string;
  settlement_instruction_index: number;
}

interface AwardRow {
  campaign_id: string;
  epoch_index: string;
  owner: string;
  referrer: string;
  settled_volume_lamports: string;
  award_lamports: string;
  status: AwardStatus;
  payout_signature: string | null;
}

export class CampaignError extends Error {}

function requireAddress(value: string, label: string): string {
  try { if (new PublicKey(value).toBase58() === value) return value; }
  catch { /* invalid key */ }
  throw new CampaignError("invalid " + label);
}

function requireSignature(value: string): string {
  if (!SIGNATURE.test(value)) throw new CampaignError("invalid transaction signature");
  return value;
}

function requireU64(value: bigint, label: string, nonzero = true): bigint {
  if (typeof value !== "bigint" || value < (nonzero ? 1n : 0n) || value > U64_MAX) {
    throw new CampaignError("invalid " + label);
  }
  return value;
}

function requireIndex(value: number): number {
  if (!Number.isSafeInteger(value) || value < 0 || value > 65_535) throw new CampaignError("invalid instruction index");
  return value;
}

function protocolFeeBps(value: number): bigint {
  if (!Number.isSafeInteger(value) || value < 0 || value > 50) {
    throw new CampaignError("verified vault protocol fee is invalid");
  }
  return BigInt(value);
}

function earnedFeesForSettlements(rows: SettlementRow[], feeBps: bigint): bigint {
  const total = rows.reduce((sum, row) => BigInt(row.payout_lamports) === 0n
    ? sum + BigInt(row.stake_lamports) * feeBps / BPS : sum, 0n);
  return requireU64(total, "epoch earned protocol fees", false);
}

function awardFromRow(row: AwardRow): CampaignAward {
  return {
    campaignId: row.campaign_id, epochIndex: BigInt(row.epoch_index), owner: row.owner,
    referrer: row.referrer, settledVolumeLamports: BigInt(row.settled_volume_lamports),
    awardLamports: BigInt(row.award_lamports), status: row.status, payoutSignature: row.payout_signature,
  };
}

function settlementFromRow(row: SettlementRow): CampaignSettlement {
  return {
    campaignId: row.campaign_id, betAddress: row.bet_address, owner: row.owner, referrer: row.referrer,
    epochIndex: BigInt(row.epoch_index), stakeLamports: BigInt(row.stake_lamports),
    payoutLamports: BigInt(row.payout_lamports), placementSlot: BigInt(row.placement_slot),
    settlementSlot: BigInt(row.settlement_slot),
  };
}

/**
 * Disabled-by-default, read-only chain proof and local accounting pilot. No method sends SOL.
 * Legacy first-deposit campaign tables are deliberately ignored, never migrated into awards.
 */
export class ReferralCampaignService {
  private readonly store: EngineStore;
  private readonly verifier: CampaignProofVerifier;
  private readonly network: CampaignNetwork;

  constructor(store: EngineStore, verifier: CampaignProofVerifier, rpcUrl: string, genesisHash: string,
    allowLocalnet = false) {
    this.store = store;
    this.verifier = verifier;
    this.network = verifiedReferralNetwork(rpcUrl, genesisHash, allowLocalnet);
    store.db.exec(
      "CREATE TABLE IF NOT EXISTS referral_volume_campaigns (" +
      "id TEXT PRIMARY KEY, network TEXT NOT NULL, player_program_id TEXT NOT NULL, house_vault TEXT NOT NULL, " +
      "promotion_treasury TEXT NOT NULL, promotion_funder TEXT NOT NULL, starts_at_slot TEXT NOT NULL, " +
      "epoch_length_slots TEXT NOT NULL, volume_commission_bps INTEGER NOT NULL, fee_allocation_bps INTEGER NOT NULL, " +
      "per_player_cap TEXT NOT NULL, min_award_lamports TEXT NOT NULL DEFAULT '0', " +
      "max_epoch_award TEXT NOT NULL, budget_cap TEXT NOT NULL, " +
      "funded TEXT NOT NULL DEFAULT '0', enabled INTEGER NOT NULL DEFAULT 0);" +
      "CREATE TABLE IF NOT EXISTS referral_volume_funding (" +
      "signature TEXT NOT NULL, instruction_index INTEGER NOT NULL, campaign_id TEXT NOT NULL, " +
      "amount_lamports TEXT NOT NULL, slot TEXT NOT NULL, PRIMARY KEY(signature,instruction_index));" +
      "CREATE TABLE IF NOT EXISTS referral_volume_fee_collections (" +
      "signature TEXT NOT NULL, instruction_index INTEGER NOT NULL, campaign_id TEXT NOT NULL, " +
      "amount_lamports TEXT NOT NULL, slot TEXT NOT NULL, PRIMARY KEY(signature,instruction_index));" +
      "CREATE TABLE IF NOT EXISTS referral_volume_settlements (" +
      "campaign_id TEXT NOT NULL, bet_address TEXT NOT NULL UNIQUE, owner TEXT NOT NULL, referrer TEXT, " +
      "epoch_index TEXT NOT NULL, stake_lamports TEXT NOT NULL, payout_lamports TEXT NOT NULL, " +
      "placement_slot TEXT NOT NULL, settlement_slot TEXT NOT NULL, " +
      "placement_signature TEXT NOT NULL, placement_instruction_index INTEGER NOT NULL, " +
      "settlement_signature TEXT NOT NULL, settlement_instruction_index INTEGER NOT NULL, " +
      "PRIMARY KEY(campaign_id,bet_address), " +
      "UNIQUE(placement_signature,placement_instruction_index), " +
      "UNIQUE(settlement_signature,settlement_instruction_index));" +
      "CREATE TABLE IF NOT EXISTS referral_volume_epochs (" +
      "campaign_id TEXT NOT NULL, epoch_index TEXT NOT NULL, start_slot TEXT NOT NULL, end_slot TEXT NOT NULL, " +
      "evidence_digest TEXT NOT NULL, settled_bets INTEGER NOT NULL, eligible_volume TEXT NOT NULL, " +
      "collected_fees TEXT NOT NULL, earned_fees TEXT NOT NULL, " +
      "pool_lamports TEXT NOT NULL, closed_at INTEGER NOT NULL, " +
      "PRIMARY KEY(campaign_id,epoch_index));" +
      "CREATE TABLE IF NOT EXISTS referral_volume_awards (" +
      "campaign_id TEXT NOT NULL, epoch_index TEXT NOT NULL, owner TEXT NOT NULL, referrer TEXT NOT NULL, " +
      "settled_volume_lamports TEXT NOT NULL, award_lamports TEXT NOT NULL, " +
      "status TEXT NOT NULL CHECK(status IN ('pending','approved','rejected','paid')), " +
      "reviewer TEXT, reviewed_at INTEGER, payout_signature TEXT, " +
      "payout_instruction_index INTEGER, paid_at INTEGER, " +
      "PRIMARY KEY(campaign_id,epoch_index,owner));" +
      "CREATE UNIQUE INDEX IF NOT EXISTS referral_volume_payout_instruction " +
      "ON referral_volume_awards(payout_signature,payout_instruction_index) " +
      "WHERE payout_signature IS NOT NULL;"
    );
    const columns = store.db.prepare("PRAGMA table_info(referral_volume_campaigns)")
      .all() as Array<{ name: string }>;
    if (!columns.some((column) => column.name === "min_award_lamports")) {
      store.db.exec("ALTER TABLE referral_volume_campaigns ADD COLUMN min_award_lamports TEXT NOT NULL DEFAULT '0'");
    }
    const epochColumns = store.db.prepare("PRAGMA table_info(referral_volume_epochs)")
      .all() as Array<{ name: string }>;
    if (!epochColumns.some((column) => column.name === "earned_fees")) {
      // Old V1 rows receive zero, which cannot validate a positive pool under
      // the V2 rule. They must be replayed into a fresh V2 campaign.
      store.db.exec("ALTER TABLE referral_volume_epochs ADD COLUMN earned_fees TEXT NOT NULL DEFAULT '0'");
    }
    const awardTable = store.db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'referral_volume_awards'")
      .get() as { sql: string };
    if (/payout_signature\s+TEXT\s+UNIQUE/i.test(awardTable.sql)) {
      store.db.exec("BEGIN IMMEDIATE");
      try {
        store.db.exec("CREATE TABLE referral_volume_awards_migrated (" +
          "campaign_id TEXT NOT NULL, epoch_index TEXT NOT NULL, owner TEXT NOT NULL, referrer TEXT NOT NULL, " +
          "settled_volume_lamports TEXT NOT NULL, award_lamports TEXT NOT NULL, " +
          "status TEXT NOT NULL CHECK(status IN ('pending','approved','rejected','paid')), " +
          "reviewer TEXT, reviewed_at INTEGER, payout_signature TEXT, payout_instruction_index INTEGER, " +
          "paid_at INTEGER, PRIMARY KEY(campaign_id,epoch_index,owner));" +
          "INSERT INTO referral_volume_awards_migrated SELECT * FROM referral_volume_awards;" +
          "DROP TABLE referral_volume_awards;" +
          "ALTER TABLE referral_volume_awards_migrated RENAME TO referral_volume_awards;" +
          "CREATE UNIQUE INDEX referral_volume_payout_instruction " +
          "ON referral_volume_awards(payout_signature,payout_instruction_index) " +
          "WHERE payout_signature IS NOT NULL;");
        store.db.exec("COMMIT");
      } catch (error) { store.db.exec("ROLLBACK"); throw error; }
    }
  }

  private atomic<T>(fn: () => T): T {
    this.store.db.exec("BEGIN IMMEDIATE");
    try { const result = fn(); this.store.db.exec("COMMIT"); return result; }
    catch (error) { this.store.db.exec("ROLLBACK"); throw error; }
  }

  private campaign(id: string): CampaignRow {
    const row = this.store.db.prepare("SELECT * FROM referral_volume_campaigns WHERE id = ?").get(id) as CampaignRow | undefined;
    if (!row) throw new CampaignError("campaign does not exist");
    return row;
  }

  createCampaign(policy: CampaignPolicy): void {
    if (!CAMPAIGN_ID.test(policy.id)) throw new CampaignError("invalid campaign id");
    if (policy.network !== this.network) throw new CampaignError("campaign network mismatch");
    requireAddress(policy.playerProgramId, "player program");
    requireAddress(policy.houseVaultAddress, "house vault");
    requireAddress(policy.promotionTreasuryAddress, "promotion treasury");
    requireAddress(policy.promotionFunderAddress, "promotion funder");
    if (policy.promotionTreasuryAddress === policy.houseVaultAddress ||
        policy.promotionTreasuryAddress === policy.promotionFunderAddress) {
      throw new CampaignError("promotion treasury must be separate from house vault and fee recipient");
    }
    const [vault] = PublicKey.findProgramAddressSync([Buffer.from("vault")], new PublicKey(policy.playerProgramId));
    if (vault.toBase58() !== policy.houseVaultAddress) throw new CampaignError("house vault PDA mismatch");
    const [escrow] = PublicKey.findProgramAddressSync(
      [Buffer.from("referral_escrow"), campaignIdHash(policy.id)], new PublicKey(policy.playerProgramId));
    if (escrow.toBase58() !== policy.promotionTreasuryAddress) {
      throw new CampaignError("promotion escrow PDA mismatch");
    }
    requireU64(policy.startsAtSlot, "start slot", false);
    requireU64(policy.epochLengthSlots, "epoch length");
    if (policy.epochLengthSlots > 2000n) throw new CampaignError("epoch exceeds full replay limit of 2000 slots");
    requireU64(policy.perPlayerCapLamports, "per-player cap");
    requireU64(policy.minAwardLamports, "minimum award");
    requireU64(policy.maxEpochAwardLamports, "epoch award cap");
    requireU64(policy.budgetCapLamports, "campaign budget cap");
    if (!Number.isSafeInteger(policy.volumeCommissionBps) || policy.volumeCommissionBps < 1 ||
        policy.volumeCommissionBps > 100) throw new CampaignError("invalid volume commission bps");
    if (!Number.isSafeInteger(policy.feeAllocationBps) || policy.feeAllocationBps < 1 ||
        policy.feeAllocationBps > 10_000) throw new CampaignError("invalid fee allocation bps");
    if (policy.minAwardLamports > policy.perPlayerCapLamports ||
        policy.minAwardLamports > policy.maxEpochAwardLamports ||
        policy.perPlayerCapLamports > policy.budgetCapLamports ||
        policy.maxEpochAwardLamports > policy.budgetCapLamports) {
      throw new CampaignError("award cap exceeds campaign budget");
    }
    this.store.db.prepare("INSERT INTO referral_volume_campaigns " +
      "(id,network,player_program_id,house_vault,promotion_treasury,promotion_funder,starts_at_slot," +
      "epoch_length_slots,volume_commission_bps,fee_allocation_bps,per_player_cap,min_award_lamports,max_epoch_award,budget_cap) " +
      "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run(policy.id, policy.network, policy.playerProgramId,
      policy.houseVaultAddress, policy.promotionTreasuryAddress, policy.promotionFunderAddress,
      policy.startsAtSlot.toString(), policy.epochLengthSlots.toString(), policy.volumeCommissionBps,
      policy.feeAllocationBps, policy.perPlayerCapLamports.toString(), policy.minAwardLamports.toString(),
      policy.maxEpochAwardLamports.toString(),
      policy.budgetCapLamports.toString());
  }

  getPolicy(id: string): CampaignPolicy {
    const row = this.campaign(id);
    return {
      id: row.id, network: row.network, playerProgramId: row.player_program_id, houseVaultAddress: row.house_vault,
      promotionTreasuryAddress: row.promotion_treasury, promotionFunderAddress: row.promotion_funder,
      startsAtSlot: BigInt(row.starts_at_slot), epochLengthSlots: BigInt(row.epoch_length_slots),
      volumeCommissionBps: row.volume_commission_bps, feeAllocationBps: row.fee_allocation_bps,
      perPlayerCapLamports: BigInt(row.per_player_cap), minAwardLamports: BigInt(row.min_award_lamports),
      maxEpochAwardLamports: BigInt(row.max_epoch_award),
      budgetCapLamports: BigInt(row.budget_cap),
    };
  }

  private async escrowState(id: string): Promise<VerifiedCampaignEscrow | null> {
    const policy = this.getPolicy(id);
    const state = await this.verifier.verifyCampaignEscrow();
    if (!state || state.network !== policy.network || state.programId !== policy.playerProgramId ||
        state.address !== policy.promotionTreasuryAddress ||
        state.campaignIdHash !== campaignIdHash(id).toString("hex") ||
        state.policyHash !== campaignPolicyHash(policy).toString("hex") ||
        state.totalFundedLamports < this.budget(id).fundedLamports ||
        state.availableLamports + state.reservedLamports < this.budget(id).reservedLamports ||
        !Number.isSafeInteger(state.protocolFeeBps) || state.protocolFeeBps < 0 ||
        state.protocolFeeBps > 50) return null;
    return state;
  }

  private async securedAvailable(id: string): Promise<{ escrow: VerifiedCampaignEscrow; available: bigint } | null> {
    const escrow = await this.escrowState(id);
    if (!escrow?.active) return null;
    // Pending candidates are not yet reserved by the program. Subtract them
    // from escrow.available so they cannot be promised to later epochs twice.
    const pending = this.store.db.prepare("SELECT award_lamports FROM referral_volume_awards " +
      "WHERE campaign_id = ? AND status = 'pending'").all(id) as Array<{ award_lamports: string }>;
    const pendingLamports = pending.reduce((sum, row) => sum + BigInt(row.award_lamports), 0n);
    return { escrow, available: escrow.availableLamports > pendingLamports
      ? escrow.availableLamports - pendingLamports : 0n };
  }

  async setEnabled(id: string, enabled: boolean): Promise<void> {
    const policy = this.getPolicy(id);
    if (enabled) {
      const epochs = this.store.db.prepare("SELECT epoch_index,start_slot,end_slot,evidence_digest,earned_fees,pool_lamports " +
        "FROM referral_volume_epochs WHERE campaign_id = ?").all(id) as Array<{
          epoch_index: string; start_slot: string; end_slot: string; evidence_digest: string;
          earned_fees: string; pool_lamports: string;
        }>;
      if (epochs.length === 0) throw new CampaignError("complete finalized epoch proof required before public rewards");
      const latest = epochs.reduce((max, row) => BigInt(row.epoch_index) > BigInt(max.epoch_index) ? row : max);
      if (BigInt(latest.pool_lamports) >
          BigInt(latest.earned_fees) * BigInt(policy.feeAllocationBps) / BPS) {
        throw new CampaignError("published epoch exceeds earned protocol fees");
      }
      const complete = await this.verifier.verifyEpochComplete(BigInt(latest.start_slot), BigInt(latest.end_slot));
      if (!complete || complete.evidenceDigest !== latest.evidence_digest ||
          complete.finalizedThroughSlot <= BigInt(latest.end_slot)) {
        throw new CampaignError("finalized epoch proof cannot be reproduced");
      }
      const savedBets = (this.store.db.prepare("SELECT bet_address FROM referral_volume_settlements " +
        "WHERE campaign_id = ? AND epoch_index = ?")
        .all(id, latest.epoch_index) as Array<{ bet_address: string }>)
        .map((row) => row.bet_address).sort();
      const indexedBets = [...complete.betAddresses].sort();
      const savedFees = (this.store.db.prepare("SELECT signature,instruction_index,slot " +
        "FROM referral_volume_fee_collections WHERE campaign_id = ?")
        .all(id) as Array<{ signature: string; instruction_index: number; slot: string }>)
        .filter((row) => BigInt(row.slot) >= BigInt(latest.start_slot) &&
          BigInt(row.slot) <= BigInt(latest.end_slot))
        .map((row) => row.signature + ":" + row.instruction_index).sort();
      const indexedFees = [...complete.feeCollectionKeys].sort();
      if (savedBets.length !== indexedBets.length ||
          savedBets.some((address, index) => address !== indexedBets[index]) ||
          savedFees.length !== indexedFees.length ||
          savedFees.some((key, index) => key !== indexedFees[index])) {
        throw new CampaignError("finalized epoch receipts changed after closure");
      }
      const published = await this.verifier.verifyPublishedEpoch(BigInt(latest.epoch_index));
      if (!published || published.network !== policy.network ||
          published.programId !== policy.playerProgramId || published.campaignId !== id ||
          published.epochIndex !== BigInt(latest.epoch_index) ||
          published.endSlot !== BigInt(latest.end_slot) ||
          published.evidenceDigest !== latest.evidence_digest ||
          published.poolLamports !== BigInt(latest.pool_lamports)) {
        throw new CampaignError("published on-chain epoch does not match finalized index");
      }
      const secured = await this.securedAvailable(id);
      if (!secured || secured.escrow.nextEpochIndex !== BigInt(latest.epoch_index) + 1n ||
          secured.available < policy.minAwardLamports) {
        throw new CampaignError("active, funded referral escrow proof required before public rewards");
      }
    }
    this.store.db.prepare("UPDATE referral_volume_campaigns SET enabled = ? WHERE id = ?").run(enabled ? 1 : 0, id);
  }

  isEnabled(id: string): boolean { return this.campaign(id).enabled === 1; }

  async publicOffer(id: string): Promise<PublicCampaignOffer | null> {
    const row = this.campaign(id);
    if (!row.enabled || BigInt(row.funded) === 0n) return null;
    const epochs = this.store.db.prepare("SELECT epoch_index,end_slot,evidence_digest,earned_fees,pool_lamports " +
      "FROM referral_volume_epochs WHERE campaign_id = ?")
      .all(id) as Array<{ epoch_index: string; end_slot: string; evidence_digest: string;
        earned_fees: string; pool_lamports: string }>;
    if (epochs.length === 0) return null;
    const latest = epochs.reduce((max, item) => BigInt(item.epoch_index) > BigInt(max.epoch_index) ? item : max);
    if (BigInt(latest.pool_lamports) >
        BigInt(latest.earned_fees) * BigInt(row.fee_allocation_bps) / BPS) return null;
    const secured = await this.securedAvailable(id);
    if (!secured) return null;
    const epochLength = BigInt(row.epoch_length_slots);
    if (secured.escrow.nextEpochIndex !== BigInt(latest.epoch_index) + 1n ||
        secured.escrow.observedSlot > BigInt(latest.end_slot) + 2n * epochLength) return null;
    const published = await this.verifier.verifyPublishedEpoch(BigInt(latest.epoch_index));
    if (!published || published.network !== row.network || published.programId !== row.player_program_id ||
        published.campaignId !== id || published.epochIndex !== BigInt(latest.epoch_index) ||
        published.endSlot !== BigInt(latest.end_slot) || published.evidenceDigest !== latest.evidence_digest ||
        published.poolLamports !== BigInt(latest.pool_lamports)) return null;
    return {
      id, network: row.network, volumeCommissionBps: row.volume_commission_bps,
      feeAllocationBps: row.fee_allocation_bps, perPlayerCapLamports: row.per_player_cap,
      minAwardLamports: row.min_award_lamports,
      acceptingWagers: this.budget(id).availableLamports >= BigInt(row.min_award_lamports) &&
        secured.available >= BigInt(row.min_award_lamports), review: "manual",
      proofCoverage: "complete-finalized-epoch-index",
    };
  }

  async referrerActivity(id: string, referrer: string): Promise<ReferrerCampaignActivity> {
    this.campaign(id);
    requireAddress(referrer, "referrer");
    const settlements = this.store.db.prepare("SELECT s.stake_lamports FROM referral_volume_settlements s " +
      "JOIN referral_volume_epochs e ON e.campaign_id = s.campaign_id AND e.epoch_index = s.epoch_index " +
      "WHERE s.campaign_id = ? AND s.referrer = ?").all(id, referrer) as Array<{ stake_lamports: string }>;
    const awards = this.store.db.prepare("SELECT epoch_index,owner,referrer,status,award_lamports FROM referral_volume_awards " +
      "WHERE campaign_id = ? AND referrer = ?").all(id, referrer) as
      Array<{ epoch_index: string; owner: string; referrer: string;
        status: AwardStatus; award_lamports: string }>;
    if (awards.length > 500) throw new CampaignError("referrer activity requires paginated on-chain reconciliation");
    const counts = { pending: 0, approved: 0, rejected: 0, paid: 0 };
    let paidLamports = 0n;
    for (let start = 0; start < awards.length; start += 4) {
      const batch = awards.slice(start, start + 4);
      const proofs = await Promise.all(batch.map((award) =>
        this.verifier.verifyApprovedAward(BigInt(award.epoch_index), award.owner)));
      for (const [index, award] of batch.entries()) {
        const proof = proofs[index];
        if (proof && (proof.campaignId !== id || proof.owner !== award.owner ||
            proof.referrer !== award.referrer || proof.amountLamports !== BigInt(award.award_lamports))) {
          throw new CampaignError("on-chain award differs from referrer activity ledger");
        }
        if (!proof && (award.status === "approved" || award.status === "paid")) {
          throw new CampaignError("local award status lacks finalized on-chain proof");
        }
        const status = proof ? proof.claimed ? "paid" : "approved" : award.status;
        counts[status] += 1;
        if (status === "paid") paidLamports += BigInt(award.award_lamports);
      }
    }
    return {
      settledBets: settlements.length,
      settledVolumeLamports: settlements.reduce((sum, row) => sum + BigInt(row.stake_lamports), 0n).toString(),
      ...counts, paidLamports: paidLamports.toString(),
    };
  }

  async recordFunding(id: string, signature: string): Promise<bigint> {
    requireSignature(signature);
    const proof = await this.verifier.verifyCampaignFunding(signature);
    if (!proof || proof.signature !== signature) throw new CampaignError("campaign funding was not chain verified");
    requireIndex(proof.instructionIndex);
    requireU64(proof.amountLamports, "funding amount");
    requireU64(proof.slot, "funding slot", false);
    return this.atomic(() => {
      const campaign = this.campaign(id);
      if (proof.network !== this.network || proof.source !== campaign.promotion_funder ||
          proof.destination !== campaign.promotion_treasury) {
        throw new CampaignError("funding source, destination, or network mismatch");
      }
      const existing = this.store.db.prepare("SELECT campaign_id,amount_lamports FROM referral_volume_funding " +
        "WHERE signature = ? AND instruction_index = ?").get(signature, proof.instructionIndex) as
        { campaign_id: string; amount_lamports: string } | undefined;
      if (existing) {
        if (existing.campaign_id !== id || BigInt(existing.amount_lamports) !== proof.amountLamports) {
          throw new CampaignError("funding receipt conflicts with recorded proof");
        }
        return BigInt(campaign.funded);
      }
      const funded = BigInt(campaign.funded) + proof.amountLamports;
      if (funded > BigInt(campaign.budget_cap)) throw new CampaignError("campaign budget cap exceeded");
      this.store.db.prepare("INSERT INTO referral_volume_funding VALUES (?,?,?,?,?)")
        .run(signature, proof.instructionIndex, id, proof.amountLamports.toString(), proof.slot.toString());
      this.store.db.prepare("UPDATE referral_volume_campaigns SET funded = ? WHERE id = ?")
        .run(funded.toString(), id);
      return funded;
    });
  }

  async recordFeeCollection(id: string, signature: string): Promise<bigint> {
    requireSignature(signature);
    const proofs = this.verifier.verifyFeeCollections
      ? await this.verifier.verifyFeeCollections(signature)
      : [await this.verifier.verifyFeeCollection(signature)].filter((proof): proof is VerifiedFeeCollection => !!proof);
    if (!proofs.length || proofs.some((proof) => proof.signature !== signature) ||
        new Set(proofs.map((proof) => proof.instructionIndex)).size !== proofs.length) {
      throw new CampaignError("protocol fee collection was not chain verified");
    }
    for (const proof of proofs) {
      requireIndex(proof.instructionIndex);
      requireU64(proof.amountLamports, "fee collection amount");
      requireU64(proof.slot, "fee collection slot", false);
    }
    return this.atomic(() => {
      const campaign = this.campaign(id);
      for (const proof of proofs) {
        if (proof.network !== this.network || proof.programId !== campaign.player_program_id ||
            proof.vaultAddress !== campaign.house_vault ||
            proof.feeRecipientAddress !== campaign.promotion_funder) {
          throw new CampaignError("fee collection does not match campaign vault and fee recipient");
        }
        const existing = this.store.db.prepare("SELECT campaign_id,amount_lamports FROM referral_volume_fee_collections " +
          "WHERE signature = ? AND instruction_index = ?").get(signature, proof.instructionIndex) as
          { campaign_id: string; amount_lamports: string } | undefined;
        if (existing) {
          if (existing.campaign_id !== id || BigInt(existing.amount_lamports) !== proof.amountLamports) {
            throw new CampaignError("fee collection conflicts with recorded proof");
          }
          continue;
        }
        this.store.db.prepare("INSERT INTO referral_volume_fee_collections VALUES (?,?,?,?,?)")
          .run(signature, proof.instructionIndex, id, proof.amountLamports.toString(), proof.slot.toString());
      }
      return proofs.reduce((sum, proof) => sum + proof.amountLamports, 0n);
    });
  }

  async recordSettlement(id: string, placementSignature: string, settlementSignature: string,
    betAddress?: string): Promise<CampaignSettlement | null> {
    requireSignature(placementSignature);
    requireSignature(settlementSignature);
    const proof = await this.verifier.verifySettledWager(placementSignature, settlementSignature, betAddress);
    if (!proof || proof.placementSignature !== placementSignature ||
        proof.settlementSignature !== settlementSignature ||
        (betAddress !== undefined && proof.betAddress !== betAddress)) {
      throw new CampaignError("settled wager was not finalized-chain verified");
    }
    requireAddress(proof.betAddress, "bet address");
    requireAddress(proof.roundAddress, "round address");
    requireAddress(proof.owner, "player owner");
    requireIndex(proof.placementInstructionIndex);
    requireIndex(proof.settlementInstructionIndex);
    requireU64(proof.roundId, "round id", false);
    requireU64(proof.stakeLamports, "stake");
    requireU64(proof.payoutLamports, "payout", false);
    requireU64(proof.placementSlot, "placement slot", false);
    requireU64(proof.settlementSlot, "settlement slot", false);
    if (proof.placementSlot >= proof.settlementSlot) throw new CampaignError("settlement must follow placement");
    const chainBinding = await this.verifier.verifyReferralBinding(proof.owner);
    return this.atomic(() => {
      const campaign = this.campaign(id);
      if (proof.network !== this.network || proof.programId !== campaign.player_program_id) {
        throw new CampaignError("settled wager program or network mismatch");
      }
      const roundBytes = Buffer.alloc(8);
      roundBytes.writeBigUInt64LE(proof.roundId);
      const [round] = PublicKey.findProgramAddressSync([Buffer.from("round"), roundBytes],
        new PublicKey(campaign.player_program_id));
      if (round.toBase58() !== proof.roundAddress) throw new CampaignError("round PDA mismatch");
      if (proof.betKind === "play") {
        const [expected] = PublicKey.findProgramAddressSync(
          [Buffer.from("play_bet"), round.toBuffer(), new PublicKey(proof.owner).toBuffer()],
          new PublicKey(campaign.player_program_id));
        if (expected.toBase58() !== proof.betAddress) throw new CampaignError("PlayBet PDA mismatch");
      }
      if (proof.settlementSlot < BigInt(campaign.starts_at_slot)) return null;
      const epochIndex = (proof.settlementSlot - BigInt(campaign.starts_at_slot)) / BigInt(campaign.epoch_length_slots);
      const existing = this.store.db.prepare("SELECT * FROM referral_volume_settlements WHERE bet_address = ?")
        .get(proof.betAddress) as unknown as SettlementRow | undefined;
      if (existing) {
        if (existing.campaign_id !== id || existing.placement_signature !== placementSignature ||
            existing.settlement_signature !== settlementSignature ||
            BigInt(existing.stake_lamports) !== proof.stakeLamports) {
          throw new CampaignError("bet receipt conflicts with recorded proof");
        }
        return settlementFromRow(existing);
      }
      const closed = this.store.db.prepare("SELECT 1 FROM referral_volume_epochs WHERE campaign_id = ? AND epoch_index = ?")
        .get(id, epochIndex.toString());
      if (closed) throw new CampaignError("epoch is already closed");
      // The immutable finalized account is authoritative for payable awards.
      // Local invite history is useful for UI analytics, but can be missing,
      // backdated by a lagging RPC, or lost during index replay.
      const referrer = chainBinding && proof.placementSlot >= BigInt(campaign.starts_at_slot) &&
        chainBinding?.network === this.network && chainBinding.programId === campaign.player_program_id &&
        chainBinding.owner === proof.owner && chainBinding.referrer !== proof.owner &&
        chainBinding.boundSlot < proof.placementSlot
        ? requireAddress(chainBinding.referrer, "referrer") : null;
      this.store.db.prepare("INSERT INTO referral_volume_settlements VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)")
        .run(id, proof.betAddress, proof.owner, referrer, epochIndex.toString(),
          proof.stakeLamports.toString(), proof.payoutLamports.toString(),
          proof.placementSlot.toString(), proof.settlementSlot.toString(),
          placementSignature, proof.placementInstructionIndex, settlementSignature, proof.settlementInstructionIndex);
      return settlementFromRow(this.store.db.prepare("SELECT * FROM referral_volume_settlements WHERE bet_address = ?")
        .get(proof.betAddress) as unknown as SettlementRow);
    });
  }

  /** This remains blocked by the production adapter until a durable finalized indexer proves full coverage. */
  async closeEpoch(id: string, epochIndex: bigint): Promise<{
    settledBets: number; eligibleVolumeLamports: bigint; collectedFeesLamports: bigint;
    earnedFeesLamports: bigint; poolLamports: bigint; awardedLamports: bigint;
  }> {
    requireU64(epochIndex, "epoch index", false);
    const policy = this.getPolicy(id);
    const start = policy.startsAtSlot + epochIndex * policy.epochLengthSlots;
    const end = start + policy.epochLengthSlots - 1n;
    if (end > U64_MAX) throw new CampaignError("epoch slot overflow");
    const complete = await this.verifier.verifyEpochComplete(start, end);
    if (!complete || complete.network !== this.network || complete.programId !== policy.playerProgramId ||
        complete.startSlot !== start || complete.endSlot !== end || complete.finalizedThroughSlot <= end ||
        !/^[0-9a-f]{64}$/.test(complete.evidenceDigest)) {
      throw new CampaignError("complete finalized epoch index proof is unavailable");
    }
    const secured = await this.securedAvailable(id);
    if (!secured) throw new CampaignError("active, funded referral escrow proof required before epoch closure");
    // Replaying the same finalized block range is idempotent. A process can
    // restart between receipts and close the epoch on its next attempt.
    for (const signature of complete.feeCollectionSignatures ?? []) {
      await this.recordFeeCollection(id, signature);
    }
    for (const pair of complete.settlementProofs ?? []) {
      await this.recordSettlement(id, pair.placementSignature, pair.settlementSignature, pair.betAddress);
    }
    return this.atomic(() => {
      this.campaign(id);
      const prior = this.store.db.prepare("SELECT 1 FROM referral_volume_epochs WHERE campaign_id = ? AND epoch_index = ?")
        .get(id, epochIndex.toString());
      if (prior) throw new CampaignError("epoch is already closed");
      // Close in chain order. Otherwise a later epoch can reserve an earlier
      // epoch's funding and make the earlier pool depend on operator timing.
      if (epochIndex > 0n) {
        const previous = this.store.db.prepare("SELECT 1 FROM referral_volume_epochs WHERE campaign_id = ? AND epoch_index = ?")
          .get(id, (epochIndex - 1n).toString());
        if (!previous) throw new CampaignError("epochs must close in order");
      }
      const rows = this.store.db.prepare("SELECT * FROM referral_volume_settlements WHERE campaign_id = ? AND epoch_index = ?")
        .all(id, epochIndex.toString()) as unknown as SettlementRow[];
      const observed = rows.map((row) => row.bet_address).sort();
      const verified = complete.betAddresses.map((address) => requireAddress(address, "indexed bet address")).sort();
      if (new Set(verified).size !== verified.length || observed.length !== verified.length ||
          observed.some((address, index) => address !== verified[index])) {
        throw new CampaignError("epoch index does not reconcile with finalized settlement ledger");
      }
      const feeRows = this.store.db.prepare("SELECT signature,instruction_index,amount_lamports,slot " +
        "FROM referral_volume_fee_collections WHERE campaign_id = ?")
        .all(id) as Array<{ signature: string; instruction_index: number; amount_lamports: string; slot: string }>;
      const epochFees = feeRows.filter((row) => BigInt(row.slot) >= start && BigInt(row.slot) <= end);
      const observedFees = epochFees.map((row) => row.signature + ":" + row.instruction_index).sort();
      const verifiedFees = complete.feeCollectionKeys.map((key) => {
        const parts = /^([1-9A-HJ-NP-Za-km-z]{64,88}):([0-9]{1,5})$/.exec(key);
        if (!parts || Number(parts[2]) > 65_535 || String(Number(parts[2])) !== parts[2]) {
          throw new CampaignError("invalid indexed fee collection key");
        }
        return key;
      }).sort();
      if (new Set(verifiedFees).size !== verifiedFees.length || observedFees.length !== verifiedFees.length ||
          observedFees.some((key, index) => key !== verifiedFees[index])) {
        throw new CampaignError("epoch index does not reconcile with finalized fee collection ledger");
      }
      const collectedFees = epochFees.reduce((sum, row) => sum + BigInt(row.amount_lamports), 0n);
      const earnedFees = earnedFeesForSettlements(rows, protocolFeeBps(secured.escrow.protocolFeeBps));
      const eligible = rows.filter((row) => row.referrer !== null);
      const volume = eligible.reduce((sum, row) => sum + BigInt(row.stake_lamports), 0n);
      const budget = this.budget(id);
      const fundingRows = this.store.db.prepare("SELECT amount_lamports,slot FROM referral_volume_funding WHERE campaign_id = ?")
        .all(id) as Array<{ amount_lamports: string; slot: string }>;
      const fundedAtEnd = fundingRows.reduce((sum, row) =>
        BigInt(row.slot) <= end ? sum + BigInt(row.amount_lamports) : sum, 0n);
      // Surplus withdrawals have a finalized cumulative on-chain counter but
      // no indexed historical slot yet. Debit all withdrawals observed now,
      // including any after this epoch, to avoid backdating later re-funding.
      const remainingAtEnd = fundedAtEnd > secured.escrow.totalWithdrawnLamports +
        budget.reservedLamports + budget.paidLamports
        ? fundedAtEnd - secured.escrow.totalWithdrawnLamports -
          budget.reservedLamports - budget.paidLamports : 0n;
      const pool = [
        volume * BigInt(policy.volumeCommissionBps) / BPS,
        collectedFees * BigInt(policy.feeAllocationBps) / BPS,
        earnedFees * BigInt(policy.feeAllocationBps) / BPS,
        remainingAtEnd, secured.available, policy.maxEpochAwardLamports,
      ].reduce((minimum, amount) => amount < minimum ? amount : minimum);
      const byOwner = new Map<string, { referrer: string; volume: bigint }>();
      for (const row of eligible) {
        const owner = byOwner.get(row.owner);
        if (owner && owner.referrer !== row.referrer) throw new CampaignError("referral binding changed during epoch");
        byOwner.set(row.owner, { referrer: row.referrer!, volume: (owner?.volume ?? 0n) + BigInt(row.stake_lamports) });
      }
      let awarded = 0n;
      for (const [owner, entry] of [...byOwner].sort(([a], [b]) => a.localeCompare(b))) {
        const raw = volume > 0n ? pool * entry.volume / volume : 0n;
        const historic = this.store.db.prepare("SELECT award_lamports FROM referral_volume_awards " +
          "WHERE campaign_id = ? AND owner = ? AND status <> 'rejected'").all(id, owner) as
          Array<{ award_lamports: string }>;
        const spent = historic.reduce((sum, row) => sum + BigInt(row.award_lamports), 0n);
        const remaining = policy.perPlayerCapLamports > spent ? policy.perPlayerCapLamports - spent : 0n;
        const award = raw < remaining ? raw : remaining;
        if (award < policy.minAwardLamports) continue;
        this.store.db.prepare("INSERT INTO referral_volume_awards " +
          "(campaign_id,epoch_index,owner,referrer,settled_volume_lamports,award_lamports,status) " +
          "VALUES (?,?,?,?,?,?,'pending')").run(id, epochIndex.toString(), owner, entry.referrer,
          entry.volume.toString(), award.toString());
        awarded += award;
      }
      this.store.db.prepare("INSERT INTO referral_volume_epochs " +
        "(campaign_id,epoch_index,start_slot,end_slot,evidence_digest,settled_bets," +
        "eligible_volume,collected_fees,earned_fees,pool_lamports,closed_at) " +
        "VALUES (?,?,?,?,?,?,?,?,?,?,?)")
        .run(id, epochIndex.toString(), start.toString(), end.toString(), complete.evidenceDigest,
          rows.length, volume.toString(), collectedFees.toString(), earnedFees.toString(),
          pool.toString(), Date.now());
      return { settledBets: rows.length, eligibleVolumeLamports: volume,
        collectedFeesLamports: collectedFees, earnedFeesLamports: earnedFees,
        poolLamports: pool, awardedLamports: awarded };
    });
  }

  getAward(id: string, epochIndex: bigint, owner: string): CampaignAward | null {
    requireU64(epochIndex, "epoch index", false);
    requireAddress(owner, "player owner");
    const row = this.store.db.prepare("SELECT * FROM referral_volume_awards " +
      "WHERE campaign_id = ? AND epoch_index = ? AND owner = ?").get(id, epochIndex.toString(), owner) as AwardRow | undefined;
    return row ? awardFromRow(row) : null;
  }

  /** Recheck the closed candidate against a fresh, independent finalized epoch replay
   * before recording a human review. A review does not reserve SOL on-chain. */
  private async verifyReviewCandidate(id: string, epochIndex: bigint, owner: string): Promise<void> {
    const policy = this.getPolicy(id);
    const epoch = this.store.db.prepare("SELECT * FROM referral_volume_epochs WHERE campaign_id = ? AND epoch_index = ?")
      .get(id, epochIndex.toString()) as { start_slot: string; end_slot: string; evidence_digest: string;
        eligible_volume: string; collected_fees: string; earned_fees: string;
        pool_lamports: string } | undefined;
    const candidate = this.getAward(id, epochIndex, owner);
    if (!epoch || !candidate) throw new CampaignError("closed award candidate does not exist");
    const start = BigInt(epoch.start_slot);
    const end = BigInt(epoch.end_slot);
    const complete = await this.verifier.verifyEpochComplete(start, end);
    if (!complete || complete.network !== policy.network || complete.programId !== policy.playerProgramId ||
        complete.startSlot !== start || complete.endSlot !== end || complete.finalizedThroughSlot <= end ||
        complete.evidenceDigest !== epoch.evidence_digest || !complete.settlementProofs) {
      throw new CampaignError("independent finalized epoch review proof is unavailable");
    }
    const settlements = this.store.db.prepare("SELECT * FROM referral_volume_settlements WHERE campaign_id = ? AND epoch_index = ?")
      .all(id, epochIndex.toString()) as unknown as SettlementRow[];
    const savedByBet = new Map(settlements.map((row) => [row.bet_address, row]));
    const indexedBets = complete.betAddresses.map((address) => requireAddress(address, "indexed bet address")).sort();
    const savedBets = settlements.map((row) => row.bet_address).sort();
    if (indexedBets.length !== savedBets.length ||
        indexedBets.some((address, index) => address !== savedBets[index]) ||
        complete.settlementProofs.length !== settlements.length) {
      throw new CampaignError("review settlement index differs from closed ledger");
    }
    const seenBets = new Set<string>();
    const escrow = await this.escrowState(id);
    if (!escrow) throw new CampaignError("verified campaign escrow is unavailable for review");
    const feeBps = protocolFeeBps(escrow.protocolFeeBps);
    let eligibleVolume = 0n;
    let ownerVolume = 0n;
    let earnedFees = 0n;
    for (const pair of complete.settlementProofs) {
      const saved = pair.betAddress && savedByBet.get(pair.betAddress);
      const wager = await this.verifier.verifySettledWager(pair.placementSignature,
        pair.settlementSignature, pair.betAddress);
      if (!saved || !wager || seenBets.has(saved.bet_address) ||
          wager.network !== policy.network || wager.programId !== policy.playerProgramId ||
          wager.betAddress !== saved.bet_address || wager.owner !== saved.owner ||
          wager.placementSignature !== saved.placement_signature ||
          wager.placementInstructionIndex !== saved.placement_instruction_index ||
          wager.settlementSignature !== saved.settlement_signature ||
          wager.settlementInstructionIndex !== saved.settlement_instruction_index ||
          wager.placementSlot !== BigInt(saved.placement_slot) ||
          wager.settlementSlot !== BigInt(saved.settlement_slot) ||
          wager.settlementSlot < start || wager.settlementSlot > end ||
          wager.stakeLamports !== BigInt(saved.stake_lamports) ||
          wager.payoutLamports !== BigInt(saved.payout_lamports)) {
        throw new CampaignError("review settlement differs from finalized chain proof");
      }
      seenBets.add(saved.bet_address);
      if (wager.payoutLamports === 0n) earnedFees += wager.stakeLamports * feeBps / BPS;
      const binding = await this.verifier.verifyReferralBinding(wager.owner);
      const referrer = binding && binding.network === policy.network &&
        binding.programId === policy.playerProgramId && binding.owner === wager.owner &&
        binding.referrer !== wager.owner && wager.placementSlot >= policy.startsAtSlot &&
        binding.boundSlot < wager.placementSlot ? binding.referrer : null;
      if (saved.referrer !== referrer) throw new CampaignError("review attribution differs from on-chain binding");
      if (referrer) {
        eligibleVolume += wager.stakeLamports;
        if (wager.owner === owner) {
          if (referrer !== candidate.referrer) throw new CampaignError("review candidate referrer differs from binding");
          ownerVolume += wager.stakeLamports;
        }
      }
    }
    const feeRows = (this.store.db.prepare("SELECT signature,instruction_index,amount_lamports,slot " +
      "FROM referral_volume_fee_collections WHERE campaign_id = ?").all(id) as Array<{
        signature: string; instruction_index: number; amount_lamports: string; slot: string;
      }>).filter((row) => BigInt(row.slot) >= start && BigInt(row.slot) <= end);
    const feeKeys = feeRows.map((row) => row.signature + ":" + row.instruction_index).sort();
    const indexedFees = [...complete.feeCollectionKeys].sort();
    if (feeKeys.length !== indexedFees.length || feeKeys.some((key, index) => key !== indexedFees[index])) {
      throw new CampaignError("review fee index differs from closed ledger");
    }
    for (const saved of feeRows) {
      const proofs = this.verifier.verifyFeeCollections
        ? await this.verifier.verifyFeeCollections(saved.signature)
        : [await this.verifier.verifyFeeCollection(saved.signature)].filter((proof): proof is VerifiedFeeCollection => !!proof);
      const proof = proofs.find((item) => item.instructionIndex === saved.instruction_index);
      if (!proof || proof.network !== policy.network || proof.programId !== policy.playerProgramId ||
          proof.vaultAddress !== policy.houseVaultAddress ||
          proof.feeRecipientAddress !== policy.promotionFunderAddress ||
          proof.slot !== BigInt(saved.slot) || proof.amountLamports !== BigInt(saved.amount_lamports)) {
        throw new CampaignError("review fee receipt differs from finalized chain proof");
      }
    }
    const collectedFees = feeRows.reduce((sum, row) => sum + BigInt(row.amount_lamports), 0n);
    requireU64(earnedFees, "epoch earned protocol fees", false);
    const proportionalCeiling = eligibleVolume > 0n
      ? BigInt(epoch.pool_lamports) * ownerVolume / eligibleVolume : 0n;
    if (eligibleVolume !== BigInt(epoch.eligible_volume) || collectedFees !== BigInt(epoch.collected_fees) ||
        earnedFees !== BigInt(epoch.earned_fees) ||
        BigInt(epoch.pool_lamports) > earnedFees * BigInt(policy.feeAllocationBps) / BPS ||
        ownerVolume === 0n || ownerVolume !== candidate.settledVolumeLamports ||
        candidate.awardLamports > proportionalCeiling) {
      throw new CampaignError("review candidate does not reconcile with finalized epoch totals");
    }
  }

  async reviewAward(id: string, epochIndex: bigint, owner: string,
    decision: "review" | "approve" | "reject", reviewer: string): Promise<CampaignAward> {
    if (!reviewer || reviewer.length > 100) throw new CampaignError("reviewer identity required");
    if (decision === "review") await this.verifyReviewCandidate(id, epochIndex, owner);
    const approved = await this.verifier.verifyApprovedAward(epochIndex, owner);
    return this.atomic(() => {
      const current = this.getAward(id, epochIndex, owner);
      if (!current) throw new CampaignError("award does not exist");
      if (current.status === "paid") throw new CampaignError("paid award cannot be changed");
      const review = this.store.db.prepare("SELECT reviewer,reviewed_at FROM referral_volume_awards " +
        "WHERE campaign_id = ? AND epoch_index = ? AND owner = ?")
        .get(id, epochIndex.toString(), owner) as { reviewer: string | null; reviewed_at: number | null };
      if (decision === "review") {
        if (approved) throw new CampaignError("on-chain reserved award must be reconciled, not reviewed again");
        if (current.status !== "pending") throw new CampaignError("only pending awards can be reviewed");
        if (review.reviewer || review.reviewed_at) throw new CampaignError("award has already been reviewed");
        this.store.db.prepare("UPDATE referral_volume_awards SET reviewer = ?, reviewed_at = ? " +
          "WHERE campaign_id = ? AND epoch_index = ? AND owner = ?")
          .run(reviewer, Date.now(), id, epochIndex.toString(), owner);
        return this.getAward(id, epochIndex, owner)!;
      }
      if (decision === "reject" && approved) {
        throw new CampaignError("reserved on-chain award cannot be rejected locally");
      }
      if (decision === "approve" && (!review.reviewer || !review.reviewed_at || review.reviewer !== reviewer)) {
        throw new CampaignError("award requires a matching prior independent review");
      }
      if (decision === "approve" && (!approved || approved.network !== this.network ||
          approved.programId !== this.getPolicy(id).playerProgramId || approved.campaignId !== id ||
          approved.epochIndex !== epochIndex || approved.owner !== owner ||
          approved.referrer !== current.referrer ||
          approved.settledVolumeLamports !== current.settledVolumeLamports ||
          approved.amountLamports !== current.awardLamports)) {
        throw new CampaignError("on-chain reserved award does not match reviewed candidate");
      }
      const target = decision === "approve" ? "approved" : "rejected";
      if (current.status === target) return current;
      if (current.status !== "pending") throw new CampaignError("review decision is final");
      if (decision === "approve") {
        this.store.db.prepare("UPDATE referral_volume_awards SET status = 'approved' " +
          "WHERE campaign_id = ? AND epoch_index = ? AND owner = ?")
          .run(id, epochIndex.toString(), owner);
      } else {
        this.store.db.prepare("UPDATE referral_volume_awards SET status = 'rejected', reviewer = ?, reviewed_at = ? " +
          "WHERE campaign_id = ? AND epoch_index = ? AND owner = ?")
          .run(reviewer, Date.now(), id, epochIndex.toString(), owner);
      }
      return this.getAward(id, epochIndex, owner)!;
    });
  }

  async recordPayout(id: string, epochIndex: bigint, owner: string, signature: string): Promise<CampaignAward> {
    requireSignature(signature);
    const proofs = this.verifier.verifyCampaignPayouts
      ? await this.verifier.verifyCampaignPayouts(signature)
      : [await this.verifier.verifyCampaignPayout(signature)].filter((proof): proof is VerifiedCampaignPayout => !!proof);
    const proof = proofs.find((candidate) => candidate.awardReference === id + ":" + epochIndex.toString() + ":" + owner);
    if (!proof || proof.signature !== signature) throw new CampaignError("campaign payout was not chain verified");
    requireIndex(proof.instructionIndex);
    requireU64(proof.amountLamports, "payout amount");
    return this.atomic(() => {
      const campaign = this.campaign(id);
      const award = this.getAward(id, epochIndex, owner);
      if (!award) throw new CampaignError("award does not exist");
      if (award.status === "paid") {
        if (award.payoutSignature !== signature) throw new CampaignError("award already paid by another transaction");
        return award;
      }
      if (award.status !== "approved") throw new CampaignError("award is not approved");
      if (proof.network !== this.network || proof.source !== campaign.promotion_treasury ||
          proof.destination !== award.referrer || proof.amountLamports !== award.awardLamports ||
          proof.awardReference !== id + ":" + epochIndex.toString() + ":" + owner) {
        throw new CampaignError("payout proof does not match approved award");
      }
      this.store.db.prepare("UPDATE referral_volume_awards SET status = 'paid', payout_signature = ?, " +
        "payout_instruction_index = ?, paid_at = ? WHERE campaign_id = ? AND epoch_index = ? AND owner = ?")
        .run(signature, proof.instructionIndex, Date.now(), id, epochIndex.toString(), owner);
      return this.getAward(id, epochIndex, owner)!;
    });
  }

  budget(id: string): { fundedLamports: bigint; reservedLamports: bigint; paidLamports: bigint; availableLamports: bigint } {
    const campaign = this.campaign(id);
    const rows = this.store.db.prepare("SELECT status,award_lamports FROM referral_volume_awards WHERE campaign_id = ?")
      .all(id) as Array<{ status: AwardStatus; award_lamports: string }>;
    const paid = rows.filter((row) => row.status === "paid").reduce((sum, row) => sum + BigInt(row.award_lamports), 0n);
    const reserved = rows.filter((row) => row.status === "pending" || row.status === "approved")
      .reduce((sum, row) => sum + BigInt(row.award_lamports), 0n);
    const funded = BigInt(campaign.funded);
    if (reserved + paid > funded) throw new CampaignError("campaign budget invariant broken");
    return { fundedLamports: funded, reservedLamports: reserved, paidLamports: paid,
      availableLamports: funded - reserved - paid };
  }
}
