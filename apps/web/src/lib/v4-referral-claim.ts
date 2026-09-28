import { PublicKey, TransactionInstruction } from "@solana/web3.js";
import type { V4DeploymentReview } from "./v4-game-activation.ts";
import type { V4ReferralStats } from "./v4-referral-stats.ts";

const encoder = new TextEncoder();
const expectedAccounts = [
  ["escrow", true, false], ["epoch", false, false],
  ["owner_volume", true, false], ["referrer", true, false],
];

/** Build one wallet-paid delivery to the immutable on-chain recipient.
 * The claim ABI comes from the exact IDL bytes checked by deployment review. */
export async function prepareV4ReferralClaim(input: {
  deployment: V4DeploymentReview;
  stats: V4ReferralStats;
  referrer: PublicKey;
  awardAddress: PublicKey;
}): Promise<TransactionInstruction> {
  const { deployment, stats, referrer, awardAddress } = input;
  const programId = deployment.review.programId;
  if (referrer.equals(PublicKey.default) || !stats.referrer.equals(referrer) ||
      !stats.escrow.equals(PublicKey.findProgramAddressSync([
        encoder.encode("referral_escrow_v4"),
        deployment.review.campaignIdHash,
      ], programId)[0])) {
    throw new Error("V4 award campaign differs from the reviewed deployment.");
  }
  const award = stats.payableAwards.find((item) =>
    item.address.equals(awardAddress));
  if (!award || award.amount <= 0n) {
    throw new Error("This V4 award is no longer payable.");
  }
  let idl: { address?: string; instructions?: Array<{
    name: string; discriminator: number[]; args: unknown[];
    accounts: Array<{ name: string; writable?: boolean; signer?: boolean }>;
  }> };
  try { idl = JSON.parse(new TextDecoder().decode(
    deployment.review.idlBytes)); }
  catch { throw new Error("Reviewed V4 award IDL is invalid."); }
  const instruction = idl.instructions?.find((item) =>
    item.name === "claim_owner_award_v4");
  const discriminator = new Uint8Array(await crypto.subtle.digest("SHA-256",
    encoder.encode("global:claim_owner_award_v4"))).subarray(0, 8);
  if (idl.address !== programId.toBase58() || !instruction ||
      JSON.stringify(instruction.discriminator) !==
        JSON.stringify([...discriminator]) ||
      !Array.isArray(instruction.args) || instruction.args.length !== 0 ||
      JSON.stringify(instruction.accounts?.map((account) => [
        account.name, !!account.writable, !!account.signer,
      ])) !== JSON.stringify(expectedAccounts)) {
    throw new Error("Reviewed V4 award claim ABI differs.");
  }
  return new TransactionInstruction({ programId,
    keys: [
      { pubkey: stats.escrow, isWritable: true, isSigner: false },
      { pubkey: award.epoch, isWritable: false, isSigner: false },
      { pubkey: award.address, isWritable: true, isSigner: false },
      { pubkey: referrer, isWritable: true, isSigner: false },
    ], data: Buffer.from(discriminator) });
}
