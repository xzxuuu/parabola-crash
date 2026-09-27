import { createHash } from "node:crypto";
import { Connection, PublicKey, type AccountInfo } from "@solana/web3.js";
import { decodeBet, decodePlayBet, decodeRound, decodeVault, PLAY_BET_ACCOUNT_BYTES, WALLET_BET_ACCOUNT_BYTES, type DecodedBet, type DecodedRound } from "./solana.ts";
import { BET_V4_ACCOUNT_BYTES, PLAY_BET_V4_ACCOUNT_BYTES,
  decodeBetV4, decodePlayBetV4 } from "./referral-v4-settlement.ts";
import type { EngineStore } from "./store.ts";

const MAX_BETS_PER_ROUND = 4096;
// Keep the account batch and costly filtered Bet scans bounded as history grows.
const WINDOW_ROUNDS = 16;
const MAX_BET_SCANS_PER_SNAPSHOT = 4;
const CACHE_MS = 60_000;
const SNAPSHOT_CACHE_MS = 60_000;
const RATE_LIMIT_BACKOFF_MS = 60_000;
const RATE_LIMIT_REASON = "Solana RPC rate-limited bankroll verification; retry when its quota recovers";
const BPS = 10_000n;
const PRICE_PPM = 1_000_000n;
const BET_DISCRIMINATOR = createHash("sha256").update("account:Bet").digest().subarray(0, 8);
const PLAY_BET_DISCRIMINATOR = createHash("sha256").update("account:PlayBet").digest().subarray(0, 8);
const BET_V4_DISCRIMINATOR = createHash("sha256").update("account:BetV4").digest().subarray(0, 8);
const PLAY_BET_V4_DISCRIMINATOR = createHash("sha256").update("account:PlayBetV4").digest().subarray(0, 8);

function u64le(value: bigint): Buffer {
  if (value < 0n || value > 0xffff_ffff_ffff_ffffn) throw new Error("round or bet number is outside u64");
  const result = Buffer.alloc(8);
  result.writeBigUInt64LE(value);
  return result;
}

export interface RoundEarnings {
  roundId: string;
  roundAddress: string;
  state: "revealed" | "cancelled";
  betCount: number;
  playerStakesLamports: string;
  playerPayoutsLamports: string;
  protocolFeesLamports: string;
  operatorBondSlashedLamports: string;
  netToSharesLamports: string;
}

export interface BankrollSnapshot {
  source: "confirmed-solana-accounts";
  programId: string;
  vaultAddress: string;
  asOfSlot: string;
  share: {
    navLamports: string;
    supply: string;
    priceNumeratorLamports: string;
    priceDenominatorShares: string;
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
    rounds: RoundEarnings[];
    netToSharesLamports: string | null;
    playerStakesLamports: string | null;
    playerPayoutsLamports: string | null;
    protocolFeesLamports: string | null;
    operatorBondSlashedLamports: string | null;
    reason?: string;
    truncatedReason?: string;
  };
}

export class IncompleteRoundHistoryError extends Error {
  constructor(roundId: string) {
    super(`round ${roundId} bet accounts are incomplete; archival transaction data is needed`);
  }
}

export class IncompleteRoundIndexError extends Error {
  constructor(roundId: string) {
    super(`on-chain Round account for round ${roundId} is unavailable; archival data may be needed`);
  }
}

export class BankrollRpcRateLimitedError extends Error {
  constructor() { super(RATE_LIMIT_REASON); }
}

class UnsettledRoundError extends Error {
  constructor(roundId: string) {
    super(`round ${roundId} is still open or has unsettled bets`);
  }
}

class BetScanBudgetError extends Error {
  constructor() {
    super(`verified Bet scan budget reached; earlier rounds omitted`);
  }
}

function rpcRateLimited(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /\b429\b|too many requests|rate.?limit/i.test(message);
}

function verificationReason(error: unknown): string {
  if (error instanceof IncompleteRoundHistoryError || error instanceof IncompleteRoundIndexError ||
      error instanceof UnsettledRoundError || error instanceof BetScanBudgetError) return error.message;
  if (rpcRateLimited(error)) return RATE_LIMIT_REASON;
  return "on-chain Round or Bet account verification is unavailable from this RPC; retry or use archival data";
}

