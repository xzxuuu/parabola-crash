import { createHash } from "node:crypto";
import { PublicKey, type Connection } from "@solana/web3.js";
import { DEVNET_GENESIS_HASH, DEVNET_PROGRAM_ID } from "./cluster.ts";
import { assertIndependentReferralRpc } from "./referral-campaign-chain.ts";
import { verifyStartupProgramData } from "./programdata-guard.ts";

/** This is a source-only startup preflight, not permission to enable a V4
 * gateway. Live quotes must keep checking the pinned code on both providers. */
export const REVIEW_CANDIDATE_V4_IDL_SHA256 =
  "7d37f18b1626aafc20d11d93e2c410e740aa1766335a404342a6684e9c8e8eea";

type DeploymentRpc = Pick<Connection,
  "rpcEndpoint" | "getGenesisHash" | "getAccountInfo">;

export type V4DeploymentPreflight = Readonly<{
  programId: string;
  genesisHash: string;
  programDataSha256: string;
  idlSha256: string;
  deploymentSlot: number;
}>;

/** Fail closed unless two independent HTTPS providers see the exact staged
 * V4 executable in the same finalized, full ProgramData account. */
export async function verifySourceOnlyV4DeploymentPair(input: {
  providers: readonly [DeploymentRpc, DeploymentRpc];
  programDataSha256: string;
  idlBytes: Uint8Array;
}): Promise<V4DeploymentPreflight> {
  const { providers, programDataSha256, idlBytes } = input;
  if (!Array.isArray(providers) || providers.length !== 2 ||
      !providers[0] || !providers[1] || providers[0] === providers[1] ||
      typeof providers[0].rpcEndpoint !== "string" ||
      typeof providers[1].rpcEndpoint !== "string") {
    throw new Error("V4 deployment requires two distinct configured RPC providers");
  }
  assertIndependentReferralRpc(providers[0].rpcEndpoint,
    providers[1].rpcEndpoint, "devnet");
  if (new URL(providers[0].rpcEndpoint).protocol !== "https:" ||
      new URL(providers[1].rpcEndpoint).protocol !== "https:") {
    throw new Error("V4 deployment requires two HTTPS RPC providers");
  }
  if (!/^[0-9a-f]{64}$/.test(programDataSha256) ||
      !(idlBytes instanceof Uint8Array) ||
      createHash("sha256").update(idlBytes).digest("hex") !==
        REVIEW_CANDIDATE_V4_IDL_SHA256) {
    throw new Error("V4 deployment ProgramData or candidate IDL pin is invalid");
  }
  let idl: { address?: unknown; metadata?: { name?: unknown } };
  try { idl = JSON.parse(Buffer.from(idlBytes).toString("utf8")); }
  catch { throw new Error("V4 deployment candidate IDL is malformed"); }
  if (!idl || idl.address !== DEVNET_PROGRAM_ID ||
      idl.metadata?.name !== "crash_bankroll") {
    throw new Error("V4 deployment candidate IDL identity differs");
  }
  const genesis = await Promise.all(providers.map((rpc) => rpc.getGenesisHash()));
  if (genesis[0] !== DEVNET_GENESIS_HASH || genesis[1] !== DEVNET_GENESIS_HASH) {
    throw new Error("V4 deployment RPC genesis is not canonical Devnet");
  }
  const programId = new PublicKey(DEVNET_PROGRAM_ID);
  const verified = await Promise.all(providers.map((rpc) =>
    verifyStartupProgramData(rpc, programId, "devnet", programDataSha256)));
  if (!verified[0]?.stagedReferralV4Elf ||
      !verified[1]?.stagedReferralV4Elf ||
      verified[0].deploymentSlot !== verified[1].deploymentSlot) {
    throw new Error("V4 deployment providers do not show the same staged executable");
  }
  return Object.freeze({ programId: DEVNET_PROGRAM_ID,
    genesisHash: DEVNET_GENESIS_HASH, programDataSha256,
    idlSha256: REVIEW_CANDIDATE_V4_IDL_SHA256,
    deploymentSlot: verified[0].deploymentSlot });
}
