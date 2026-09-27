import { resolve } from "node:path";
import { Connection, PublicKey } from "@solana/web3.js";
import { DEVNET_PROGRAM_ID, verifiedEngineCluster } from "../src/cluster.ts";
import { SolanaReferralCampaignVerifier, assertIndependentReferralRpc } from "../src/referral-campaign-chain.ts";
import { DurableReferralPlacementIndex } from "../src/referral-placement-index.ts";
import { referralIndexConfig } from "../src/referral-index-config.ts";
import { assertV3CampaignCommandAllowed } from "../src/referral-pilot-guard.ts";
import {
  ReferralCampaignService, campaignIdHash, campaignPolicyHash,
  type CampaignPolicy, type CampaignProofVerifier,
} from "../src/referral-campaign.ts";
import { EngineStore, parseEncryptionKey } from "../src/store.ts";
import { verifyStartupProgramData } from "../src/programdata-guard.ts";
import { assertReferralV3ProofReady, referralProofIdlBytes } from "../src/referral-proof-guard.ts";

const NO_PROOF: CampaignProofVerifier = {
  verifySettledWager: async () => null,
  verifyReferralBinding: async () => null,
  verifyCampaignEscrow: async () => null,
  verifyPublishedEpoch: async () => null,
  verifyApprovedAward: async () => null,
  verifyFeeCollection: async () => null,
  verifyEpochComplete: async () => null,
  verifyCampaignFunding: async () => null,
  verifyCampaignPayout: async () => null,
};

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(name + " is required");
  return value;
}

function bigint(value: string | undefined, label: string): bigint {
  if (!value || !/^(0|[1-9][0-9]*)$/.test(value)) throw new Error(label + " must be an unsigned decimal integer");
  return BigInt(value);
}

function bps(value: string | undefined, label: string): number {
  const parsed = Number(value);
  if (!value || !/^[1-9][0-9]*$/.test(value) || !Number.isSafeInteger(parsed)) {
    throw new Error(label + " must be a positive basis-point integer");
  }
  return parsed;
}

function output(value: unknown): void {
  process.stdout.write(JSON.stringify(value, (_key, entry) => typeof entry === "bigint" ? entry.toString() : entry, 2) + "\n");
}

function usage(): never {
  throw new Error("usage:\n" +
    "  create ID ESCROW_PDA FEE_RECIPIENT START_SLOT EPOCH_SLOTS VOLUME_BPS FEE_ALLOC_BPS PLAYER_CAP MIN_AWARD EPOCH_CAP BUDGET_CAP\n" +
    "  status ID | enable ID | disable ID\n" +
    "  index-catchup ID [FINALIZED_END_SLOT] (advances at most 2,000 slots per run)\n" +
    "  record-funding ID FINALIZED_FUND_ESCROW_SIGNATURE\n" +
    "  record-fee-collection ID FINALIZED_COLLECT_FEES_SIGNATURE\n" +
    "  record-settlement ID FINALIZED_PLACEMENT_SIGNATURE FINALIZED_SETTLEMENT_SIGNATURE [BET_PDA]\n" +
    "  close-epoch ID EPOCH_INDEX (requires ENGINE_REFERRAL_AUDIT_RPC_URL for independent finalized block replay)\n" +
    "  award ID EPOCH_INDEX OWNER | review ID EPOCH_INDEX OWNER REVIEWER\n" +
    "  approve ID EPOCH_INDEX OWNER REVIEWER | reject ID EPOCH_INDEX OWNER REVIEWER\n" +
    "  record-payout ID EPOCH_INDEX OWNER FINALIZED_CLAIM_SIGNATURE\n" +
    "All commands are local accounting operations. This CLI never signs or sends SOL.");
}