/** Exact vault share price. It is a vault-wide price change, not a depositor's personal ROI. */
export function sharePrice(navLamports: bigint, shares: bigint) {
  if (navLamports < 0n || shares < 0n) throw new Error("negative vault accounting value");
  if (shares === 0n) return { pricePpm: null, returnPpm: null };
  return {
    pricePpm: (navLamports * PRICE_PPM / shares).toString(),
    returnPpm: ((navLamports - shares) * PRICE_PPM / shares).toString(),
  };
}

export function summarizeSettledRound(input: {
  roundId: string;
  roundAddress: string;
  state: "revealed" | "cancelled";
  totalStakes: bigint;
  outstandingBets: bigint;
  crashBps: number;
  protocolFeeBps: number;
  bets: Pick<DecodedBet, "stake" | "payout" | "maxPayout" | "maxCashoutBps" | "requestedBps" | "settled">[];
}): RoundEarnings {
  if (input.outstandingBets !== 0n || input.bets.length > MAX_BETS_PER_ROUND) {
    throw new IncompleteRoundHistoryError(input.roundId);
  }
  if (!Number.isInteger(input.protocolFeeBps) || input.protocolFeeBps < 0 || input.protocolFeeBps > 50) {
    throw new Error("on-chain protocol fee is invalid");
  }
  let stakes = 0n;
  let payouts = 0n;
  let fees = 0n;
  let slash = 0n;
  for (const bet of input.bets) {
    if (!bet.settled || bet.stake <= 0n || bet.payout < 0n || bet.maxPayout < bet.payout ||
      !Number.isInteger(bet.maxCashoutBps) || !Number.isInteger(bet.requestedBps) ||
      bet.maxCashoutBps < 10_000 || bet.requestedBps < 0 || bet.requestedBps > bet.maxCashoutBps ||
      bet.maxPayout !== bet.stake * BigInt(bet.maxCashoutBps) / BPS) {
      throw new IncompleteRoundHistoryError(input.roundId);
    }
    const expectedPayout = input.state === "cancelled"
      ? bet.requestedBps > 0 ? bet.stake * BigInt(bet.requestedBps) / BPS : bet.stake
      : bet.requestedBps > 0 && bet.requestedBps <= input.crashBps
        ? bet.stake * BigInt(bet.requestedBps) / BPS : 0n;
    if (bet.payout !== expectedPayout) throw new IncompleteRoundHistoryError(input.roundId);
    stakes += bet.stake;
    payouts += bet.payout;
    if (input.state === "revealed" && bet.payout === 0n) {
      fees += bet.stake * BigInt(input.protocolFeeBps) / BPS;
    }
    if (input.state === "cancelled") slash += bet.maxPayout;
  }
  // Players may close settled Bet accounts to reclaim rent. The Round's
  // immutable stake total detects every missing positive-stake account.
  if (stakes !== input.totalStakes) throw new IncompleteRoundHistoryError(input.roundId);
  return {
    roundId: input.roundId,
    roundAddress: input.roundAddress,
    state: input.state,
    betCount: input.bets.length,
    playerStakesLamports: stakes.toString(),
    playerPayoutsLamports: payouts.toString(),
    protocolFeesLamports: fees.toString(),
    operatorBondSlashedLamports: slash.toString(),
    netToSharesLamports: (stakes - payouts - fees + slash).toString(),
  };
}

export class OnchainBankrollMetrics {
  private readonly connection: Connection;
  private readonly programId: PublicKey;
  private readonly vaultAddress: PublicKey;
  private readonly now: () => number;
  private readonly cache = new Map<string, { at: number; pending: boolean; promise: Promise<RoundEarnings> }>();
  private snapshotCache: { at: number; ttlMs: number; pending: boolean; promise: Promise<BankrollSnapshot> } | null = null;
  private rateLimitUntil = 0;

  constructor(connection: Connection, programId: PublicKey, vaultAddress: PublicKey, _store: EngineStore,
    now: () => number = Date.now) {
    this.connection = connection;
    this.programId = programId;
    this.vaultAddress = vaultAddress;
    this.now = now;
  }

