import { PublicKey, type Connection } from "@solana/web3.js";
import type { V4DeploymentReview } from "./v4-game-activation.ts";

type RouteRpc = Pick<Connection, "getGenesisHash" |
  "getMultipleAccountsInfoAndContext">;

/** A missing finalized binding selects the legacy route only when the newer
 * confirmed bank also has no binding. A recently confirmed invite must not
 * be silently turned into an unbound wager while finality catches up. */
export async function readV4PlayRoute(input: {
  connection: RouteRpc;
  deployment: V4DeploymentReview;
  owner: PublicKey;
}): Promise<"referral" | "unbound"> {
  const { connection, deployment, owner } = input;
  const { programId, genesisHash } = deployment.review;
  if (programId.equals(PublicKey.default) ||
      owner.equals(PublicKey.default) ||
      !Number.isSafeInteger(deployment.finalizedSlot) ||
      deployment.finalizedSlot < 0) {
    throw new Error("V4 play route identity is invalid.");
  }
  const [address, bump] = PublicKey.findProgramAddressSync([
    Buffer.from("referral_binding"), owner.toBytes(),
  ], programId);
  const [genesis, snapshot] = await Promise.all([
    connection.getGenesisHash(),
    connection.getMultipleAccountsInfoAndContext([address], {
      commitment: "finalized", minContextSlot: deployment.finalizedSlot,
    }),
  ]);
  const slot = snapshot.context.slot;
  if (genesis !== genesisHash ||
      !Number.isSafeInteger(slot) || slot < deployment.finalizedSlot ||
      snapshot.value.length !== 1) {
    throw new Error("V4 play route account bank is invalid.");
  }
  const info = snapshot.value[0];
  if (!info) {
    const confirmed = await connection.getMultipleAccountsInfoAndContext(
      [address], { commitment: "confirmed", minContextSlot: slot });
    if (!Number.isSafeInteger(confirmed.context.slot) ||
        confirmed.context.slot < slot || confirmed.value.length !== 1) {
      throw new Error("V4 play route confirmed account bank is invalid.");
    }
    if (confirmed.value[0]) {
      throw new Error("V4 referral binding is awaiting finality. Try again shortly.");
    }
    return "unbound";
  }
  const disc = Buffer.from(await crypto.subtle.digest("SHA-256",
    new TextEncoder().encode("account:ReferralBinding"))).subarray(0, 8);
  if (info.executable || !info.owner.equals(programId) ||
      info.data.length !== 81 || info.data[80] !== bump ||
      !info.data.subarray(0, 8).equals(disc) ||
      !new PublicKey(info.data.subarray(8, 40)).equals(owner) ||
      new PublicKey(info.data.subarray(40, 72)).equals(owner) ||
      new PublicKey(info.data.subarray(40, 72)).equals(PublicKey.default) ||
      info.data.readBigUInt64LE(72) > BigInt(slot)) {
    throw new Error("V4 referral binding differs from the reviewed account ABI.");
  }
  return "referral";
}
