import { V4SponsorLedger, V4_UNBOUND_CAMPAIGN,
  type V4SponsorAdmission } from "./referral-v4-sponsor-ledger.ts";
import { assertVerifiedV4UnboundQuote,
  type VerifiedV4UnboundQuote } from "./v4-unbound-play-quote.ts";

/** Source-only admission boundary. A quote is minted after two independent
 * RPCs check the absent referral binding, exact message, code, and rents.
 * This boundary has no key or transport; later lifecycle stages separately
 * persist a signature and check receipts before any retry. */
export function reserveVerifiedV4UnboundPlacement(ledger: V4SponsorLedger,
  verified: VerifiedV4UnboundQuote,
  nowMs = Date.now()): V4SponsorAdmission {
  assertVerifiedV4UnboundQuote(verified);
  const { inspected, finalizedFloor } = verified;
  const identity = ledger.identity;
  if (identity.genesisHash !== inspected.genesisHash ||
      identity.programId !== inspected.programId ||
      identity.programDataSha256 !== inspected.programDataSha256 ||
      identity.sponsor !== inspected.sponsor ||
      !Object.hasOwn(ledger.limits.campaigns, V4_UNBOUND_CAMPAIGN)) {
    throw new Error("V4 unbound admission identity or budget differs from review");
  }
  return ledger.reserve({
    routeKind: "unbound", campaign: V4_UNBOUND_CAMPAIGN,
    round: inspected.round, owner: inspected.owner,
    // These are explicit sentinels, not a referral accrual or volume account.
    referrer: inspected.owner, epochIndex: 0n,
    playBetAddress: inspected.playBet,
    ownerVolumeAddress: inspected.playBet,
    message: Buffer.from(inspected.message),
    lastValidBlockHeight: verified.lastValidBlockHeight,
    firstOwnerInEpoch: false, ownerRentLamports: 0n,
    playBetRentLamports: verified.playBetRentLamports,
    maximumFeeLamports: inspected.maximumFeeLamports,
    observedSponsorBalanceLamports: verified.observedSponsorBalanceLamports,
    observedSlot: verified.observedSlot,
    observedBlockHeight: verified.observedBlockHeight,
    finalizedFloorSlot: finalizedFloor.finalizedFloorSlot,
    finalizedFloorBlockHeight: finalizedFloor.finalizedFloorBlockHeight,
    finalizedFloorBlockhash: finalizedFloor.finalizedFloorBlockhash,
  }, nowMs);
}
