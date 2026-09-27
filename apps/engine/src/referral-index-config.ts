import type { CampaignPolicy } from "./referral-campaign.ts";
import type { VerifiedProgramDataHashes } from "./programdata-guard.ts";

const SHA256 = /^[0-9a-fA-F]{64}$/;

/** Begin after the reviewed V3 upgrade block. A placement earlier in that
 * same block could still have executed under the old program binary. */
export function referralIndexConfig(
  policy: CampaignPolicy,
  programData: VerifiedProgramDataHashes | null,
  activationSlotText: string | undefined,
  localnetBuildPin: string | undefined,
): { activationSlot: number; reviewedProgramDataSha256: string } {
  if (!activationSlotText || !/^(0|[1-9][0-9]*)$/.test(activationSlotText)) {
    throw new Error("ENGINE_REFERRAL_INDEX_ACTIVATION_SLOT must be an explicit decimal slot");
  }
  const activationSlot = Number(activationSlotText);
  if (!Number.isSafeInteger(activationSlot) || activationSlot < 0 ||
      BigInt(activationSlot) > policy.startsAtSlot) {
    throw new Error("referral index activation slot must be safe and no later than campaign start");
  }
  if (policy.network === "devnet") {
    if (!programData?.reviewedReferralV3Elf ||
        activationSlot !== programData.deploymentSlot + 1) {
      throw new Error("Devnet referral index activation must be the slot after the reviewed V3 upgrade");
    }
    return { activationSlot, reviewedProgramDataSha256: programData.programDataSha256 };
  }
  if (!SHA256.test(localnetBuildPin ?? "")) {
    throw new Error("ENGINE_REFERRAL_INDEX_LOCALNET_PIN_SHA256 must pin the localnet build");
  }
  return { activationSlot, reviewedProgramDataSha256: localnetBuildPin!.toLowerCase() };
}
