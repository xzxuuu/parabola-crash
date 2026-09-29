export interface BankrollMetricsResponse {
  source: "confirmed-solana-accounts";
  programId: string;
  vaultAddress: string;
  asOfSlot: string;
  share: {
    navLamports: string;
    supply: string;
    pricePpm: string | null;
    returnPpm: string | null;
    pendingSettlement: boolean;
    basis: "initial-one-lamport-per-share";
  };
  house: {
    status: "complete" | "unavailable";
    windowLimit: number;
    allHistory: boolean;
    latestOpenedRoundId: string | null;
    pendingNewestRoundId: string | null;
    newestIncludedRoundId: string | null;
    oldestIncludedRoundId: string | null;
    rounds: Array<{ roundId: string; roundAddress: string; betCount: number }>;
    netToSharesLamports: string | null;
    playerStakesLamports: string | null;
    playerPayoutsLamports: string | null;
    protocolFeesLamports: string | null;
    operatorBondSlashedLamports: string | null;
    reason?: string;
    truncatedReason?: string;
  };
}

/** A verified window is not a lifetime earnings figure unless the scan says so. */
export function houseCoverageLabel(house: BankrollMetricsResponse["house"]): string {
  if (house.status !== "complete") return "VERIFICATION UNAVAILABLE";
  if (house.rounds.length === 0) return house.allHistory
    ? "NO SETTLED ROUNDS" : "NO VERIFIED SETTLED ROUNDS · PARTIAL HISTORY";
  const newest = house.rounds[0]!.roundId;
  const oldest = house.rounds[house.rounds.length - 1]!.roundId;
  const range = `#${oldest}${newest === oldest ? "" : `–#${newest}`}`;
  return house.allHistory
    ? `ALL SETTLED ROUNDS ${range}`
    : `VERIFIED ROUNDS ${range} · PARTIAL HISTORY`;
}

function signedInteger(text: string): bigint {
  if (!/^-?(0|[1-9]\d*)$/.test(text)) throw new Error("invalid signed on-chain amount");
  return BigInt(text);
}

export function formatSignedSol(lamports: string | null, digits = 4): string {
  if (lamports === null) return "—";
  try {
    if (!Number.isInteger(digits) || digits < 0 || digits > 9) throw new Error("invalid precision");
    const value = signedInteger(lamports);
    const sign = value < 0n ? "−" : value > 0n ? "+" : "";
    const absolute = value < 0n ? -value : value;
    const whole = (absolute / 1_000_000_000n).toLocaleString("en-US");
    const fraction = (absolute % 1_000_000_000n).toString().padStart(9, "0").slice(0, digits);
    return `${sign}${whole}${digits > 0 ? `.${fraction}` : ""} SOL`;
  } catch { return "—"; }
}

export function formatShareReturn(returnPpm: string | null): string {
  if (returnPpm === null) return "—";
  try {
    const value = signedInteger(returnPpm);
    const sign = value < 0n ? "−" : value > 0n ? "+" : "";
    const absolute = value < 0n ? -value : value;
    return `${sign}${absolute / 10_000n}.${(absolute % 10_000n).toString().padStart(4, "0")}%`;
  } catch { return "—"; }
}

/** Current redemption estimate; Position stores shares but no personal deposit cost basis. */
export function currentClaimLamports(positionShares: string | null, navLamports: string, supply: string): string | null {
  if (positionShares === null) return null;
  try {
    const shares = signedInteger(positionShares);
    const nav = signedInteger(navLamports);
    const total = signedInteger(supply);
    if (shares < 0n || nav < 0n || total < 0n || shares > total) return null;
    if (total === 0n) return shares === 0n ? "0" : null;
    return (shares * nav / total).toString();
  } catch { return null; }
}

