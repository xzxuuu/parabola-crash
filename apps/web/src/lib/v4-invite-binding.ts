import { PublicKey, type Connection } from "@solana/web3.js";
import { readFinalizedReferralBinding, type FinalizedReferralBinding } from "./referral-onchain.ts";
import { loadConfiguredV4DeploymentReview } from "./v4-game-browser.ts";
import type { V4DeploymentReview } from "./v4-game-activation.ts";

type BindingRpc = Pick<Connection, "getGenesisHash" | "getAccountInfoAndContext" |
  "getMultipleAccountsInfoAndContext">;

/** Existing binding reads use the pinned V4 program and finalized RPC only.
 * The invite service is required to prepare new bindings, never to view one. */
export async function readReviewedV4ReferralBinding(
  connection: BindingRpc,
  owner: PublicKey,
  loadReview: (connection: BindingRpc) => Promise<V4DeploymentReview> = loadConfiguredV4DeploymentReview,
): Promise<FinalizedReferralBinding | null> {
  const deployment = await loadReview(connection);
  return readFinalizedReferralBinding(connection, deployment.review.programId,
    owner, deployment.review.genesisHash);
}