async function main(): Promise<void> {
  const [action, ...args] = process.argv.slice(2);
  if (!action) usage();
  const rpcUrl = required("ENGINE_RPC_URL");
  const programId = process.env.ENGINE_PROGRAM_ID ?? DEVNET_PROGRAM_ID;
  const connection = new Connection(rpcUrl, { commitment: "finalized" });
  let genesis: string;
  try { genesis = await connection.getGenesisHash(); }
  catch { throw new Error("primary referral RPC genesis is unavailable"); }
  const network = verifiedEngineCluster(rpcUrl, programId, genesis);
  assertV3CampaignCommandAllowed(network, action);
  const auditUrl = process.env.ENGINE_REFERRAL_AUDIT_RPC_URL;
  if (auditUrl) assertIndependentReferralRpc(rpcUrl, auditUrl, network);
  const auditConnection = auditUrl ? new Connection(auditUrl, { commitment: "finalized" }) : null;
  if (auditConnection) {
    let auditGenesis: string;
    try { auditGenesis = await auditConnection.getGenesisHash(); }
    catch { throw new Error("independent referral RPC genesis is unavailable"); }
    if (auditGenesis !== genesis) throw new Error("independent referral RPC genesis differs from primary");
  }
  const verifiedProgramData = await verifyStartupProgramData(connection, new PublicKey(programId), network,
    process.env.ENGINE_PROGRAMDATA_SHA256);
  if (auditConnection) await verifyStartupProgramData(auditConnection, new PublicKey(programId), network,
    process.env.ENGINE_PROGRAMDATA_SHA256);
  const key = parseEncryptionKey(required("ENGINE_SEED_KEY_HEX"));
  let store: EngineStore;
  try { store = new EngineStore(resolve(required("ENGINE_DB_PATH")), key); }
  finally { key.fill(0); }
  try {
    const bootstrap = new ReferralCampaignService(store, NO_PROOF, rpcUrl, genesis, network === "localnet");
    if (action === "create") {
      if (args.length !== 11) usage();
      const [id, promotionTreasuryAddress, promotionFunderAddress, start, epoch,
        volume, feeAllocation, playerCap, minAward, epochCap, cap] = args;
      const [vault] = PublicKey.findProgramAddressSync([Buffer.from("vault")], new PublicKey(programId));
      const policy: CampaignPolicy = {
        id, network, playerProgramId: programId, houseVaultAddress: vault.toBase58(),
        promotionTreasuryAddress, promotionFunderAddress,
        startsAtSlot: bigint(start, "start slot"), epochLengthSlots: bigint(epoch, "epoch slots"),
        volumeCommissionBps: bps(volume, "volume bps"), feeAllocationBps: bps(feeAllocation, "fee allocation bps"),
        perPlayerCapLamports: bigint(playerCap, "per-player cap"),
        minAwardLamports: bigint(minAward, "minimum award"),
        maxEpochAwardLamports: bigint(epochCap, "epoch cap"), budgetCapLamports: bigint(cap, "budget cap"),
      };
      bootstrap.createCampaign(policy);
      output({ action, policy, campaignIdHash: campaignIdHash(id).toString("hex"),
        policyHash: campaignPolicyHash(policy).toString("hex"), enabled: false, fundedLamports: "0" });
      return;
    }
    if (args.length < 1) usage();
    const id = args[0];
    const policy = bootstrap.getPolicy(id);
    if (policy.network !== network || policy.playerProgramId !== programId) {
      throw new Error("campaign program or cluster differs from the verified RPC");
    }
    const proofAction = !["status", "disable", "award"].includes(action);
    const proofMode = proofAction || process.env.ENGINE_REFERRAL_CAMPAIGN_IDL_SHA256
      ? assertReferralV3ProofReady(network, verifiedProgramData,
          referralProofIdlBytes(network, process.env.ENGINE_REFERRAL_CAMPAIGN_IDL_PATH),
          process.env.ENGINE_REFERRAL_CAMPAIGN_IDL_SHA256,
          network === "localnet" && process.env.ENGINE_REFERRALS_ALLOW_LOCALNET === "1")
      : "legacy-log";
    let placementIndex: DurableReferralPlacementIndex | null = null;
    if (proofAction) {
      if (!auditConnection) throw new Error("paid referral proof actions require an independent archival audit RPC");
      const config = referralIndexConfig(policy, verifiedProgramData,
        process.env.ENGINE_REFERRAL_INDEX_ACTIVATION_SLOT,
        process.env.ENGINE_REFERRAL_INDEX_LOCALNET_PIN_SHA256);
      placementIndex = new DurableReferralPlacementIndex({
        db: store.db, primary: connection, audit: auditConnection, policy,
        genesisHash: genesis, ...config,
      });
    }
    if (action === "index-catchup") {
      if (args.length !== 1 && args.length !== 2) usage();
      const [primaryHead, auditHead] = await Promise.all([
        connection.getSlot("finalized"), auditConnection!.getSlot("finalized"),
      ]);
      if (!Number.isSafeInteger(primaryHead) || !Number.isSafeInteger(auditHead)) {
        throw new Error("finalized slot is unavailable from an archival RPC");
      }
      const maximum = Math.min(primaryHead, auditHead) - 1;
      const requested = args[1] === undefined ? maximum : Number(bigint(args[1], "end slot"));
      if (!Number.isSafeInteger(requested) || requested > maximum ||
          requested < placementIndex!.status().activationSlot) {
        throw new Error("index catch-up target must be finalized and after activation");
      }
      const complete = await placementIndex!.ensureThrough(requested);
      output({ action, campaignId: id, complete, targetSlot: requested, ...placementIndex!.status() });
      return;
    }
    const verifier = new SolanaReferralCampaignVerifier(connection, policy, auditConnection,
      proofMode, placementIndex);
    const service = new ReferralCampaignService(store, verifier, rpcUrl, genesis, network === "localnet");
    if (action === "enable" || action === "disable") {
      if (args.length !== 1) usage();
      await service.setEnabled(id, action === "enable");
      output({ action, campaignId: id, enabled: action === "enable", budget: service.budget(id) });
    } else if (action === "status") {
      if (args.length !== 1) usage();
      output({ action, policy, campaignIdHash: campaignIdHash(id).toString("hex"),
        policyHash: campaignPolicyHash(policy).toString("hex"),
        enabled: service.isEnabled(id), budget: service.budget(id),
        publicOffer: await service.publicOffer(id) });
    } else if (action === "award") {
      if (args.length !== 3) usage();
      const epochIndex = bigint(args[1], "epoch index");
      const record = service.getAward(id, epochIndex, args[2]);
      const epochBytes = Buffer.alloc(8);
      epochBytes.writeBigUInt64LE(epochIndex);
      const [awardPda] = PublicKey.findProgramAddressSync([
        Buffer.from("referral_award"), new PublicKey(policy.promotionTreasuryAddress).toBuffer(),
        epochBytes, new PublicKey(args[2]).toBuffer(),
      ], new PublicKey(policy.playerProgramId));
      output({ action, award: record,
        awardPda: record ? awardPda.toBase58() : null });
    } else if (action === "record-funding") {
      if (args.length !== 2) usage();
      const fundedLamports = await service.recordFunding(id, args[1]);
      output({ action, campaignId: id, fundedLamports, budget: service.budget(id) });
    } else if (action === "record-fee-collection") {
      if (args.length !== 2) usage();
      const collectedLamports = await service.recordFeeCollection(id, args[1]);
      output({ action, campaignId: id, collectedLamports });
    } else if (action === "record-settlement") {
      if (args.length !== 3 && args.length !== 4) usage();
      const settlement = await service.recordSettlement(id, args[1], args[2], args[3]);
      output({ action, campaignId: id, settlement });
    } else if (action === "close-epoch") {
      if (args.length !== 2) usage();
      const epoch = await service.closeEpoch(id, bigint(args[1], "epoch index"));
      output({ action, campaignId: id, epoch });
    } else if (action === "review" || action === "approve" || action === "reject") {
      if (args.length !== 4) usage();
      const record = await service.reviewAward(id, bigint(args[1], "epoch index"), args[2], action, args[3]);
      output({ action, award: record, budget: service.budget(id) });
    } else if (action === "record-payout") {
      if (args.length !== 4) usage();
      const record = await service.recordPayout(id, bigint(args[1], "epoch index"), args[2], args[3]);
      output({ action, award: record, budget: service.budget(id) });
    } else usage();
  } finally { store.close(); }
}

main().catch((error) => {
  process.stderr.write("referral campaign command failed: " +
    (error instanceof Error ? error.message : String(error)) + "\n");
  process.exitCode = 1;
});
