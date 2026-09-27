import { createHash } from "node:crypto";
import { PublicKey, type Connection } from "@solana/web3.js";
import { OWNER_EPOCH_VOLUME_V4_ACCOUNT_BYTES,
  PLAY_BET_V4_ACCOUNT_BYTES } from "./referral-v4-settlement.ts";

/** Source-only admission math for a future V4 Play Balance relay. The current
 * V2 relay does not import this module. A production route must reserve the
 * quoted amount atomically in durable storage before signing a placement. */
export interface V4PlaySponsorRentQuote {
  playBetRentLamports: bigint;
  firstOwnerEpochRentLamports: bigint;
  grossRentLamports: bigint;
  firstOwnerInEpoch: boolean;
  ownerVolumeAddress: string;
}

export interface V4PlaySponsorBudget {
  maxDailyGrossRentLamports: bigint;
  usedDailyGrossRentLamports: bigint;
  maxCampaignGrossRentLamports: bigint;
  usedCampaignGrossRentLamports: bigint;
  maxOutstandingRentLamports: bigint;
  outstandingRentLamports: bigint;
  maxUniqueOwnersPerEpoch: number;
  admittedUniqueOwnersThisEpoch: number;
}

const U64_MAX = (1n << 64n) - 1n;
const OWNER_DISC = createHash("sha256").update("account:OwnerEpochVolumeV4")
  .digest().subarray(0, 8);

function u64(value: bigint): Buffer {
  if (value < 0n || value > U64_MAX) throw new Error("invalid V4 sponsor epoch index");
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64LE(value);
  return bytes;
}

function rent(value: number, label: string): bigint {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`invalid V4 sponsor ${label} rent quote`);
  }
  return BigInt(value);
}

/** Quote both account rents and identify the canonical first-owner receipt.
 * A first-owner quote may become an overestimate if another placement wins a
 * race; conservative over-reservation is safe. */
export async function quoteV4PlaySponsorRent(
  connection: Pick<Connection, "getMinimumBalanceForRentExemption" | "getAccountInfo">,
  programId: PublicKey, escrow: PublicKey, epoch: PublicKey,
  epochIndex: bigint, player: PublicKey,
): Promise<V4PlaySponsorRentQuote> {
  const [ownerVolumeAddress, bump] = PublicKey.findProgramAddressSync([
    Buffer.from("referral_owner_epoch_v4"), escrow.toBuffer(),
    u64(epochIndex), player.toBuffer(),
  ], programId);
  const [playRent, ownerRent, existing] = await Promise.all([
    connection.getMinimumBalanceForRentExemption(PLAY_BET_V4_ACCOUNT_BYTES, "confirmed"),
    connection.getMinimumBalanceForRentExemption(OWNER_EPOCH_VOLUME_V4_ACCOUNT_BYTES, "confirmed"),
    connection.getAccountInfo(ownerVolumeAddress, "confirmed"),
  ]);
  const playBetRentLamports = rent(playRent, "PlayBetV4");
  const ownerVolumeRentLamports = rent(ownerRent, "OwnerEpochVolumeV4");
  if (existing && (existing.executable || !existing.owner.equals(programId) ||
      existing.data.length !== OWNER_EPOCH_VOLUME_V4_ACCOUNT_BYTES ||
      !existing.data.subarray(0, 8).equals(OWNER_DISC) ||
      !existing.data.subarray(8, 40).equals(escrow.toBuffer()) ||
      !existing.data.subarray(40, 72).equals(epoch.toBuffer()) ||
      !existing.data.subarray(72, 104).equals(player.toBuffer()) ||
      existing.data[201] !== bump)) {
    throw new Error("V4 sponsor owner receipt is not a canonical OwnerEpochVolumeV4 account");
  }
  const firstOwnerInEpoch = existing === null;
  const firstOwnerEpochRentLamports = firstOwnerInEpoch ? ownerVolumeRentLamports : 0n;
  return { playBetRentLamports, firstOwnerEpochRentLamports,
    grossRentLamports: playBetRentLamports + firstOwnerEpochRentLamports,
    firstOwnerInEpoch, ownerVolumeAddress: ownerVolumeAddress.toBase58() };
}

/** Gross daily/campaign admissions include both rents. Outstanding float
 * includes only temporary PlayBet rent; permanent owner rent is never released.
 * Persist and reserve the next counters atomically; this pure check alone is
 * not a concurrency-safe ledger. */
export function assertV4PlaySponsorBudget(
  quote: V4PlaySponsorRentQuote, budget: V4PlaySponsorBudget | null | undefined,
): V4PlaySponsorBudget {
  if (!budget) throw new Error("V4 Play sponsor budget is required before placement");
  const values = [
    budget.maxDailyGrossRentLamports, budget.usedDailyGrossRentLamports,
    budget.maxCampaignGrossRentLamports, budget.usedCampaignGrossRentLamports,
    budget.maxOutstandingRentLamports, budget.outstandingRentLamports,
    quote.playBetRentLamports, quote.firstOwnerEpochRentLamports, quote.grossRentLamports,
  ];
  if (values.some((value) => typeof value !== "bigint" || value < 0n || value > U64_MAX) ||
      quote.playBetRentLamports === 0n ||
      quote.grossRentLamports !== quote.playBetRentLamports + quote.firstOwnerEpochRentLamports ||
      typeof quote.firstOwnerInEpoch !== "boolean" ||
      (quote.firstOwnerInEpoch ? quote.firstOwnerEpochRentLamports === 0n : quote.firstOwnerEpochRentLamports !== 0n) ||
      !Number.isSafeInteger(budget.maxUniqueOwnersPerEpoch) ||
      budget.maxUniqueOwnersPerEpoch < 1 || budget.maxUniqueOwnersPerEpoch > 1_024 ||
      !Number.isSafeInteger(budget.admittedUniqueOwnersThisEpoch) ||
      budget.admittedUniqueOwnersThisEpoch < 0) {
    throw new Error("V4 Play sponsor budget or rent quote is invalid");
  }
  const nextDaily = budget.usedDailyGrossRentLamports + quote.grossRentLamports;
  const nextCampaign = budget.usedCampaignGrossRentLamports + quote.grossRentLamports;
  const nextOutstanding = budget.outstandingRentLamports + quote.playBetRentLamports;
  const nextOwners = budget.admittedUniqueOwnersThisEpoch + Number(quote.firstOwnerInEpoch);
  if (nextDaily > budget.maxDailyGrossRentLamports ||
      nextCampaign > budget.maxCampaignGrossRentLamports ||
      nextOutstanding > budget.maxOutstandingRentLamports ||
      nextOwners > budget.maxUniqueOwnersPerEpoch) {
    throw new Error("V4 Play sponsor rent admission exceeds a durable budget cap");
  }
  return { ...budget, usedDailyGrossRentLamports: nextDaily,
    usedCampaignGrossRentLamports: nextCampaign,
    outstandingRentLamports: nextOutstanding,
    admittedUniqueOwnersThisEpoch: nextOwners };
}
