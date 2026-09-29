import { PublicKey, type Connection } from "@solana/web3.js";
import { performance } from "node:perf_hooks";
import { DEVNET_GENESIS_HASH } from "./cluster.ts";
import { sampleV4ArchivalHeaderAgreement }
  from "./referral-v4-archival-header.ts";
import { assertIndependentReferralRpc } from "./referral-campaign-chain.ts";
import { verifySourceOnlyV4DeploymentPair }
  from "./referral-v4-deployment-gate.ts";
import { createSourceOnlyV4PlacementWitnessResolver,
  createSourceOnlyV4UnboundWitnessResolver }
  from "./referral-v4-placement-witness.ts";
import { SourceOnlyV4PlacementIngress }
  from "./referral-v4-placement-ingress.ts";
import { SourceOnlyV4UnboundPlacementIngress }
  from "./v4-unbound-placement-ingress.ts";
import { SourceOnlyV4CashoutTicketPool }
  from "./referral-v4-cashout-ticket-pool.ts";
import type { V4CashoutReview } from "./referral-v4-cashout-quote.ts";
import { V4SponsorLedger, V4_UNBOUND_CAMPAIGN,
  type V4SponsorLedgerLimits }
  from "./referral-v4-sponsor-ledger.ts";
import { evaluateV4SponsorRetention,
  readV4SponsorRetentionJournal, type V4SponsorRetentionResult }
  from "./referral-v4-sponsor-retention.ts";
import { verifyLocalV4SponsorKey }
  from "./referral-v4-sponsor-local-signer.ts";
import { V4SponsorSerialWorker }
  from "./referral-v4-sponsor-serial-worker.ts";
import { V4SponsorCloseMaintenance }
  from "./referral-v4-close-maintenance.ts";
import { V4SponsorRecovery, isV4RecoverableHalt }
  from "./referral-v4-sponsor-recovery.ts";
import { V4SponsorWorkerLock }
  from "./referral-v4-sponsor-worker-lock.ts";

/** Source-only composition root. Trusted server configuration, never an HTTP
 * request, supplies the providers, journal, sponsor key, and campaign policy.
 * The live V2 entry point does not call this function. */
