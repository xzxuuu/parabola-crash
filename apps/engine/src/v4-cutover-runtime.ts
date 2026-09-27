import { createHash } from "node:crypto";
import { Keypair, PublicKey, type Connection } from "@solana/web3.js";
import { DEVNET_GENESIS_HASH, DEVNET_PROGRAM_ID } from "./cluster.ts";
import { SourceOnlyMixedV4SettlementExecutor }
  from "./mixed-v4-settlement-executor.ts";
import { SourceOnlyMixedV4SettlementGateway }
  from "./mixed-v4-settlement.ts";
import { createSourceOnlyV4SponsorRuntime }
  from "./referral-v4-runtime.ts";
import type { V4CashoutReview } from "./referral-v4-cashout-quote.ts";
import type { V4SponsorLedgerLimits }
  from "./referral-v4-sponsor-ledger.ts";
import type { EngineStore } from "./store.ts";

/** Source-only operator/sponsor assembly. The live V2 entry point never imports
 * this module. A release entry point must still attach the returned components
 * to one controller/API and close the API before calling shutdown. */
export async function createSourceOnlyV4CutoverRuntime(input: {
  providers: readonly [Connection, Connection];
  archivalProviders: readonly [Connection, Connection];
  programDataSha256: string;
  idlBytes: Uint8Array;
  store: EngineStore;
  operator: Keypair;
  expectedOperatorAddress: string;
  assertLease: () => boolean;
  journalPath: string;
  sponsorKeyPath: string;
  sponsor: string;
  limits: V4SponsorLedgerLimits;
  campaignIdHash: Uint8Array;
  policyHash: Uint8Array;
  cashoutReview: V4CashoutReview;
  settlementReserveLamports?: number;
}) {
  const providers = [input.providers[0], input.providers[1]] as const;
  const archivalProviders = [input.archivalProviders[0],
    input.archivalProviders[1]] as const;
  const idlBytes = Uint8Array.from(input.idlBytes);
  const programDataSha256 = input.programDataSha256;
  const campaignIdHash = Uint8Array.from(input.campaignIdHash);
  const policyHash = Uint8Array.from(input.policyHash);
  const limits = { ...input.limits,
    campaigns: Object.fromEntries(Object.entries(input.limits.campaigns)
      .map(([name, budget]) => [name, { ...budget }])) };
  const cashoutReview = { ...input.cashoutReview };
  const operator = Keypair.fromSecretKey(Uint8Array.from(input.operator.secretKey));
  const expectedOperatorAddress = input.expectedOperatorAddress;
  const sponsorAddress = input.sponsor;
  const { journalPath, sponsorKeyPath, assertLease, store } = input;
  const idlSha256 = createHash("sha256").update(idlBytes).digest("hex");
  if (!assertLease() ||
      operator.publicKey.toBase58() !== expectedOperatorAddress ||
      sponsorAddress === expectedOperatorAddress) {
    throw new Error("V4 cutover requires a held operator lease and distinct verified signers");
  }
  const programId = new PublicKey(DEVNET_PROGRAM_ID);
  const settlement = await SourceOnlyMixedV4SettlementGateway.create(
    providers[0], programId, {
      network: "devnet", programDataSha256, idlSha256,
      candidateIdlBytes: idlBytes,
    });
  if (!assertLease()) throw new Error("V4 cutover operator lease was lost");
  const sponsor = await createSourceOnlyV4SponsorRuntime({
    providers, archivalProviders, programDataSha256, idlBytes,
    journalPath, sponsorKeyPath, sponsor: sponsorAddress, limits,
    campaignIdHash, policyHash, cashoutReview,
  });
  try {
    if (!assertLease()) throw new Error("V4 cutover operator lease was lost");
    const identity = settlement.candidateIdentity;
    const placement = sponsor.placement.capabilities();
    const cashout = sponsor.cashout.capabilities();
    if (identity.network !== "devnet" ||
        placement.programId !== programId.toBase58() ||
        placement.genesisHash !== DEVNET_GENESIS_HASH ||
        placement.programDataSha256 !== identity.programDataSha256 ||
        placement.idlSha256 !== identity.idlSha256 ||
        JSON.stringify(placement) !== JSON.stringify(cashout)) {
      throw new Error("V4 cutover settlement and sponsor identities differ");
    }
    const executor = new SourceOnlyMixedV4SettlementExecutor({
      planner: settlement, store, operator,
      assertLease, receiptRpcs: providers,
      reserveLamports: input.settlementReserveLamports,
    });
    if (!assertLease()) throw new Error("V4 cutover operator lease was lost");
    return Object.freeze({ settlement: executor, placement: sponsor.placement,
      cashout: sponsor.cashout, admissionOpen: sponsor.admissionOpen,
      refreshRetention: sponsor.refreshRetention,
      shutdown: () => sponsor.shutdown() });
  } catch (error) {
    await sponsor.shutdown();
    throw error;
  }
}
