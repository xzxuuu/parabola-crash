export type ReferralPageView = "current" | "legacy";

export function referralPageSections(view: ReferralPageView) {
  return view === "legacy"
    ? { share: false, onchainBinding: false, awards: false, legacyActivity: true }
    : { share: true, onchainBinding: true, awards: true, legacyActivity: false };
}
