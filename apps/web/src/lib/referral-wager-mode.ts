/** A referral link or binding never changes the instruction used for a wager. */
export type ReferralWagerMode = "standard" | "referral-v4";
export type WagerFunding = "wallet" | "play-balance";

// This symbol is deliberately private. A future verifier must be implemented in
// this module before any V4 route can be accepted from a caller or server.
const verifiedRouteBrand: unique symbol = Symbol("verified-v4-referral-wager-routes");

/** The current V2 site has no V4 route verifier, so callers pass null. */
export type VerifiedWagerRoutes = Readonly<{
  [verifiedRouteBrand]: true;
  wallet: boolean;
  playBalance: boolean;
}>;

function trustedRoutes(routes: VerifiedWagerRoutes | null): routes is VerifiedWagerRoutes {
  return routes?.[verifiedRouteBrand] === true;
}

export function availableWagerModes(
  funding: WagerFunding,
  routes: VerifiedWagerRoutes | null,
): readonly ReferralWagerMode[] {
  return trustedRoutes(routes) && routes[funding === "wallet" ? "wallet" : "playBalance"] === true
    ? ["standard", "referral-v4"]
    : ["standard"];
}

export function assertWagerModeAvailable(
  selection: ReferralWagerMode,
  funding: WagerFunding,
  routes: VerifiedWagerRoutes | null,
): void {
  if (!availableWagerModes(funding, routes).includes(selection)) {
    throw new Error("Referral-eligible wagers are unavailable on this deployment. Choose a standard wager instead.");
  }
}

export function canAdvertiseReferralWagers(
  status: { enabled?: boolean; rewardsEnabled?: boolean; campaign?: { acceptingWagers?: boolean } } | null,
  routes: VerifiedWagerRoutes | null,
): boolean {
  return status?.enabled === true && status.rewardsEnabled === true && status.campaign?.acceptingWagers === true &&
    trustedRoutes(routes) && (routes.wallet === true || routes.playBalance === true);
}