  snapshot(): Promise<BankrollSnapshot> {
    const cached = this.snapshotCache;
    if (cached && (cached.pending || this.now() - cached.at < cached.ttlMs)) return cached.promise;
    if (this.now() < this.rateLimitUntil) return Promise.reject(new BankrollRpcRateLimitedError());
    const entry = { at: this.now(), ttlMs: SNAPSHOT_CACHE_MS, pending: true,
      promise: this.readSnapshot().catch((error) => {
        if (rpcRateLimited(error)) throw new BankrollRpcRateLimitedError();
        throw error;
      }) };
    this.snapshotCache = entry;
    void entry.promise.then(
      (result) => {
        entry.pending = false;
        entry.at = this.now();
        if (result.house.reason === RATE_LIMIT_REASON || result.house.truncatedReason === RATE_LIMIT_REASON) {
          entry.ttlMs = RATE_LIMIT_BACKOFF_MS;
        }
      },
      (error) => {
        if (rpcRateLimited(error)) this.rateLimitUntil = this.now() + RATE_LIMIT_BACKOFF_MS;
        if (this.snapshotCache === entry) this.snapshotCache = null;
      },
    );
    return entry.promise;
  }

  private async readSnapshot(): Promise<BankrollSnapshot> {
    const head = await this.connection.getAccountInfoAndContext(this.vaultAddress, "confirmed");
    if (!head.value || !head.value.owner.equals(this.programId)) throw new Error("on-chain vault is unavailable");
    let account = head.value;
    let asOfSlot = head.context.slot;
    let vault = decodeVault(account.data);
    let selected: bigint[] = [];
    let addresses: PublicKey[] = [];
    let roundAccounts: Array<AccountInfo<Buffer> | null> = [];
    let batchError: unknown = null;
    try {
      // The first read discovers IDs. A second, atomic RPC account batch gives
      // NAV and Round states at one bank slot. Retry if a round opened between
      // the discovery read and the batch.
      for (let attempt = 0; attempt < 3; attempt += 1) {
        selected = this.selectRecentRounds(vault.nextRoundId);
        addresses = selected.map((id) => this.roundAddress(id));
        const batch = await this.connection.getMultipleAccountsInfoAndContext([this.vaultAddress, ...addresses], {
          commitment: "confirmed", minContextSlot: asOfSlot,
        });
        if (batch.value.length !== addresses.length + 1 || !batch.value[0] ||
            !batch.value[0].owner.equals(this.programId)) throw new Error("incomplete Vault and Round RPC batch");
        const nextAccount = batch.value[0];
        const nextVault = decodeVault(nextAccount.data);
        account = nextAccount;
        asOfSlot = batch.context.slot;
        if (nextVault.nextRoundId === vault.nextRoundId) {
          vault = nextVault;
          roundAccounts = batch.value.slice(1);
          break;
        }
        vault = nextVault;
        if (attempt === 2) throw new Error("vault round counter changed during bankroll verification");
      }
    } catch (error) {
      // A failed history batch does not make the previously confirmed Vault
      // balance invalid. The house figure stays unavailable with a safe reason.
      batchError = error;
    }
    if (!Number.isSafeInteger(account.lamports) || account.lamports < 0) {
      throw new Error("vault balance exceeds safe integer range of the configured RPC client");
    }
    const rent = await this.connection.getMinimumBalanceForRentExemption(account.data.length, "confirmed");
    const nav = BigInt(account.lamports) - BigInt(rent) - vault.unsettledStakes - vault.accruedFees - vault.operatorBond;
    if (nav < 0n) throw new Error("vault accounting exceeds account lamports");
    const price = sharePrice(nav, vault.totalShares);
    const latestOpenedRoundId = vault.nextRoundId > 0n ? (vault.nextRoundId - 1n).toString() : null;
    const base: BankrollSnapshot = {
      source: "confirmed-solana-accounts",
      programId: this.programId.toBase58(),
      vaultAddress: this.vaultAddress.toBase58(),
      asOfSlot: String(asOfSlot),
      share: {
        navLamports: nav.toString(),
        supply: vault.totalShares.toString(),
        priceNumeratorLamports: nav.toString(),
        priceDenominatorShares: vault.totalShares.toString(),
        ...price,
        pendingSettlement: vault.unsettledStakes !== 0n,
        basis: "initial-one-lamport-per-share",
      },
      house: {
        status: "unavailable",
        windowLimit: WINDOW_ROUNDS,
        allHistory: false,
        latestOpenedRoundId,
        pendingNewestRoundId: null,
        newestIncludedRoundId: null,
        oldestIncludedRoundId: null,
        rounds: [],
        netToSharesLamports: null,
        playerStakesLamports: null,
        playerPayoutsLamports: null,
        protocolFeesLamports: null,
        operatorBondSlashedLamports: null,
      },
    };
    try {
      if (batchError) throw batchError;
      if (vault.active && (vault.nextRoundId === 0n || vault.activeRoundId !== vault.nextRoundId - 1n)) {
        throw new Error("on-chain active round does not match the newest round");
      }
      const rounds: RoundEarnings[] = [];
      const scanBudget = { remaining: MAX_BET_SCANS_PER_SNAPSHOT };
      let pendingNewestRoundId: string | null = null;
      let truncatedReason: string | undefined;
      for (let index = 0; index < selected.length; index += 1) {
        const id = selected[index];
        const address = addresses[index];
        try {
          const roundAccount = roundAccounts[index];
          if (!roundAccount || !roundAccount.owner.equals(this.programId)) {
            throw new IncompleteRoundIndexError(id.toString());
          }
          const data = decodeRound(roundAccount.data);
          if (!data.vault.equals(this.vaultAddress) || data.id !== id) {
            throw new Error("on-chain Round PDA data mismatch");
          }
          if (index === 0 && vault.active && data.state === 0) {
            pendingNewestRoundId = id.toString();
            continue;
          }
          if (index === 0 && (data.state === 1 || data.state === 2) && data.outstandingBets > 0n &&
              vault.unsettledStakes > 0n) {
            // The final claims still change NAV. Exclude exactly this newest
            // terminal round until all of its bets settle, preserving an older
            // contiguous realized window instead of showing a temporary dash.
            pendingNewestRoundId = id.toString();
            continue;
          }
          if (data.state !== 1 && data.state !== 2 || data.outstandingBets !== 0n) {
            throw new UnsettledRoundError(id.toString());
          }
          const state = data.state === 1 ? "revealed" : "cancelled";
          const result = data.totalStakes === 0n
            ? summarizeSettledRound({
              roundId: id.toString(), roundAddress: address.toBase58(), state,
              totalStakes: 0n, outstandingBets: 0n, crashBps: data.crashBps,
              protocolFeeBps: vault.protocolFeeBps, bets: [],
            })
            : await this.cachedRound(id, address, data, roundAccount.data, asOfSlot, vault.protocolFeeBps, scanBudget);
          rounds.push(result);
        } catch (error) {
          if (rounds.length === 0) throw error;
          truncatedReason = verificationReason(error);
          break;
        }
      }
      const sum = (field: "netToSharesLamports" | "playerStakesLamports" | "playerPayoutsLamports" | "protocolFeesLamports" | "operatorBondSlashedLamports") =>
        rounds.reduce((total, round) => total + BigInt(round[field]), 0n).toString();
      base.house = {
        status: "complete", windowLimit: WINDOW_ROUNDS,
        allHistory: !pendingNewestRoundId && !truncatedReason && (selected.length === 0 || selected.at(-1) === 0n),
        latestOpenedRoundId, pendingNewestRoundId, rounds,
        newestIncludedRoundId: rounds[0]?.roundId ?? null,
        oldestIncludedRoundId: rounds.at(-1)?.roundId ?? null,
        netToSharesLamports: sum("netToSharesLamports"),
        playerStakesLamports: sum("playerStakesLamports"),
        playerPayoutsLamports: sum("playerPayoutsLamports"),
        protocolFeesLamports: sum("protocolFeesLamports"),
        operatorBondSlashedLamports: sum("operatorBondSlashedLamports"),
        ...(truncatedReason ? { truncatedReason } : {}),
      };
    } catch (error) {
      base.house.reason = verificationReason(error);
    }
    return base;
  }

