import { createHash } from "node:crypto";
import { Keypair, PublicKey, SystemProgram, type Connection }
  from "@solana/web3.js";
import { EngineApi, type BankrollMetricsSource } from "./api.ts";
import type { ChainGateway } from "./chain.ts";
import { DEVNET_GENESIS_HASH, DEVNET_PROGRAM_ID } from "./cluster.ts";
import { DEFAULT_SETTINGS, EngineController, type EngineSettings }
  from "./controller.ts";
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
import type { ReferralService } from "./referrals.ts";
import { assertV4SharedRoundGatewayAbi } from "./solana.ts";

async function assertV4OperatorVaultPair(providers: readonly [Connection, Connection],
  programId: PublicKey, operator: PublicKey): Promise<void> {
  const [vault, bump] = PublicKey.findProgramAddressSync([Buffer.from("vault")], programId);
  let accounts: Awaited<ReturnType<Connection["getAccountInfo"]>>[];
  try { accounts = await Promise.all(providers.map((rpc) =>
    rpc.getAccountInfo(vault, "finalized"))); }
  catch { throw new Error("V4 cutover finalized Vault evidence is unavailable"); }
  const discriminator = createHash("sha256").update("account:Vault").digest().subarray(0, 8);
  if (accounts.some((account) => !account || account.executable ||
      !account.owner.equals(programId) || account.data.length !== 198 ||
      !account.data.subarray(0, 8).equals(discriminator) ||
      !account.data.subarray(40, 72).equals(operator.toBuffer()) ||
      account.data[197] !== bump) ||
      !accounts[0]!.data.equals(accounts[1]!.data)) {
    throw new Error("V4 cutover finalized Vault or operator differs between providers");
  }
}

export function assertV4BindingAbi(idlBytes: Uint8Array,
  programId: PublicKey): void {
  let idl: { address?: string; instructions?: Array<{
    name: string; discriminator: number[];
    accounts: Array<{ name: string; writable?: boolean;
      signer?: boolean; address?: string }>;
    args: Array<{ name: string; type: unknown }> }> };
  try { idl = JSON.parse(Buffer.from(idlBytes).toString("utf8")); }
  catch { throw new Error("V4 binding IDL is invalid JSON"); }
  const instruction = idl.instructions?.find((item) =>
    item.name === "bind_referrer");
  const discriminator = [...createHash("sha256").update("global:bind_referrer")
    .digest().subarray(0, 8)];
  if (idl.address !== programId.toBase58() || !instruction ||
      JSON.stringify(instruction.discriminator) !==
        JSON.stringify(discriminator) ||
      JSON.stringify(instruction.accounts?.map((account) => [
        account.name, Boolean(account.writable), Boolean(account.signer),
        account.address ?? null,
      ])) !== JSON.stringify([
        ["binding", true, false, null],
        ["owner", true, true, null],
        ["system_program", false, false,
          SystemProgram.programId.toBase58()],
      ]) ||
      JSON.stringify(instruction.args) !== JSON.stringify([
        { name: "referrer", type: "pubkey" },
      ])) {
    throw new Error("V4 binding instruction differs from the served invite ABI");
  }
}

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
  assertV4BindingAbi(idlBytes, programId);
  assertV4SharedRoundGatewayAbi(idlBytes, programId.toBase58());
  const settlement = await SourceOnlyMixedV4SettlementGateway.create(
    providers[0], programId, {
      network: "devnet", programDataSha256, idlSha256,
      candidateIdlBytes: idlBytes,
    });
  await assertV4OperatorVaultPair(providers, programId, operator.publicKey);
  if (!assertLease()) throw new Error("V4 cutover operator lease was lost");
  const sponsor = await createSourceOnlyV4SponsorRuntime({
    providers, archivalProviders, programDataSha256, idlBytes,
    journalPath, sponsorKeyPath, sponsor: sponsorAddress, limits,
    campaignIdHash, policyHash, cashoutReview,
    admissionGuard: assertLease,
  });
  try {
    if (!assertLease()) throw new Error("V4 cutover operator lease was lost");
    const identity = settlement.candidateIdentity;
    const placement = sponsor.placement.capabilities();
    const unboundPlacement = sponsor.unboundPlacement?.capabilities();
    const cashout = sponsor.cashout.capabilities();
    if (identity.network !== "devnet" ||
        placement.programId !== programId.toBase58() ||
        placement.genesisHash !== DEVNET_GENESIS_HASH ||
        placement.programDataSha256 !== identity.programDataSha256 ||
        placement.idlSha256 !== identity.idlSha256 ||
        JSON.stringify(placement) !== JSON.stringify(cashout) ||
        unboundPlacement &&
          JSON.stringify(unboundPlacement) !== JSON.stringify(cashout)) {
      throw new Error("V4 cutover settlement and sponsor identities differ");
    }
    const executor = new SourceOnlyMixedV4SettlementExecutor({
      planner: settlement, store, operator,
      assertLease, receiptRpcs: providers,
      reserveLamports: input.settlementReserveLamports,
    });
    if (!assertLease()) throw new Error("V4 cutover operator lease was lost");
    return Object.freeze({ settlement: executor, placement: sponsor.placement,
      unboundPlacement: sponsor.unboundPlacement,
      cashout: sponsor.cashout,
      runCloseMaintenanceOnce: () => {
        if (!assertLease()) throw new Error("V4 close maintenance requires operator lease");
        return sponsor.closeMaintenance.runOnce();
      },
      admissionOpen: sponsor.admissionOpen,
      stopAdmission: sponsor.stopAdmission,
      refreshRetention: sponsor.refreshRetention,
      primaryConnection: providers[0],
      programId: programId.toBase58(), genesisHash: DEVNET_GENESIS_HASH,
      operatorAddress: expectedOperatorAddress, assertLease,
      shutdown: () => sponsor.shutdown() });
  } catch (error) {
    await sponsor.shutdown();
    throw error;
  }
}

