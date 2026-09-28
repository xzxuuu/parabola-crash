import { PublicKey, type Connection } from "@solana/web3.js";
import { assertTransactionCluster } from "./cluster.ts";
import { createV4CashoutTicketHttpApi } from "./v4-cashout-ticket-client.ts";
import { createV4PlacementHttpApi } from "./v4-placement-client.ts";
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

const loader = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
const sha = /^[0-9a-f]{64}$/;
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

/** Review gate for a future V4 game component. It cannot activate from an
 * engine claim alone: exact IDL bytes and finalized full ProgramData must
 * agree with independent release pins. No wager is prepared or submitted. */
export async function loadV4GameActivation(input: {
  connection: DeploymentRpc;
  engineUrl: string;
  idlBytes: Uint8Array;
  pins: V4ActivationPins;
  fetcher?: typeof fetch;
}): Promise<V4GameActivation> {
  const { connection, pins } = input;
  if (!pins.enabled) throw new Error("V4 game route has not been released.");
  if (!sha.test(pins.programDataSha256) ||
      !sha.test(pins.idlSha256) ||
      pins.programDataSha256 === pins.idlSha256) {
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
  const fetcher = input.fetcher ?? fetch;
  const placement = createV4PlacementHttpApi(input.engineUrl, fetcher);
  const cashout = createV4CashoutTicketHttpApi(input.engineUrl, fetcher);
  const [placementCapability, cashoutCapability] = await Promise.all([
    placement.capabilities(), cashout.capabilities(),
  ]);
  const sponsor = placementCapability.sponsor;
  if (typeof sponsor !== "string" ||
      !sameCapability(placementCapability, {
        programId: pins.programId, genesisHash, sponsor,
        programDataSha256: pins.programDataSha256,
        idlSha256: pins.idlSha256,
      }) || !sameCapability(cashoutCapability, {
        programId: pins.programId, genesisHash, sponsor,
        programDataSha256: pins.programDataSha256,
        idlSha256: pins.idlSha256,
      })) {
    throw new Error("V4 placement and cashout engine identities disagree with release pins.");
  }
  let sponsorKey: PublicKey;
  try { sponsorKey = new PublicKey(sponsor); }
  catch { throw new Error("V4 sponsor address is invalid."); }
  if (sponsorKey.equals(PublicKey.default) || sponsorKey.equals(programId)) {
    throw new Error("V4 sponsor address is invalid.");
  }
  return Object.freeze({
    review: Object.freeze({ programId, genesisHash,
      reviewedProgramDataSha256: pins.programDataSha256,
      reviewedIdlSha256: pins.idlSha256, idlBytes,
      campaignIdHash, policyHash }),
    sponsor: sponsorKey,
    finalizedSlot: accounts.context.slot,
  });
}