export function normalizeBankrollMetrics(raw: unknown): BankrollMetricsResponse {
  if (!raw || typeof raw !== "object") throw new Error("bankroll metrics response is invalid");
  const value = raw as Record<string, unknown>;
  const share = value.share as Record<string, unknown> | undefined;
  const house = value.house as Record<string, unknown> | undefined;
  if (value.source !== "confirmed-solana-accounts" || !share || !house ||
    typeof value.programId !== "string" || typeof value.vaultAddress !== "string" ||
    typeof value.asOfSlot !== "string" || !/^\d+$/.test(value.asOfSlot) ||
    typeof share.navLamports !== "string" || !/^\d+$/.test(share.navLamports) ||
    typeof share.supply !== "string" || !/^\d+$/.test(share.supply) ||
    (share.returnPpm !== null && (typeof share.returnPpm !== "string" || !/^-?\d+$/.test(share.returnPpm))) ||
    (share.pricePpm !== null && (typeof share.pricePpm !== "string" || !/^\d+$/.test(share.pricePpm))) ||
    typeof share.pendingSettlement !== "boolean" || share.basis !== "initial-one-lamport-per-share" ||
    (house.status !== "complete" && house.status !== "unavailable") ||
    typeof house.windowLimit !== "number" || !Number.isSafeInteger(house.windowLimit) ||
    (house.latestOpenedRoundId !== null && (typeof house.latestOpenedRoundId !== "string" || !/^\d+$/.test(house.latestOpenedRoundId))) ||
    (house.pendingNewestRoundId !== null && (typeof house.pendingNewestRoundId !== "string" || !/^\d+$/.test(house.pendingNewestRoundId))) ||
    (house.newestIncludedRoundId !== null && (typeof house.newestIncludedRoundId !== "string" || !/^\d+$/.test(house.newestIncludedRoundId))) ||
    (house.oldestIncludedRoundId !== null && (typeof house.oldestIncludedRoundId !== "string" || !/^\d+$/.test(house.oldestIncludedRoundId))) ||
    !Array.isArray(house.rounds) || typeof house.allHistory !== "boolean" ||
    (house.reason !== undefined && (typeof house.reason !== "string" || house.reason.length === 0)) ||
    (house.truncatedReason !== undefined && (typeof house.truncatedReason !== "string" || house.truncatedReason.length === 0)) ||
    (house.netToSharesLamports !== null && (typeof house.netToSharesLamports !== "string" || !/^-?\d+$/.test(house.netToSharesLamports))) ||
    [house.playerStakesLamports, house.playerPayoutsLamports, house.protocolFeesLamports, house.operatorBondSlashedLamports]
      .some((amount) => amount !== null && (typeof amount !== "string" || !/^\d+$/.test(amount)))) {
    throw new Error("bankroll metrics response is invalid");
  }
  const components = [house.playerStakesLamports, house.playerPayoutsLamports, house.protocolFeesLamports, house.operatorBondSlashedLamports];
  if (house.status === "unavailable" && (house.netToSharesLamports !== null || house.rounds.length !== 0 ||
    house.newestIncludedRoundId !== null || house.oldestIncludedRoundId !== null ||
    house.pendingNewestRoundId !== null || components.some((amount) => amount !== null))) {
    throw new Error("unavailable earnings cannot contain a value");
  }
  if (house.status === "complete" && (house.netToSharesLamports === null || components.some((amount) => amount === null))) {
    throw new Error("complete earnings are missing a value");
  }
  if (house.status === "complete" && house.netToSharesLamports !== null && components.every((amount) => typeof amount === "string") &&
    BigInt(house.netToSharesLamports) !== BigInt(house.playerStakesLamports as string) -
      BigInt(house.playerPayoutsLamports as string) - BigInt(house.protocolFeesLamports as string) +
      BigInt(house.operatorBondSlashedLamports as string)) {
    throw new Error("bankroll earnings components do not reconcile");
  }
  if (house.rounds.length === 0) {
    if (house.newestIncludedRoundId !== null || house.oldestIncludedRoundId !== null) {
      throw new Error("bankroll included round range is invalid");
    }
  } else {
    if (house.newestIncludedRoundId === null || house.oldestIncludedRoundId === null ||
      house.newestIncludedRoundId !== (house.rounds[0] as { roundId?: unknown }).roundId ||
      house.oldestIncludedRoundId !== (house.rounds[house.rounds.length - 1] as { roundId?: unknown }).roundId) {
      throw new Error("bankroll included round range is invalid");
    }
    for (let index = 0; index < house.rounds.length; index += 1) {
      const round = house.rounds[index] as Record<string, unknown> | null;
      if (!round || typeof round !== "object" || typeof round.roundId !== "string" || !/^\d+$/.test(round.roundId) ||
        typeof round.roundAddress !== "string" || !Number.isSafeInteger(round.betCount) || Number(round.betCount) < 0 ||
        (index > 0 && BigInt((house.rounds[index - 1] as { roundId: string }).roundId) !== BigInt(round.roundId) + 1n)) {
        throw new Error("bankroll included rounds are not a contiguous verified range");
      }
    }
    if (house.allHistory && house.oldestIncludedRoundId !== "0") {
      throw new Error("all-history bankroll result must include genesis round");
    }
    if (house.latestOpenedRoundId === null || BigInt(house.newestIncludedRoundId) > BigInt(house.latestOpenedRoundId)) {
      throw new Error("bankroll included round range exceeds the vault sequence");
    }
  }
  if (house.allHistory && house.truncatedReason !== undefined) {
    throw new Error("all-history bankroll result cannot be truncated");
  }
  if (house.pendingNewestRoundId !== null && (house.allHistory ||
    house.pendingNewestRoundId !== house.latestOpenedRoundId ||
    (house.newestIncludedRoundId !== null && BigInt(house.pendingNewestRoundId) !== BigInt(house.newestIncludedRoundId) + 1n))) {
    throw new Error("pending bankroll round must be the newest omitted round");
  }
  return value as unknown as BankrollMetricsResponse;
}
