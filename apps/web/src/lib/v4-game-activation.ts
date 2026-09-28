import { PublicKey, type Connection } from "@solana/web3.js";
import { assertTransactionCluster } from "./cluster.ts";
import { createV4CashoutTicketHttpApi } from "./v4-cashout-ticket-client.ts";
import { createV4PlacementHttpApi, createV4UnboundPlacementHttpApi }
  from "./v4-placement-client.ts";
import type { V4RouteReview } from "./referral-v4-route-preflight.ts";

type DeploymentRpc = Pick<Connection, "getGenesisHash" |
  "getMultipleAccountsInfoAndContext">;
type Capability = Awaited<ReturnType<ReturnType<
  typeof createV4PlacementHttpApi>["capabilities"]>>;
export type V4ActivationPins = Readonly<{
  programId: string;
  network: string;
  programDataSha256: string;
  idlSha256: string;
  campaignIdHash: string;
  policyHash: string;
  /** Release switches are deliberately separate from review hashes. */
  enabled: boolean;
  allowMainnetTransactions: boolean;
}>;
export type V4GameActivation = Readonly<{
  review: V4RouteReview;
  sponsor: PublicKey;
  finalizedSlot: number;
}>;
export type V4DeploymentReview = Readonly<Omit<V4GameActivation, "sponsor">>;

const loader = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
const sha = /^[0-9a-f]{64}$/;
const LIVE_V2_DEVNET_PROGRAMDATA_SHA256 =
  "ebefa5f8bb2f808e482008de0e934dae74155bc0feb9b48ed87e820b42ea3f03";
const text = new TextDecoder();
function digest(bytes: Uint8Array): Promise<string> {
  return crypto.subtle.digest("SHA-256", Uint8Array.from(bytes)).then((hash) =>
    Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join(""));
}
function hexBytes(value: string, label: string): Uint8Array {
  if (!sha.test(value) || /^0+$/.test(value)) throw new Error(`V4 ${label} release pin is invalid.`);
  return Uint8Array.from(value.match(/../g)!, (byte) => parseInt(byte, 16));
}
function u32(data: Uint8Array, offset: number): number {
  return new DataView(data.buffer, data.byteOffset + offset, 4).getUint32(0, true);
}
function u64(data: Uint8Array, offset: number): bigint {
  return new DataView(data.buffer, data.byteOffset + offset, 8).getBigUint64(0, true);
}
function sameCapability(value: Capability, expected: {
  programId: string; genesisHash: string; sponsor: string;
  programDataSha256: string; idlSha256: string;
}): boolean {
  return value.version === 4 && value.enabled === true &&
    value.programId === expected.programId &&
    value.genesisHash === expected.genesisHash &&
    value.sponsor === expected.sponsor &&
    value.programDataSha256 === expected.programDataSha256 &&
    value.idlSha256 === expected.idlSha256;
}

/** This chain-only review remains available when the sponsor is down. Owner
 * withdrawal, session revocation, position reads, and wallet cashout recovery
 * must not depend on a sponsor capability response. */
export async function loadV4DeploymentReview(input: {
  connection: DeploymentRpc;
  idlBytes: Uint8Array;
  pins: V4ActivationPins;
}): Promise<V4DeploymentReview> {
  const { connection, pins } = input;
  if (!pins.enabled) throw new Error("V4 game route has not been released.");
  if (!sha.test(pins.programDataSha256) ||
      !sha.test(pins.idlSha256) ||
      pins.programDataSha256 === pins.idlSha256 ||
      pins.programDataSha256 === LIVE_V2_DEVNET_PROGRAMDATA_SHA256) {
    throw new Error("V4 deployment release hashes are invalid.");
  }
  const programId = new PublicKey(pins.programId);
  if (programId.equals(PublicKey.default)) throw new Error("V4 program ID is invalid.");
  const campaignIdHash = hexBytes(pins.campaignIdHash, "campaign");
  const policyHash = hexBytes(pins.policyHash, "policy");
  const idlBytes = Uint8Array.from(input.idlBytes);
  if (idlBytes.length === 0 || idlBytes.length > 2_000_000 ||
      await digest(idlBytes) !== pins.idlSha256) {
    throw new Error("V4 served IDL differs from its release pin.");
  }
  let idl: { address?: unknown; metadata?: { name?: unknown };
    instructions?: Array<{ name?: string }> };
  try { idl = JSON.parse(text.decode(idlBytes)); }
  catch { throw new Error("V4 served IDL is invalid JSON."); }
  if (idl.address !== pins.programId || idl.metadata?.name !== "crash_bankroll" ||
      !Array.isArray(idl.instructions) ||
      !idl.instructions.some((item) => item.name === "place_referral_play_bet_v4") ||
      !idl.instructions.some((item) => item.name === "request_referral_play_cashout_v4")) {
    throw new Error("V4 served IDL has the wrong program or Play ABI.");
  }
  const programDataAddress = PublicKey.findProgramAddressSync([
    programId.toBytes(),
  ], loader)[0];
  const [genesisHash, accounts] = await Promise.all([
    connection.getGenesisHash(),
    connection.getMultipleAccountsInfoAndContext([
      programId, programDataAddress,
    ], { commitment: "finalized" }),
  ]);
  assertTransactionCluster(genesisHash, pins.network,
    pins.allowMainnetTransactions, pins.programId);
  const [program, programData] = accounts.value;
  if (!Number.isSafeInteger(accounts.context.slot) || accounts.context.slot < 0 ||
      accounts.value.length !== 2 || !program || !program.executable ||
      !program.owner.equals(loader) || program.data.length !== 36 ||
      u32(program.data, 0) !== 2 ||
      !new PublicKey(program.data.subarray(4)).equals(programDataAddress) ||
      !programData || programData.executable || !programData.owner.equals(loader) ||
      programData.data.length <= 45 || u32(programData.data, 0) !== 3 ||
      u64(programData.data, 4) > BigInt(accounts.context.slot) ||
      await digest(programData.data) !== pins.programDataSha256) {
    throw new Error("Finalized V4 ProgramData differs from its release pin.");
  }
  return Object.freeze({
    review: Object.freeze({ programId, genesisHash,
      reviewedProgramDataSha256: pins.programDataSha256,
      reviewedIdlSha256: pins.idlSha256, idlBytes,
      campaignIdHash, policyHash }),
    finalizedSlot: accounts.context.slot,
  });
}