export async function createSourceOnlyV4SponsorRuntime(input: {
  providers: readonly [Connection, Connection];
  archivalProviders: readonly [Connection, Connection];
  programDataSha256: string;
  idlBytes: Uint8Array;
  journalPath: string;
  sponsorKeyPath: string;
  sponsor: string;
  limits: V4SponsorLedgerLimits;
  campaignIdHash: Uint8Array;
  policyHash: Uint8Array;
  cashoutReview: V4CashoutReview;
  recoveryMode?: boolean;
  /** Candidate engine ownership gate; omitted for standalone maintenance. */
  admissionGuard?: () => boolean;
}): Promise<Readonly<{
  placement: SourceOnlyV4PlacementIngress;
  unboundPlacement: SourceOnlyV4UnboundPlacementIngress | null;
  cashout: SourceOnlyV4CashoutTicketPool;
  closeMaintenance: V4SponsorCloseMaintenance;
  recovery: V4SponsorRecovery | null;
  retentionAtStartup: V4SponsorRetentionResult;
  admissionOpen(): boolean;
  refreshRetention(): Promise<V4SponsorRetentionResult>;
  stopAdmission(): void;
  close(): void;
  shutdown(): Promise<void>;
}>> {
  // Pin caller-owned objects before the first await. An async RPC read must
  // not certify one IDL/provider pair and instantiate gateways with another.
  const providers = [input.providers[0], input.providers[1]] as const;
  const archival = [input.archivalProviders[0],
    input.archivalProviders[1]] as const;
  const idlBytes = Uint8Array.from(input.idlBytes);
  const campaignIdHash = Uint8Array.from(input.campaignIdHash);
  const policyHash = Uint8Array.from(input.policyHash);
  const limits = { ...input.limits,
    campaigns: Object.fromEntries(Object.entries(input.limits.campaigns)
      .map(([name, value]) => [name, { ...value }])) };
  const cashoutReview = { ...input.cashoutReview };
  const recoveryMode = input.recoveryMode === true;
  const admissionGuard = input.admissionGuard ?? (() => true);
  if (typeof admissionGuard !== "function") {
    throw new Error("V4 runtime admission guard is invalid");
  }
  const { programDataSha256, sponsorKeyPath, journalPath } = input;
  const sponsorAddress = input.sponsor;
  const deployment = await verifySourceOnlyV4DeploymentPair({
    providers, programDataSha256, idlBytes });
  if (!Array.isArray(archival) || archival.length !== 2 ||
      !archival[0] || !archival[1] || archival[0] === archival[1]) {
    throw new Error("V4 runtime requires two archival providers");
  }
  assertIndependentReferralRpc(archival[0].rpcEndpoint,
    archival[1].rpcEndpoint, "devnet");
  if (new URL(archival[0].rpcEndpoint).protocol !== "https:" ||
      new URL(archival[1].rpcEndpoint).protocol !== "https:") {
    throw new Error("V4 runtime archival providers must use HTTPS");
  }
  const archivalGenesis = await Promise.all(archival.map((rpc) =>
    rpc.getGenesisHash()));
  if (archivalGenesis.some((genesis) => genesis !== DEVNET_GENESIS_HASH)) {
    throw new Error("V4 runtime archival provider genesis differs from Devnet");
  }
  const readArchivalObservation = async (): Promise<Readonly<{
    finalizedHeads: [number, number];
    firstAvailableBlocks: [number, number];
  }>> => {
    try {
      const [finalizedHeads, firstAvailableBlocks] = await Promise.all([
        Promise.all(archival.map((rpc) => rpc.getSlot("finalized"))),
        Promise.all(archival.map((rpc) => rpc.getFirstAvailableBlock())),
      ]) as [[number, number], [number, number]];
      return { finalizedHeads, firstAvailableBlocks };
    } catch {
      // Provider errors can carry URLs containing API credentials.
      throw new Error("V4 runtime archival retention evidence is unavailable");
    }
  };
  const assertArchivalSample = async (heads: readonly [number, number]) => {
    try { await sampleV4ArchivalHeaderAgreement(archival, heads); }
    catch {
      // Provider errors can carry URL credentials. Admission fails closed.
      throw new Error("V4 runtime archival finalized header evidence is unavailable");
    }
  };
  const initialObservation = await readArchivalObservation();
  const initialRetention = evaluateV4SponsorRetention({
    ...initialObservation,
    pendingFloors: [], pendingCloseFloors: [], pendingCashoutFloors: [],
    warningMarginSlots: 50_000,
  });
  if (initialRetention.status !== "healthy" && !recoveryMode) {
    throw new Error("V4 runtime archival recovery window is not healthy");
  }
  await assertArchivalSample(initialObservation.finalizedHeads);
  let sponsor: PublicKey;
  try { sponsor = new PublicKey(sponsorAddress); }
  catch { throw new Error("V4 runtime sponsor address is invalid"); }
  if (sponsor.equals(PublicKey.default) ||
      sponsor.toBase58() !== sponsorAddress) {
    throw new Error("V4 runtime sponsor address is invalid");
  }
  const ledger = new V4SponsorLedger(journalPath, {
    genesisHash: deployment.genesisHash,
    programId: deployment.programId,
    programDataSha256: deployment.programDataSha256,
    sponsor: sponsorAddress,
  }, limits);
  let lock: V4SponsorWorkerLock | null = null;
  try {
    const startupFloors = readV4SponsorRetentionJournal(ledger.db,
      deployment.genesisHash, deployment.programId);
    const startupObservation = await readArchivalObservation();
    const retentionAtStartup = evaluateV4SponsorRetention({
      ...startupObservation, ...startupFloors,
      warningMarginSlots: 50_000,
    });
    if (retentionAtStartup.status !== "healthy" && !recoveryMode) {
      throw new Error("V4 runtime archival recovery window is not healthy");
    }
    await assertArchivalSample(startupObservation.finalizedHeads);
    if (recoveryMode ? !isV4RecoverableHalt(ledger.haltReason()) :
        ledger.haltReason() !== null) {
      throw new Error("V4 sponsor journal requires reconciliation before startup");
    }
    lock = V4SponsorWorkerLock.acquire(ledger.journalPath!);
    await lock.runExclusive(ledger.journalPath!, () =>
      verifyLocalV4SponsorKey(ledger, lock!, sponsorKeyPath));
    const pins = Object.freeze({ genesisHash: deployment.genesisHash,
      programId: new PublicKey(deployment.programId),
      programDataSha256: deployment.programDataSha256,
      idlSha256: deployment.idlSha256,
      idlBytes });
    const worker = new V4SponsorSerialWorker(ledger, lock,
      sponsorKeyPath, providers, providers, archival,
      { sendRawTransaction: (bytes, options) =>
        providers[0].sendRawTransaction(Buffer.from(bytes), options) });
    const closeMaintenance = new V4SponsorCloseMaintenance(ledger, worker,
      providers[0]);
    const recovery = recoveryMode ? new V4SponsorRecovery(ledger, worker,
      lock, archival) : null;
    const witness = createSourceOnlyV4PlacementWitnessResolver({
      rpc: providers[0], campaignIdHash, policyHash });
    let retentionHealthy = true;
    let lastRetentionCheckMs = performance.now();
    let closed = false;
    let pendingRefresh: Promise<V4SponsorRetentionResult> | null = null;
    const admissionOpen = () => !recoveryMode && !closed &&
      admissionGuard() &&
      ledger.haltReason() === null &&
      retentionHealthy &&
      performance.now() - lastRetentionCheckMs <= 60_000;
    const refreshRetention = (): Promise<V4SponsorRetentionResult> => {
      if (closed) throw new Error("V4 runtime is closed");
      if (pendingRefresh) return pendingRefresh;
      const run = async () => {
        try {
          const floors = readV4SponsorRetentionJournal(ledger.db,
            deployment.genesisHash, deployment.programId);
          const observation = await readArchivalObservation();
          const report = evaluateV4SponsorRetention({
            ...observation,
            ...floors, warningMarginSlots: 50_000,
          });
          if (report.status === "healthy") {
            await assertArchivalSample(observation.finalizedHeads);
          }
          retentionHealthy = report.status === "healthy";
          lastRetentionCheckMs = performance.now();
          return report;
        } catch {
          retentionHealthy = false;
          throw new Error("V4 runtime archival retention evidence is unavailable");
        }
      };
      pendingRefresh = run().finally(() => { pendingRefresh = null; });
      return pendingRefresh;
    };
    const placement = new SourceOnlyV4PlacementIngress({ ledger, worker,
      pins, campaignIdHash, policyHash, resolveWitness: witness,
      canAdmit: admissionOpen });
    const unboundPlacement = Object.hasOwn(limits.campaigns,
      V4_UNBOUND_CAMPAIGN)
      ? new SourceOnlyV4UnboundPlacementIngress({ ledger, worker, pins,
        resolveWitness: createSourceOnlyV4UnboundWitnessResolver({
          rpc: providers[0] }), canAdmit: admissionOpen }) : null;
    const cashout = new SourceOnlyV4CashoutTicketPool(ledger, worker,
      pins, cashoutReview,
      (timing) => { process.stderr.write(JSON.stringify(timing) + "\n"); });
    const timer = setInterval(() => { void refreshRetention().catch(() => {}); },
      30_000);
    timer.unref();
    const stopAdmission = () => {
      closed = true;
      clearInterval(timer);
    };
    return Object.freeze({ placement, unboundPlacement, cashout,
      closeMaintenance, recovery,
      retentionAtStartup,
      admissionOpen, refreshRetention, stopAdmission, close: () => {
        stopAdmission();
        lock!.close();
        ledger.close();
      }, shutdown: async () => {
        stopAdmission();
        await lock!.drainAndClose();
        ledger.close();
      } });
  } catch (error) {
    try { lock?.close(); } finally { ledger.close(); }
    throw error;
  }
}
