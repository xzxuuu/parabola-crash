import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { Connection } from "@solana/web3.js";
import { EngineApi } from "./api.ts";
import { OnchainBankrollMetrics } from "./bankroll.ts";
import { verifiedEngineCluster } from "./cluster.ts";
import { EngineController, DEFAULT_SETTINGS } from "./controller.ts";
import { PlayRelay } from "./play-relay.ts";
import { PlayRentKeeper } from "./play-rent-keeper.ts";
import { assertEngineDeploymentMatchesServedAbi,
  verifyStartupProgramData } from "./programdata-guard.ts";
import { assertReferralV3ProofReady, referralProofIdlBytes } from "./referral-proof-guard.ts";
import { SolanaReferralCampaignVerifier, assertIndependentReferralRpc } from "./referral-campaign-chain.ts";
import { ReferralCampaignService } from "./referral-campaign.ts";
import { assertV3PublicReferralAllowed } from "./referral-pilot-guard.ts";
import { referralIndexConfig } from "./referral-index-config.ts";
import { DurableReferralPlacementIndex } from "./referral-placement-index.ts";
import { ReferralService, verifiedReferralNetwork } from "./referrals.ts";
import { SolanaGateway, DEFAULT_PROGRAM_ID, SETTLEMENT_PAYOUT_ARGUMENT, loadOperator } from "./solana.ts";
import { EngineStore, parseEncryptionKey } from "./store.ts";

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}

function integer(name: string, fallback: number, minimum: number, maximum: number): number {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new Error(`${name} must be an integer between ${minimum} and ${maximum}`);
  }
  return value;
}