/** Paid V4 admission requires the chain-only review plus matching placement
 * and cashout gateways. No wager is prepared or submitted here. */
export async function loadV4GameActivation(input: {
  connection: DeploymentRpc;
  engineUrl: string;
  idlBytes: Uint8Array;
  pins: V4ActivationPins;
  fetcher?: typeof fetch;
}): Promise<V4GameActivation> {
  const deployment = await loadV4DeploymentReview(input);
  return verifyV4SponsorCapabilities(deployment, input.engineUrl,
    input.fetcher);
}

function checkedSponsorCapabilities(deployment: V4DeploymentReview,
  placementCapability: Capability, cashoutCapability: Capability,
  route: "referral" | "unbound"): V4GameActivation {
  const { review } = deployment;
  const sponsor = placementCapability.sponsor;
  if (typeof sponsor !== "string" ||
      !sameCapability(placementCapability, {
        programId: review.programId.toBase58(), genesisHash: review.genesisHash, sponsor,
        programDataSha256: review.reviewedProgramDataSha256,
        idlSha256: review.reviewedIdlSha256,
      }) || !sameCapability(cashoutCapability, {
        programId: review.programId.toBase58(), genesisHash: review.genesisHash, sponsor,
        programDataSha256: review.reviewedProgramDataSha256,
        idlSha256: review.reviewedIdlSha256,
      })) {
    throw new Error(route === "referral"
      ? "V4 placement and cashout engine identities disagree with release pins."
      : "V4 unbound placement is disabled or differs from release pins.");
  }
  let sponsorKey: PublicKey;
  try { sponsorKey = new PublicKey(sponsor); }
  catch { throw new Error("V4 sponsor address is invalid."); }
  if (sponsorKey.equals(PublicKey.default) || sponsorKey.equals(review.programId)) {
    throw new Error("V4 sponsor address is invalid.");
  }
  return Object.freeze({ ...deployment, sponsor: sponsorKey });
}

export async function verifyV4SponsorCapabilities(
  deployment: V4DeploymentReview,
  engineUrl: string,
  fetcher: typeof fetch = fetch,
): Promise<V4GameActivation> {
  const placement = createV4PlacementHttpApi(engineUrl, fetcher);
  const cashout = createV4CashoutTicketHttpApi(engineUrl, fetcher);
  const [placementCapability, cashoutCapability] = await Promise.all([
    placement.capabilities(), cashout.capabilities(),
  ]);
  if (placementCapability.enabled === false &&
      placementCapability.reason ===
        "V4 placement has not been enabled on this deployment") {
    throw new Error("Invite play is not open yet. An unbound wallet can use standard play.");
  }
  return checkedSponsorCapabilities(deployment, placementCapability,
    cashoutCapability, "referral");
}

/** The unbound route has a separate private campaign cap and HTTP gateway.
 * A referral capability alone does not activate it. */
export async function verifyV4UnboundSponsorCapabilities(
  deployment: V4DeploymentReview,
  engineUrl: string,
  fetcher: typeof fetch = fetch,
): Promise<V4GameActivation> {
  const placement = createV4UnboundPlacementHttpApi(engineUrl, fetcher);
  const cashout = createV4CashoutTicketHttpApi(engineUrl, fetcher);
  const [placementCapability, cashoutCapability] = await Promise.all([
    placement.capabilities(), cashout.capabilities(),
  ]);
  return checkedSponsorCapabilities(deployment, placementCapability,
    cashoutCapability, "unbound");
}
