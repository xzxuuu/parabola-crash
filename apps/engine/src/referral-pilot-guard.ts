/** V3 has a durable receipt index, but its pause/withdraw and award allocation
 * rules do not support a payable public offer. Keep Devnet mutations closed. */
export function assertV3PublicReferralAllowed(network: "devnet" | "localnet"): void {
  if (network === "devnet") {
    throw new Error("paid Devnet referrals remain disabled until V4 closeout and award claims are audited");
  }
}

export function assertV3CampaignCommandAllowed(
  network: "devnet" | "localnet", action: string,
): void {
  if (network === "devnet" &&
      !["status", "disable", "award", "index-catchup"].includes(action)) {
    throw new Error("paid Devnet V3 referral actions remain disabled pending V4 closeout and award claims");
  }
}