  private selectRecentRounds(nextRoundId: bigint): bigint[] {
    const selected: bigint[] = [];
    let cursor = nextRoundId;
    while (cursor > 0n && selected.length < WINDOW_ROUNDS) {
      cursor -= 1n;
      selected.push(cursor);
    }
    return selected;
  }

  private roundAddress(id: bigint): PublicKey {
    return PublicKey.findProgramAddressSync([Buffer.from("round"), u64le(id)], this.programId)[0];
  }

  private cachedRound(id: bigint, address: PublicKey, data: DecodedRound, roundBytes: Buffer, minimumSlot: number, feeBps: number,
    scanBudget: { remaining: number }): Promise<RoundEarnings> {
    // A confirmed Round may change after a reorg or validator reset. A prior
    // verification applies only to the exact account bytes and fee policy.
    const key = `${id}:${feeBps}:${createHash("sha256").update(roundBytes).digest("hex")}`;
    const existing = this.cache.get(key);
    if (existing && (existing.pending || this.now() - existing.at < CACHE_MS)) return existing.promise;
    if (scanBudget.remaining === 0) throw new BetScanBudgetError();
    scanBudget.remaining -= 1;
    const promise = this.readRound(id, address, data, minimumSlot, feeBps);
    const entry = { at: this.now(), pending: true, promise };
    this.cache.set(key, entry);
    void promise.then(
      () => { if (this.cache.get(key) === entry) { entry.pending = false; entry.at = this.now(); } },
      () => { if (this.cache.get(key) === entry) this.cache.delete(key); },
    );
    for (const id of this.cache.keys()) {
      if (this.cache.size <= WINDOW_ROUNDS) break;
      if (id !== key) this.cache.delete(id);
    }
    return promise;
  }