async function main() {
  const databasePath = resolve(process.env.ENGINE_DB_PATH ?? "./data/engine.sqlite");
  const encryptionKey = parseEncryptionKey(process.env.ENGINE_SEED_KEY_HEX);
  let store: EngineStore;
  try { store = new EngineStore(databasePath, encryptionKey); }
  finally {
    encryptionKey.fill(0);
    delete process.env.ENGINE_SEED_KEY_HEX;
  }
  const leaseHolder = randomUUID();
  let leaseHeld = false;
  let controller: EngineController | null = null;
  let playRentKeeper: PlayRentKeeper | null = null;
  let api: EngineApi | null = null;
  let leaseTimer: NodeJS.Timeout | null = null;
  let shutdownPromise: Promise<void> | null = null;

  const shutdown = (): Promise<void> => {
    if (shutdownPromise) return shutdownPromise;
    shutdownPromise = (async () => {
      if (leaseTimer) clearInterval(leaseTimer);
      controller?.stop();
      let firstError: unknown = null;
      try { await playRentKeeper?.stop(); } catch (error) { firstError = error; }
      try { await controller?.waitForIdle(); } catch (error) { firstError = error; }
      try { await api?.close(); } catch (error) { firstError ??= error; }
      try { if (leaseHeld) store.releaseLease("operator", leaseHolder); } catch (error) { firstError ??= error; }
      try { store.close(); } catch (error) { firstError ??= error; }
      if (firstError) throw firstError;
    })();
    return shutdownPromise;
  };

  try {
    if (!store.getChain()) {
      throw new Error("seed chain is not provisioned; run npm run provision before initializing the vault");
    }
    store.assertRequiredSeedAvailable();
    store.acquireLease("operator", leaseHolder, 10_000);
    leaseHeld = true;
    const rpcUrl = required("ENGINE_RPC_URL");
    const gateway = new SolanaGateway(
      rpcUrl,
      resolve(required("ENGINE_OPERATOR_KEYPAIR")),
      process.env.ENGINE_PROGRAM_ID ?? DEFAULT_PROGRAM_ID,
      integer("ENGINE_PRIORITY_FEE_MICROLAMPORTS", 0, 0, 1_000_000),
    );
    const genesisHash = await gateway.connection.getGenesisHash();
    const network = verifiedEngineCluster(rpcUrl, gateway.programId.toBase58(), genesisHash);
    const verifiedProgramData = await verifyStartupProgramData(
      gateway.connection, gateway.programId, network, process.env.ENGINE_PROGRAMDATA_SHA256,
    );
    if (network === "devnet") {
      assertEngineDeploymentMatchesServedAbi(verifiedProgramData,
        SETTLEMENT_PAYOUT_ARGUMENT);
    }
    const bindingProgramDataPin = process.env.ENGINE_REFERRAL_BINDING_PROGRAMDATA_SHA256;
    if (bindingProgramDataPin && (!/^[0-9a-fA-F]{64}$/.test(bindingProgramDataPin) ||
        bindingProgramDataPin.toLowerCase() !== verifiedProgramData?.programDataSha256 ||
        !verifiedProgramData.reviewedReferralV3Elf)) {
      throw new Error("referral binding requires the reviewed V3 ELF and its verified ProgramData pin");
    }
    const bindingLocalnetFlag = process.env.ENGINE_REFERRAL_BINDING_LOCALNET_ENABLED ?? "0";
    if (bindingLocalnetFlag !== "0" && bindingLocalnetFlag !== "1") {
      throw new Error("ENGINE_REFERRAL_BINDING_LOCALNET_ENABLED must be 0 or 1");
    }
    const referralsFlag = process.env.ENGINE_REFERRALS_ENABLED ?? "0";
    if (referralsFlag !== "0" && referralsFlag !== "1") throw new Error("ENGINE_REFERRALS_ENABLED must be 0 or 1");
    const localnetFlag = process.env.ENGINE_REFERRALS_ALLOW_LOCALNET ?? "0";
    if (localnetFlag !== "0" && localnetFlag !== "1") throw new Error("ENGINE_REFERRALS_ALLOW_LOCALNET must be 0 or 1");
    const referrals = referralsFlag === "1"
      ? new ReferralService(store, gateway.connection, gateway.programId, gateway.vaultAddress,
          verifiedReferralNetwork(rpcUrl, genesisHash, localnetFlag === "1"))
      : null;
    const campaignPublicFlag = process.env.ENGINE_REFERRAL_CAMPAIGN_PUBLIC_ENABLED ?? "0";
    if (campaignPublicFlag !== "0" && campaignPublicFlag !== "1") {
      throw new Error("ENGINE_REFERRAL_CAMPAIGN_PUBLIC_ENABLED must be 0 or 1");
    }
    let referralCampaign: { service: ReferralCampaignService; id: string } | null = null;
    if (campaignPublicFlag === "1") {
      assertV3PublicReferralAllowed(network);
      if (!referrals) throw new Error("public referral campaign requires ENGINE_REFERRALS_ENABLED=1");
      const proofMode = assertReferralV3ProofReady(network, verifiedProgramData,
        referralProofIdlBytes(network, process.env.ENGINE_REFERRAL_CAMPAIGN_IDL_PATH),
        process.env.ENGINE_REFERRAL_CAMPAIGN_IDL_SHA256, localnetFlag === "1");
      if (!SETTLEMENT_PAYOUT_ARGUMENT) {
        throw new Error("public V3 referral campaign requires the engine's checked-payout settlement IDL");
      }
      const auditUrl = required("ENGINE_REFERRAL_AUDIT_RPC_URL");
      assertIndependentReferralRpc(rpcUrl, auditUrl, network);
      let auditConnection: Connection;
      try { auditConnection = new Connection(auditUrl, { commitment: "finalized" }); }
      catch { throw new Error("independent referral RPC is invalid"); }
      let auditGenesis: string;
      try { auditGenesis = await auditConnection.getGenesisHash(); }
      catch { throw new Error("independent referral RPC genesis is unavailable"); }
      if (auditGenesis !== genesisHash ||
          verifiedEngineCluster(auditUrl, gateway.programId.toBase58(), auditGenesis) !== network) {
        throw new Error("independent referral RPC cluster differs from primary");
      }
      await verifyStartupProgramData(auditConnection, gateway.programId, network,
        process.env.ENGINE_PROGRAMDATA_SHA256);
      const id = required("ENGINE_REFERRAL_CAMPAIGN_ID");
      const bootstrap = new ReferralCampaignService(store, {
        verifySettledWager: async () => null,
        verifyReferralBinding: async () => null,
        verifyCampaignEscrow: async () => null,
        verifyPublishedEpoch: async () => null,
        verifyApprovedAward: async () => null,
        verifyFeeCollection: async () => null,
        verifyEpochComplete: async () => null,
        verifyCampaignFunding: async () => null,
        verifyCampaignPayout: async () => null,
      }, rpcUrl, genesisHash, localnetFlag === "1");
      const policy = bootstrap.getPolicy(id);
      if (policy.network !== referrals.network || policy.playerProgramId !== gateway.programId.toBase58() ||
          policy.houseVaultAddress !== gateway.vaultAddress.toBase58() ||
          policy.promotionTreasuryAddress === policy.houseVaultAddress) {
        throw new Error("public referral campaign does not match the verified program, network, or separate treasury");
      }
      const indexConfig = referralIndexConfig(policy, verifiedProgramData,
        process.env.ENGINE_REFERRAL_INDEX_ACTIVATION_SLOT,
        process.env.ENGINE_REFERRAL_INDEX_LOCALNET_PIN_SHA256);
      const placementIndex = new DurableReferralPlacementIndex({
        db: store.db, primary: gateway.connection, audit: auditConnection, policy, genesisHash,
        ...indexConfig,
      });
      const [primaryHead, auditHead] = await Promise.all([
        gateway.connection.getSlot("finalized"), auditConnection.getSlot("finalized"),
      ]);
      if (!Number.isSafeInteger(primaryHead) || !Number.isSafeInteger(auditHead) ||
          Math.min(primaryHead, auditHead) < indexConfig.activationSlot) {
        throw new Error("public referral activation slot is not finalized by both archival RPCs");
      }
      const catchupTarget = Math.min(primaryHead, auditHead) - 1;
      if (catchupTarget >= indexConfig.activationSlot &&
          !await placementIndex.ensureThrough(catchupTarget)) {
        throw new Error("public referral placement index is behind finalized head; run the index catch-up CLI first");
      }
      // Finalized read-only proofs are safe in the public API. All mutation
      // methods remain absent from HTTP routes and belong to the operator CLI.
      const verifier = new SolanaReferralCampaignVerifier(gateway.connection, policy, auditConnection,
        proofMode, placementIndex);
      const service = new ReferralCampaignService(store, verifier, rpcUrl, genesisHash, localnetFlag === "1");
      referralCampaign = { service, id };
    }
    const playFlag = process.env.ENGINE_PLAY_RELAY_ENABLED ?? "0";
    if (playFlag !== "0" && playFlag !== "1") throw new Error("ENGINE_PLAY_RELAY_ENABLED must be 0 or 1");
    const sponsor = playFlag === "1" ? loadOperator(resolve(required("ENGINE_PLAY_SPONSOR_KEYPAIR"))) : null;
    if (sponsor?.publicKey.toBase58() === gateway.operatorAddress) {
      throw new Error("play sponsor keypair must be separate from the engine operator");
    }
    const playRelay = sponsor ? new PlayRelay({
      connection: gateway.connection,
      store,
      programId: gateway.programId,
      vaultAddress: gateway.vaultAddress,
      genesisHash,
      sponsor,
      expectedProgramDataSha256: required("ENGINE_PLAY_PROGRAMDATA_SHA256"),
      playerDailyLamports: integer("ENGINE_PLAY_PLAYER_DAILY_LAMPORTS", 100_000_000, 10_000, 10_000_000_000),
      globalDailyLamports: integer("ENGINE_PLAY_GLOBAL_DAILY_LAMPORTS", 1_000_000_000, 10_000, 10_000_000_000),
      sponsorReserveLamports: integer("ENGINE_PLAY_SPONSOR_RESERVE_LAMPORTS", 100_000_000, 10_000, 10_000_000_000),
    }) : null;
    const rentSweepFlag = process.env.ENGINE_PLAY_RENT_SWEEP_ENABLED ?? "0";
    if (rentSweepFlag !== "0" && rentSweepFlag !== "1") {
      throw new Error("ENGINE_PLAY_RENT_SWEEP_ENABLED must be 0 or 1");
    }
    if (rentSweepFlag === "1") {
      if (!sponsor) throw new Error("PlayBet rent sweep requires ENGINE_PLAY_RELAY_ENABLED=1");
      const playProgramPin = required("ENGINE_PLAY_PROGRAMDATA_SHA256");
      if (network === "devnet" && verifiedProgramData?.programDataSha256 !== playProgramPin.toLowerCase()) {
        throw new Error("PlayBet rent sweep requires the exact verified Play relay ProgramData pin");
      }
      playRentKeeper = new PlayRentKeeper({
        connection: gateway.connection, store, programId: gateway.programId,
        vaultAddress: gateway.vaultAddress, genesisHash, sponsor,
        assertLease: () => store.ownsLease("operator", leaseHolder),
        assertProgram: async () => {
          await verifyStartupProgramData(gateway.connection, gateway.programId, network, playProgramPin);
        },
      });
    }
    const interRoundPauseMs = integer("ENGINE_INTER_ROUND_PAUSE_MS", DEFAULT_SETTINGS.interRoundPauseMs, 0, 60_000);
    const noViewerInterRoundPauseMs = process.env.ENGINE_NO_VIEWER_INTER_ROUND_PAUSE_MS === undefined
      ? null
      : integer("ENGINE_NO_VIEWER_INTER_ROUND_PAUSE_MS", interRoundPauseMs, interRoundPauseMs, 3_600_000);
    const requireViewerFlag = process.env.ENGINE_REQUIRE_VIEWER_TO_OPEN_ROUND ?? "1";
    if (requireViewerFlag !== "0" && requireViewerFlag !== "1") {
      throw new Error("ENGINE_REQUIRE_VIEWER_TO_OPEN_ROUND must be 0 or 1");
    }
    const requireViewerToOpenRound = requireViewerFlag === "1";
    controller = new EngineController(store, gateway, {
      leadSlots: integer("ENGINE_LEAD_SLOTS", DEFAULT_SETTINGS.leadSlots, 10, 140),
      durationSlots: integer("ENGINE_DURATION_SLOTS", DEFAULT_SETTINGS.durationSlots, 10, 300),
      pollMs: integer("ENGINE_POLL_MS", DEFAULT_SETTINGS.pollMs, 100, 10_000),
      interRoundPauseMs,
      noViewerInterRoundPauseMs,
      requireViewerToOpenRound,
      maxRoundOpensPer24h: integer("ENGINE_MAX_ROUND_OPENS_24H", DEFAULT_SETTINGS.maxRoundOpensPer24h, 1, 100_000),
      emptyRoundPauseMs: integer("ENGINE_EMPTY_ROUND_PAUSE_MS", DEFAULT_SETTINGS.emptyRoundPauseMs, 0, 86_400_000),
    });
    controller.setLeaseGuard(() => store.ownsLease("operator", leaseHolder));
    const origins = (process.env.ENGINE_ALLOWED_ORIGINS ?? "http://localhost:3000")
      .split(",").map((origin) => origin.trim()).filter(Boolean);
    api = new EngineApi(store, controller, origins,
      new OnchainBankrollMetrics(gateway.connection, gateway.programId, gateway.vaultAddress, store),
      referrals, playRelay, { programId: gateway.programId.toBase58(), genesisHash }, referralCampaign,
      (network === "devnet" && !!bindingProgramDataPin) ||
        (network === "localnet" && bindingLocalnetFlag === "1"));
    controller.setViewerCountProvider(() => api?.viewerCount() ?? 0);
    if (noViewerInterRoundPauseMs !== null || requireViewerToOpenRound) {
      api.setFirstViewerHandler(() => { void controller?.poll(); });
    }
    controller.setBroadcaster((type, data) => api!.broadcast(type, data));
    await api.listen(process.env.ENGINE_HOST ?? "127.0.0.1", integer("ENGINE_PORT", 8787, 1, 65535));
    controller.start();
    leaseTimer = setInterval(() => {
      try {
        if (!store.renewLease("operator", leaseHolder, 10_000)) {
          throw new Error("operator lease expired or was taken by another process");
        }
      } catch (error) {
        process.stderr.write(`engine lease lost: ${error instanceof Error ? error.message : String(error)}\n`);
        void shutdown().then(() => process.exit(1), (shutdownError) => {
          process.stderr.write(`engine shutdown failed: ${shutdownError instanceof Error ? shutdownError.message : String(shutdownError)}\n`);
          process.exit(1);
        });
      }
    }, 3_000);
    leaseTimer.unref();
    playRentKeeper?.start(integer("ENGINE_PLAY_RENT_SWEEP_INTERVAL_MS", 30_000, 5_000, 3_600_000));
    process.stdout.write(JSON.stringify({
      event: "engine_started",
      address: api.address(),
      vault: gateway.vaultAddress.toBase58(),
      programId: gateway.programId.toBase58(),
      operator: gateway.operatorAddress,
      playRelay: playRelay ? await playRelay.capabilities() : { enabled: false },
      playRentSweep: !!playRentKeeper,
      databasePath,
    }) + "\n");

    const signal = () => void shutdown().then(() => process.exit(0), (error) => {
      process.stderr.write(`engine shutdown failed: ${error instanceof Error ? error.message : String(error)}\n`);
      process.exit(1);
    });
    process.once("SIGTERM", signal);
    process.once("SIGINT", signal);
  } catch (error) {
    await shutdown().catch((cleanupError) => {
      process.stderr.write(`engine startup cleanup failed: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}\n`);
    });
    throw error;
  }
}

main().catch((error) => {
  process.stderr.write(`engine startup failed: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
