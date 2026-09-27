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
  close(): void;
}>> {
  const deployment = await verifySourceOnlyV4DeploymentPair(input);
  const archival = input.archivalProviders;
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
  let sponsor: PublicKey;
  try { sponsor = new PublicKey(input.sponsor); }
  catch { throw new Error("V4 runtime sponsor address is invalid"); }
  if (sponsor.equals(PublicKey.default) ||
      sponsor.toBase58() !== input.sponsor) {
    throw new Error("V4 runtime sponsor address is invalid");
  }
  const ledger = new V4SponsorLedger(input.journalPath, {
    genesisHash: deployment.genesisHash,
    programId: deployment.programId,
    programDataSha256: deployment.programDataSha256,
    sponsor: input.sponsor,
  }, input.limits);
  let lock: V4SponsorWorkerLock | null = null;
  try {
    if (ledger.haltReason() !== null) {
      throw new Error("V4 sponsor journal requires reconciliation before startup");
    }
    lock = V4SponsorWorkerLock.acquire(ledger.journalPath!);
    await lock.runExclusive(ledger.journalPath!, () =>
      verifyLocalV4SponsorKey(ledger, lock!, input.sponsorKeyPath));
    const pins = Object.freeze({ genesisHash: deployment.genesisHash,
      programId: new PublicKey(deployment.programId),
      programDataSha256: deployment.programDataSha256,
      idlSha256: deployment.idlSha256,
      idlBytes: Uint8Array.from(input.idlBytes) });
    const worker = new V4SponsorSerialWorker(ledger, lock,
      input.sponsorKeyPath, input.providers, input.providers, archival,
      { sendRawTransaction: (bytes, options) =>
        input.providers[0].sendRawTransaction(Buffer.from(bytes), options) });
    const witness = createSourceOnlyV4PlacementWitnessResolver({
      rpc: input.providers[0], campaignIdHash: input.campaignIdHash,
      policyHash: input.policyHash });
    const placement = new SourceOnlyV4PlacementIngress({ ledger, worker,
      pins, campaignIdHash: input.campaignIdHash,
      policyHash: input.policyHash, resolveWitness: witness });
    const cashout = new SourceOnlyV4CashoutTicketPool(ledger, worker,
      pins, input.cashoutReview);
    return Object.freeze({ placement, cashout, close: () => {
      lock!.close();
      ledger.close();
    } });
  } catch (error) {
    try { lock?.close(); } finally { ledger.close(); }
    throw error;
  }
}