type V4CutoverRuntime = Awaited<ReturnType<typeof createSourceOnlyV4CutoverRuntime>>;

/** Builds an inert controller and HTTP API for a reviewed cutover. The caller
 * explicitly starts both, then calls the returned shutdown before releasing
 * the operator lease and closing EngineStore. The live V2 main.ts never calls
 * this function. */
export function attachSourceOnlyV4ControllerApi(input: {
  runtime: V4CutoverRuntime;
  store: EngineStore;
  gateway: ChainGateway & { connection: Connection;
    programId: PublicKey; operatorAddress: string };
  allowedOrigins: string[];
  /** Paid referrals remain closed during the unbound Devnet rehearsal. */
  paidPlacementEnabled?: boolean;
  bankroll?: BankrollMetricsSource | null;
  referrals?: ReferralService | null;
  settings?: EngineSettings;
}): Readonly<{ controller: EngineController; api: EngineApi;
  shutdown(): Promise<void> }> {
  const { runtime, gateway, store } = input;
  if (!runtime.assertLease() ||
      gateway.connection !== runtime.primaryConnection ||
      gateway.programId.toBase58() !== runtime.programId ||
      gateway.operatorAddress !== runtime.operatorAddress ||
      !runtime.admissionOpen()) {
    throw new Error("V4 controller/API gateway differs from reviewed cutover or admission is paused");
  }
  const controller = new EngineController(store, gateway,
    input.settings ?? DEFAULT_SETTINGS, runtime.settlement);
  controller.setLeaseGuard(runtime.assertLease);
  const api = new EngineApi(store, controller, input.allowedOrigins,
    input.bankroll ?? null, input.referrals ?? null, null,
    { programId: runtime.programId, genesisHash: runtime.genesisHash },
    null, Boolean(input.referrals) && input.paidPlacementEnabled === true,
    runtime.cashout,
    input.paidPlacementEnabled === true ? runtime.placement : null,
    runtime.unboundPlacement);
  controller.setViewerCountProvider(() => api.viewerCount());
  api.setFirstViewerHandler(() => { void controller.poll(); });
  controller.setBroadcaster((type, data) => api.broadcast(type, data));
  let shutdownPromise: Promise<void> | null = null;
  const shutdown = (): Promise<void> => {
    if (shutdownPromise) return shutdownPromise;
    shutdownPromise = (async () => {
      controller.stop();
      runtime.stopAdmission();
      let firstError: unknown = null;
      // Closing HTTP first lets accepted click requests finish while their
      // sponsor worker and journal are still available.
      try { await api.close(); } catch (error) { firstError = error; }
      try { await controller.waitForIdle(); } catch (error) { firstError ??= error; }
      try { await runtime.shutdown(); } catch (error) { firstError ??= error; }
      if (firstError) throw firstError;
    })();
    return shutdownPromise;
  };
  return Object.freeze({ controller, api, shutdown });
}