  private async readRound(id: bigint, roundAddress: PublicKey, data: DecodedRound, minimumSlot: number, feeBps: number): Promise<RoundEarnings> {
    const accounts = await this.connection.getProgramAccounts(this.programId, {
      commitment: "confirmed",
      minContextSlot: minimumSlot,
      // Every supported wager generation stores Round as its first field.
      // One filtered scan keeps the stake total coherent across upgrades.
      filters: [{ memcmp: { offset: 8, bytes: roundAddress.toBase58() } }],
    });
    if (accounts.length > MAX_BETS_PER_ROUND) throw new Error("round exceeds the on-chain bet cap");
    const bets = accounts.map(({ pubkey, account }) => {
      if (!account.owner.equals(this.programId)) throw new Error("invalid Bet owner in on-chain scan");
      if (account.data.length === WALLET_BET_ACCOUNT_BYTES &&
        account.data.subarray(0, 8).equals(BET_DISCRIMINATOR)) {
        const bet = decodeBet(account.data);
        if (!bet.round.equals(roundAddress)) throw new Error("Bet round differs from scan filter");
        const expected = PublicKey.findProgramAddressSync([
          Buffer.from("bet"), roundAddress.toBuffer(), bet.player.toBuffer(), u64le(bet.nonce),
        ], this.programId)[0];
        if (!pubkey.equals(expected)) throw new Error("Bet account differs from derived PDA");
        return bet;
      }
      if (account.data.length === PLAY_BET_ACCOUNT_BYTES &&
        account.data.subarray(0, 8).equals(PLAY_BET_DISCRIMINATOR)) {
        const bet = decodePlayBet(account.data);
        if (!bet.round.equals(roundAddress)) throw new Error("PlayBet round differs from scan filter");
        const expected = PublicKey.findProgramAddressSync([
          Buffer.from("play_bet"), roundAddress.toBuffer(), bet.player.toBuffer(),
        ], this.programId)[0];
        if (!pubkey.equals(expected)) throw new Error("PlayBet differs from derived PDA");
        return bet;
      }
      if (account.data.length === BET_V4_ACCOUNT_BYTES &&
        account.data.subarray(0, 8).equals(BET_V4_DISCRIMINATOR)) {
        const bet = decodeBetV4(account.data);
        if (!bet.round.equals(roundAddress)) throw new Error("BetV4 round differs from scan filter");
        const expected = PublicKey.findProgramAddressSync([
          Buffer.from("bet_v4"), roundAddress.toBuffer(), bet.player.toBuffer(), u64le(bet.nonce),
        ], this.programId)[0];
        if (!pubkey.equals(expected)) throw new Error("BetV4 differs from derived PDA");
        return bet;
      }
      if (account.data.length === PLAY_BET_V4_ACCOUNT_BYTES &&
        account.data.subarray(0, 8).equals(PLAY_BET_V4_DISCRIMINATOR)) {
        const bet = decodePlayBetV4(account.data);
        if (!bet.round.equals(roundAddress)) throw new Error("PlayBetV4 round differs from scan filter");
        const expected = PublicKey.findProgramAddressSync([
          Buffer.from("play_bet_v4"), roundAddress.toBuffer(), bet.player.toBuffer(),
        ], this.programId)[0];
        if (!pubkey.equals(expected)) throw new Error("PlayBetV4 differs from derived PDA");
        return bet;
      }
      throw new Error("invalid Bet generation in on-chain scan");
    });
    const state = data.state === 1 ? "revealed" : "cancelled";
    return summarizeSettledRound({
      roundId: id.toString(), roundAddress: roundAddress.toBase58(), state,
      totalStakes: data.totalStakes, outstandingBets: data.outstandingBets,
      crashBps: data.crashBps, protocolFeeBps: feeBps, bets,
    });
  }
}
