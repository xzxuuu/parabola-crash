import { PublicKey, type Connection } from "@solana/web3.js";
import { DEVNET_GENESIS_HASH } from "./cluster.ts";
import { assertIndependentReferralRpc } from "./referral-campaign-chain.ts";
import { verifySourceOnlyV4DeploymentPair }
  from "./referral-v4-deployment-gate.ts";
import { createSourceOnlyV4PlacementWitnessResolver }
  from "./referral-v4-placement-witness.ts";
import { SourceOnlyV4PlacementIngress }
  from "./referral-v4-placement-ingress.ts";
import { SourceOnlyV4CashoutTicketPool }
  from "./referral-v4-cashout-ticket-pool.ts";
import type { V4CashoutReview } from "./referral-v4-cashout-quote.ts";
import { V4SponsorLedger, type V4SponsorLedgerLimits }
  from "./referral-v4-sponsor-ledger.ts";
import { evaluateV4SponsorRetention,
  type V4SponsorRetentionResult }
  from "./referral-v4-sponsor-retention.ts";
import { verifyLocalV4SponsorKey }
  from "./referral-v4-sponsor-local-signer.ts";
import { V4SponsorSerialWorker }
  from "./referral-v4-sponsor-serial-worker.ts";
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
}): Promise<Readonly<{
  placement: SourceOnlyV4PlacementIngress;
  cashout: SourceOnlyV4CashoutTicketPool;
  retentionAtStartup: V4SponsorRetentionResult;
  close(): void;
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
  let heads: [number, number];
  let firstAvailable: [number, number];
  try {
    [heads, firstAvailable] = await Promise.all([
      Promise.all(archival.map((rpc) => rpc.getSlot("finalized"))),
      Promise.all(archival.map((rpc) => rpc.getFirstAvailableBlock())),
    ]) as [[number, number], [number, number]];
  } catch {
    // Provider errors can carry URLs containing API credentials.
    throw new Error("V4 runtime archival retention evidence is unavailable");
  }
  const retentionAtStartup = evaluateV4SponsorRetention({
    finalizedHeads: heads, firstAvailableBlocks: firstAvailable,
    pendingFloors: [], pendingCloseFloors: [], pendingCashoutFloors: [],
    warningMarginSlots: 50_000,
  });
  if (retentionAtStartup.status !== "healthy") {
    throw new Error("V4 runtime archival recovery window is not healthy");
  }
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
    if (ledger.haltReason() !== null) {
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
    const witness = createSourceOnlyV4PlacementWitnessResolver({
      rpc: providers[0], campaignIdHash, policyHash });
    const placement = new SourceOnlyV4PlacementIngress({ ledger, worker,
      pins, campaignIdHash, policyHash, resolveWitness: witness });
    const cashout = new SourceOnlyV4CashoutTicketPool(ledger, worker,
      pins, cashoutReview);
    return Object.freeze({ placement, cashout, retentionAtStartup, close: () => {
      lock!.close();
      ledger.close();
    } });
  } catch (error) {
    try { lock?.close(); } finally { ledger.close(); }
    throw error;
  }
}
