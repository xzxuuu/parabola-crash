/** Separate V4 Devnet rehearsal entry point. It is intentionally absent from
 * package scripts: a coordinated deployment, review, and sponsor close worker
 * are still release gates. The live V2 main.ts remains the default process. */
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { Connection } from "@solana/web3.js";
import { OnchainBankrollMetrics } from "./bankroll.ts";
import { DEVNET_GENESIS_HASH, DEVNET_PROGRAM_ID } from "./cluster.ts";
import { DEFAULT_SETTINGS } from "./controller.ts";
import { boundedRpcFetchMiddleware, loadOperator,
  SolanaGateway } from "./solana.ts";
import { EngineStore, parseEncryptionKey } from "./store.ts";
import { OperatorLeaseHeartbeat } from "./operator-lease-heartbeat.ts";
import { ReferralService, verifiedReferralNetwork } from "./referrals.ts";
import { attachSourceOnlyV4ControllerApi,
  createSourceOnlyV4CutoverRuntime } from "./v4-cutover-runtime.ts";
import { assertExistingV4SponsorJournal, loadV4EngineConfig }
  from "./v4-engine-config.ts";
import { assertV4PilotBettingLead } from "./v4-betting-timing.ts";
import { V4_PILOT_ENGINE_LEAD_SLOTS, V4_BET_CLICK_LEAD_SLOTS }
  from "../../../packages/fairness/src/index.ts";

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}
function integer(name: string, fallback: number, minimum: number, maximum: number): number {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new Error(`${name} is outside bounds`);
  }
  return value;
}
function flag(name: string, fallback: "0" | "1"): boolean {
  const value = process.env[name] ?? fallback;
  if (value !== "0" && value !== "1") throw new Error(`${name} must be 0 or 1`);
  return value === "1";
}
function diagnostic(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return raw.replace(/https?:\/\/[^\s"']+/g, "[RPC endpoint]");
}

async function main() {
  // Validate the pilot timing before opening the database or sponsor journal.
  const leadSlots = assertV4PilotBettingLead(integer("ENGINE_LEAD_SLOTS",
    V4_PILOT_ENGINE_LEAD_SLOTS, 10, 140));
  const databasePath = resolve(process.env.ENGINE_DB_PATH ?? "./data/engine.sqlite");
  const encryptionKey = parseEncryptionKey(process.env.ENGINE_SEED_KEY_HEX);
  let store: EngineStore;
  try { store = new EngineStore(databasePath, encryptionKey); }
  finally {
    encryptionKey.fill(0);
    delete process.env.ENGINE_SEED_KEY_HEX;
  }
  const holder = randomUUID();
  let leaseHeld = false;
  let runtime: Awaited<ReturnType<typeof createSourceOnlyV4CutoverRuntime>> | null = null;
  let attached: ReturnType<typeof attachSourceOnlyV4ControllerApi> | null = null;
  let leaseHeartbeat: OperatorLeaseHeartbeat | null = null;
  let serving = false;
  let shutdownPromise: Promise<void> | null = null;
  const shutdown = (): Promise<void> => {
    if (shutdownPromise) return shutdownPromise;
    shutdownPromise = (async () => {
      leaseHeartbeat?.stop();
      let firstError: unknown = null;
      try {
        if (attached) await attached.shutdown();
        else await runtime?.shutdown();
      } catch (error) { firstError = error; }
      try { if (leaseHeld) store.releaseLease("operator", holder); }
      catch (error) { firstError ??= error; }
      try { store.close(); } catch (error) { firstError ??= error; }
      if (firstError) throw firstError;
    })();
    return shutdownPromise;
  };

  try {
    if (!store.getChain()) {
      throw new Error("seed chain must be provisioned before V4 engine startup");
    }
    store.assertRequiredSeedAvailable();
    store.acquireLease("operator", holder, 10_000);
    leaseHeld = true;
    leaseHeartbeat = new OperatorLeaseHeartbeat(store, holder, (error) => {
      process.stderr.write(`V4 engine lease lost: ${diagnostic(error)}\n`);
      if (serving) void shutdown().then(() => process.exit(1),
        () => process.exit(1));
    });
    leaseHeartbeat.start();
    const config = loadV4EngineConfig(resolve(required("ENGINE_V4_CONFIG_PATH")));
    if (resolve(config.journalPath) === databasePath) {
      throw new Error("V4 sponsor journal must differ from the operator engine store");
    }
    assertExistingV4SponsorJournal(config.journalPath);
    const operatorKeyPath = resolve(required("ENGINE_OPERATOR_KEYPAIR"));
    const rpcUrl = required("ENGINE_RPC_URL");
    const auditUrl = required("ENGINE_V4_AUDIT_RPC_URL");
    const gateway = new SolanaGateway(rpcUrl, operatorKeyPath,
      DEVNET_PROGRAM_ID, integer("ENGINE_PRIORITY_FEE_MICROLAMPORTS", 0,
        0, 1_000_000));
    const audit = new Connection(auditUrl, {
      commitment: "finalized", disableRetryOnRateLimit: true,
      fetchMiddleware: boundedRpcFetchMiddleware(),
    });
    const operator = loadOperator(operatorKeyPath);
    runtime = await createSourceOnlyV4CutoverRuntime({
      ...config, providers: [gateway.connection, audit],
      archivalProviders: [gateway.connection, audit], store, operator,
      expectedOperatorAddress: gateway.operatorAddress,
      assertLease: () => leaseHeartbeat?.held() === true,
    });
    if (runtime.genesisHash !== DEVNET_GENESIS_HASH ||
        runtime.programId !== DEVNET_PROGRAM_ID) {
      throw new Error("V4 candidate runtime identity differs from Devnet");
    }
    const origins = (process.env.ENGINE_ALLOWED_ORIGINS ?? "http://localhost:3000")
      .split(",").map((origin) => origin.trim()).filter(Boolean);
    const pauseMs = integer("ENGINE_INTER_ROUND_PAUSE_MS",
      DEFAULT_SETTINGS.interRoundPauseMs, 0, 60_000);
    const noViewerPause = process.env.ENGINE_NO_VIEWER_INTER_ROUND_PAUSE_MS === undefined
      ? null : integer("ENGINE_NO_VIEWER_INTER_ROUND_PAUSE_MS", pauseMs,
        pauseMs, 3_600_000);
    attached = attachSourceOnlyV4ControllerApi({
      runtime, store, gateway, allowedOrigins: origins,
      paidPlacementEnabled: flag("ENGINE_V4_PAID_PLACEMENT_ENABLED", "0"),
      referrals: new ReferralService(store, gateway.connection,
        gateway.programId, gateway.vaultAddress,
        verifiedReferralNetwork(rpcUrl, runtime.genesisHash)),
      bankroll: new OnchainBankrollMetrics(gateway.connection,
        gateway.programId, gateway.vaultAddress, store),
      settings: {
        leadSlots,
        durationSlots: integer("ENGINE_DURATION_SLOTS",
          DEFAULT_SETTINGS.durationSlots, 10, 300),
        pollMs: integer("ENGINE_POLL_MS", DEFAULT_SETTINGS.pollMs, 100, 10_000),
        interRoundPauseMs: pauseMs,
        noViewerInterRoundPauseMs: noViewerPause,
        requireViewerToOpenRound: flag("ENGINE_REQUIRE_VIEWER_TO_OPEN_ROUND", "1"),
        maxRoundOpensPer24h: integer("ENGINE_MAX_ROUND_OPENS_24H",
          DEFAULT_SETTINGS.maxRoundOpensPer24h, 1, 100_000),
        ...(process.env.ENGINE_MAX_ROUND_OPEN_ATTEMPTS_PER_RUN === undefined ? {} : {
          maxRoundOpenAttemptsPerRun: integer("ENGINE_MAX_ROUND_OPEN_ATTEMPTS_PER_RUN", 1, 1, 100_000),
        }),
        emptyRoundPauseMs: integer("ENGINE_EMPTY_ROUND_PAUSE_MS",
          DEFAULT_SETTINGS.emptyRoundPauseMs, 0, 86_400_000),
      },
    });
    if (!leaseHeartbeat.held()) throw new Error("V4 operator lease was lost before HTTP bind");
    await attached.api.listen(process.env.ENGINE_HOST ?? "127.0.0.1",
      integer("ENGINE_PORT", 8787, 1, 65535));
    if (!leaseHeartbeat.held()) throw new Error("V4 operator lease was lost during HTTP bind");
    attached.controller.start();
    serving = true;
    process.stdout.write(JSON.stringify({ event: "v4_candidate_engine_started",
      address: attached.api.address(), programId: runtime.programId,
      operator: runtime.operatorAddress, sponsor: config.sponsor,
      leadSlots, browserBetClickLeadSlots: V4_BET_CLICK_LEAD_SLOTS.toString(),
      roundOpenAttemptLimit: process.env.ENGINE_MAX_ROUND_OPEN_ATTEMPTS_PER_RUN === undefined
        ? null : Number(process.env.ENGINE_MAX_ROUND_OPEN_ATTEMPTS_PER_RUN),
      placementAdmissionOpen: runtime.admissionOpen() }) + "\n");
    const signal = () => void shutdown().then(() => process.exit(0),
      () => process.exit(1));
    process.once("SIGTERM", signal);
    process.once("SIGINT", signal);
  } catch (error) {
    await shutdown().catch(() => {});
    throw error;
  }
}

main().catch((error) => {
  process.stderr.write(`V4 candidate engine startup failed: ${diagnostic(error)}\n`);
  process.exitCode = 1;
});
