import { createHash } from "node:crypto";
import { Connection, PublicKey, TransactionInstruction, type AccountInfo } from "@solana/web3.js";

/** Source-only BetV4 settlement preparation. This module is intentionally not
 * connected to SolanaGateway, the controller, the served V2 IDL, or any signer.
 * A reviewed V4 binary/IDL gate is required before a caller may broadcast its
 * returned instructions. */
export const BET_V4_ACCOUNT_BYTES = 234;
export const PLAY_BET_V4_ACCOUNT_BYTES = 298;
export const OWNER_EPOCH_VOLUME_V4_ACCOUNT_BYTES = 202;
export const REFERRAL_EPOCH_V4_ACCOUNT_BYTES = 204;
// Pinned to the source-only V4 contract layout, not the served V2 IDL.
export const REFERRAL_ESCROW_V4_ACCOUNT_BYTES = 318;

const ROUND_ACCOUNT_BYTES = 191;
const PLAY_ACCOUNT_BYTES = 81;
const MIN_STAKE = 10_000_000n;
const MAX_STAKE = 10_000_000_000n;
const MIN_TARGET_BPS = 10_103;
const MAX_CRASH_BPS = 1_000_000;
const U64_MAX = (1n << 64n) - 1n;
const U128_MAX = (1n << 128n) - 1n;

function disc(namespace: "account" | "global", name: string): Buffer {
  return createHash("sha256").update(`${namespace}:${name}`).digest().subarray(0, 8);
}

function u64(value: bigint | string): Buffer {
  const integer = BigInt(value);
  if (integer < 0n || integer > U64_MAX) throw new Error("value outside u64");
  const out = Buffer.alloc(8);
  out.writeBigUInt64LE(integer);
  return out;
}

function anchoredAccount(account: AccountInfo<Buffer> | null, program: PublicKey,
  name: string, size: number): Buffer {
  if (!account || account.executable || !account.owner.equals(program) ||
      account.data.length !== size || !account.data.subarray(0, 8).equals(disc("account", name))) {
    throw new Error(`invalid ${name} V4 account owner, discriminator, or length`);
  }
  return account.data;
}

function key(bytes: Buffer, start: number): PublicKey { return new PublicKey(bytes.subarray(start, start + 32)); }
function le64(bytes: Buffer, start: number): bigint { return bytes.readBigUInt64LE(start); }
function le128(bytes: Buffer, start: number): bigint {
  return bytes.readBigUInt64LE(start) + (bytes.readBigUInt64LE(start + 8) << 64n);
}

export interface DecodedBetV4 {
  round: PublicKey;
  player: PublicKey;
  referrer: PublicKey;
  escrow: PublicKey;
  epoch: PublicKey;
  nonce: bigint;
  stake: bigint;
  maxCashoutBps: number;
  maxPayout: bigint;
  requestedBps: number;
  cashoutSlot: bigint;
  placedSlot: bigint;
  payout: bigint;
  referralReserve: bigint;
  settled: boolean;
  bump: number;
}

export function decodeBetV4(data: Buffer): DecodedBetV4 {
  if (data.length !== BET_V4_ACCOUNT_BYTES ||
      !data.subarray(0, 8).equals(disc("account", "BetV4"))) {
    throw new Error("invalid BetV4 discriminator or length");
  }
  const settled = data[232];
  if (settled !== 0 && settled !== 1) throw new Error("invalid BetV4 settled flag");
  const bet: DecodedBetV4 = {
    round: key(data, 8), player: key(data, 40), referrer: key(data, 72),
    escrow: key(data, 104), epoch: key(data, 136),
    nonce: le64(data, 168), stake: le64(data, 176),
    maxCashoutBps: data.readUInt32LE(184), maxPayout: le64(data, 188),
    requestedBps: data.readUInt32LE(196), cashoutSlot: le64(data, 200),
    placedSlot: le64(data, 208), payout: le64(data, 216),
    referralReserve: le64(data, 224), settled: settled === 1, bump: data[233],
  };
  if (bet.stake < MIN_STAKE || bet.stake > MAX_STAKE ||
      bet.maxCashoutBps < MIN_TARGET_BPS || bet.maxCashoutBps > MAX_CRASH_BPS ||
      bet.maxPayout !== bet.stake * BigInt(bet.maxCashoutBps) / 10_000n ||
      (bet.requestedBps !== 0 &&
        (bet.requestedBps < MIN_TARGET_BPS || bet.requestedBps > bet.maxCashoutBps)) ||
      (bet.requestedBps === 0 ? bet.cashoutSlot !== 0n : bet.cashoutSlot === 0n) ||
      (bet.settled === false && bet.payout !== 0n) || bet.placedSlot === 0n ||
      bet.referrer.equals(bet.player)) {
    throw new Error("invalid BetV4 wager fields");
  }
  return bet;
}

export interface DecodedPlayBetV4 {
  round: PublicKey;
  player: PublicKey;
  delegate: PublicKey;
  rentPayer: PublicKey;
  referrer: PublicKey;
  escrow: PublicKey;
  epoch: PublicKey;
  stake: bigint;
  maxCashoutBps: number;
  maxPayout: bigint;
  requestedBps: number;
  cashoutSlot: bigint;
  placedSlot: bigint;
  payout: bigint;
  referralReserve: bigint;
  settledSlot: bigint;
  settled: boolean;
  bump: number;
}

/** Exact source PlayBetV4 layout; never decode a legacy PlayBet as referral volume. */
export function decodePlayBetV4(data: Buffer): DecodedPlayBetV4 {
  if (data.length !== PLAY_BET_V4_ACCOUNT_BYTES ||
      !data.subarray(0, 8).equals(disc("account", "PlayBetV4"))) {
    throw new Error("invalid PlayBetV4 discriminator or length");
  }
  const settled = data[296];
  if (settled !== 0 && settled !== 1) throw new Error("invalid PlayBetV4 settled flag");
  const bet: DecodedPlayBetV4 = {
    round: key(data, 8), player: key(data, 40), delegate: key(data, 72),
    rentPayer: key(data, 104), referrer: key(data, 136),
    escrow: key(data, 168), epoch: key(data, 200),
    stake: le64(data, 232), maxCashoutBps: data.readUInt32LE(240),
    maxPayout: le64(data, 244), requestedBps: data.readUInt32LE(252),
    cashoutSlot: le64(data, 256), placedSlot: le64(data, 264),
    payout: le64(data, 272), referralReserve: le64(data, 280),
    settledSlot: le64(data, 288), settled: settled === 1, bump: data[297],
  };
  if (bet.stake < MIN_STAKE || bet.stake > MAX_STAKE ||
      bet.maxCashoutBps < MIN_TARGET_BPS || bet.maxCashoutBps > MAX_CRASH_BPS ||
      bet.maxPayout !== bet.stake * BigInt(bet.maxCashoutBps) / 10_000n ||
      (bet.requestedBps !== 0 &&
        (bet.requestedBps < MIN_TARGET_BPS || bet.requestedBps > bet.maxCashoutBps)) ||
      (bet.requestedBps === 0 ? bet.cashoutSlot !== 0n : bet.cashoutSlot === 0n) ||
      (!bet.settled && (bet.payout !== 0n || bet.settledSlot !== 0n)) ||
      (bet.settled && bet.settledSlot === 0n) || bet.placedSlot === 0n ||
      bet.referrer.equals(bet.player)) {
    throw new Error("invalid PlayBetV4 wager fields");
  }
  return bet;
}

interface DecodedRoundPrerequisite {
  vault: PublicKey; id: bigint; crashBps: number; state: number;
}

function decodeRoundPrerequisite(data: Buffer): DecodedRoundPrerequisite {
  if (data.length !== ROUND_ACCOUNT_BYTES ||
      !data.subarray(0, 8).equals(disc("account", "Round"))) {
    throw new Error("invalid V4 settlement Round discriminator or length");
  }
  const state = data[189];
  const crashBps = data.readUInt32LE(160);
  if (state > 2 || (state === 1 && (crashBps < 10_000 || crashBps > MAX_CRASH_BPS))) {
    throw new Error("invalid V4 settlement Round state");
  }
  return { vault: key(data, 8), id: le64(data, 40), crashBps, state };
}

interface DecodedEscrowV4Prefix {
  vault: PublicKey; campaignIdHash: Buffer; startsAtSlot: bigint;
  epochLengthSlots: bigint; volumeBps: number; phase: number;
}

function decodeEscrowV4(data: Buffer): DecodedEscrowV4Prefix {
  if (data.length !== REFERRAL_ESCROW_V4_ACCOUNT_BYTES ||
      !data.subarray(0, 8).equals(disc("account", "ReferralEscrowV4"))) {
    throw new Error("invalid ReferralEscrowV4 discriminator or length");
  }
  const value = { vault: key(data, 8), campaignIdHash: data.subarray(104, 136),
    startsAtSlot: le64(data, 168), epochLengthSlots: le64(data, 176),
    volumeBps: data.readUInt16LE(184), phase: data[316] };
  if (value.epochLengthSlots === 0n || value.volumeBps === 0 ||
      value.volumeBps > 10_000 || value.phase < 1 || value.phase > 3) {
    throw new Error("invalid ReferralEscrowV4 policy fields");
  }
  return value;
}

interface DecodedEpochV4 {
  escrow: PublicKey; index: bigint; endSlot: bigint; openBets: bigint;
  pendingStake: bigint; published: boolean;
}

function decodeEpochV4(data: Buffer): DecodedEpochV4 {
  if (data.length !== REFERRAL_EPOCH_V4_ACCOUNT_BYTES ||
      !data.subarray(0, 8).equals(disc("account", "ReferralEpochV4"))) {
    throw new Error("invalid ReferralEpochV4 discriminator or length");
  }
  const published = data[202];
  if (published !== 0 && published !== 1) throw new Error("invalid ReferralEpochV4 published flag");
  return { escrow: key(data, 8), index: le64(data, 40), endSlot: le64(data, 48),
    openBets: le64(data, 56), pendingStake: le128(data, 64), published: published === 1 };
}

interface DecodedOwnerEpochV4 {
  escrow: PublicKey; epoch: PublicKey; owner: PublicKey; referrer: PublicKey;
  pendingStake: bigint; openBets: bigint; status: number;
}

function decodeOwnerEpochV4(data: Buffer): DecodedOwnerEpochV4 {
  if (data.length !== OWNER_EPOCH_VOLUME_V4_ACCOUNT_BYTES ||
      !data.subarray(0, 8).equals(disc("account", "OwnerEpochVolumeV4"))) {
    throw new Error("invalid OwnerEpochVolumeV4 discriminator or length");
  }
  const status = data[200];
  if (status > 3) throw new Error("invalid OwnerEpochVolumeV4 status");
  return { escrow: key(data, 8), epoch: key(data, 40), owner: key(data, 72),
    referrer: key(data, 104), pendingStake: le128(data, 136),
    openBets: le64(data, 184), status };
}

export interface ScannedBetV4 {
  kind: "referral-v4";
  address: string;
  roundId: string;
  player: string;
  nonce: string;
}

export interface ScannedPlayBetV4 {
  kind: "referral-play-v4";
  address: string;
  roundId: string;
  player: string;
}

export interface PreparedBetV4 {
  betAddress: string;
  expectedPayoutLamports: bigint;
  instruction: TransactionInstruction;
}

export class SourceOnlyReferralV4SettlementAdapter {
  readonly connection: Connection;
  readonly programId: PublicKey;
  readonly vaultAddress: PublicKey;
  readonly exitGuardAddress: PublicKey;

  constructor(connection: Connection, programId: PublicKey) {
    this.connection = connection;
    this.programId = programId;
    this.vaultAddress = PublicKey.findProgramAddressSync([Buffer.from("vault")], programId)[0];
    this.exitGuardAddress = PublicKey.findProgramAddressSync(
      [Buffer.from("exit_guard"), this.vaultAddress.toBuffer()], programId)[0];
  }

  private roundAddress(roundId: string): PublicKey {
    return PublicKey.findProgramAddressSync([Buffer.from("round"), u64(roundId)], this.programId)[0];
  }

  private betAddress(round: PublicKey, player: PublicKey, nonce: bigint): [PublicKey, number] {
    return PublicKey.findProgramAddressSync([
      Buffer.from("bet_v4"), round.toBuffer(), player.toBuffer(), u64(nonce),
    ], this.programId);
  }

  async scanUnsettled(roundId: string, limit: number, minContextSlot?: string): Promise<ScannedBetV4[]> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 4096) throw new Error("invalid V4 bet scan limit");
    const round = this.roundAddress(roundId);
    const minimum = minContextSlot === undefined ? undefined : Number(minContextSlot);
    if (minimum !== undefined && (!Number.isSafeInteger(minimum) || minimum < 0)) {
      throw new Error("invalid V4 bet scan context slot");
    }
    const accounts = await this.connection.getProgramAccounts(this.programId, {
      commitment: "confirmed",
      ...(minimum === undefined ? {} : { minContextSlot: minimum }),
      filters: [
        { dataSize: BET_V4_ACCOUNT_BYTES },
        { memcmp: { offset: 8, bytes: round.toBase58() } },
        { memcmp: { offset: 232, bytes: "1" } },
      ],
    });
    const bets: ScannedBetV4[] = [];
    const seen = new Set<string>();
    for (const { pubkey, account } of accounts) {
      const data = anchoredAccount(account, this.programId, "BetV4", BET_V4_ACCOUNT_BYTES);
      const bet = decodeBetV4(data);
      const [expected, bump] = this.betAddress(round, bet.player, bet.nonce);
      if (!bet.round.equals(round) || !pubkey.equals(expected) || bet.bump !== bump || bet.settled ||
          seen.has(pubkey.toBase58())) throw new Error("invalid or repeated unsettled BetV4 PDA");
      seen.add(pubkey.toBase58());
      bets.push({ kind: "referral-v4", address: pubkey.toBase58(), roundId,
        player: bet.player.toBase58(), nonce: bet.nonce.toString() });
      if (bets.length >= limit) break;
    }
    return bets;
  }

  /** Re-read all source-V4 accounts and return instructions only. The live V2
   * gateway cannot sign or send these instructions. */
  async prepare(roundId: string, bets: ScannedBetV4[], action: "settle" | "refund",
    minContextSlot?: string): Promise<PreparedBetV4[]> {
    if (bets.length < 1 || bets.length > 4) throw new Error("V4 settlement batch must contain 1..4 bets");
    const minimum = minContextSlot === undefined ? undefined : Number(minContextSlot);
    if (minimum !== undefined && (!Number.isSafeInteger(minimum) || minimum < 0)) {
      throw new Error("invalid V4 settlement context slot");
    }
    const round = this.roundAddress(roundId);
    const addresses = bets.map((bet) => {
      if (bet.kind !== "referral-v4" || bet.roundId !== roundId) throw new Error("wrong V4 bet kind or round");
      const player = new PublicKey(bet.player);
      const [expected] = this.betAddress(round, player, BigInt(bet.nonce));
      if (expected.toBase58() !== bet.address) throw new Error("V4 scanned bet PDA changed");
      return expected;
    });
    if (new Set(addresses.map((address) => address.toBase58())).size !== addresses.length) {
      throw new Error("duplicate V4 settlement bet");
    }
    const first = await this.connection.getMultipleAccountsInfoAndContext([round, ...addresses], {
      commitment: "confirmed", ...(minimum === undefined ? {} : { minContextSlot: minimum }),
    });
    if (minimum !== undefined && first.context.slot < minimum) throw new Error("stale V4 settlement context");
    const roundData = anchoredAccount(first.value[0], this.programId, "Round", ROUND_ACCOUNT_BYTES);
    const decodedRound = decodeRoundPrerequisite(roundData);
    if (!decodedRound.vault.equals(this.vaultAddress) || decodedRound.id !== BigInt(roundId) ||
        decodedRound.state !== (action === "settle" ? 1 : 2)) {
      throw new Error("V4 settlement round phase changed");
    }
    const decodedBets = bets.map((bet, index) => {
      const decoded = decodeBetV4(anchoredAccount(first.value[index + 1], this.programId,
        "BetV4", BET_V4_ACCOUNT_BYTES));
      const [expected, bump] = this.betAddress(round, decoded.player, decoded.nonce);
      if (!decoded.round.equals(round) || !expected.equals(addresses[index]) || decoded.bump !== bump ||
          decoded.player.toBase58() !== bet.player || decoded.nonce.toString() !== bet.nonce ||
          decoded.settled) throw new Error("V4 bet changed before settlement quote");
      return decoded;
    });
    const metadataKeys = [...new Map(decodedBets.flatMap((bet) =>
      [bet.escrow, bet.epoch]).map((address) => [address.toBase58(), address])).values()];
    const metadata = await this.connection.getMultipleAccountsInfoAndContext(metadataKeys, {
      commitment: "confirmed", minContextSlot: first.context.slot,
    });
    if (metadata.context.slot < first.context.slot) throw new Error("stale V4 metadata context");
    const metadataByKey = new Map(metadataKeys.map((address, index) =>
      [address.toBase58(), metadata.value[index]] as const));
    const ownerAddresses = decodedBets.map((bet) => {
      const escrowData = anchoredAccount(metadataByKey.get(bet.escrow.toBase58()) ?? null,
        this.programId, "ReferralEscrowV4", REFERRAL_ESCROW_V4_ACCOUNT_BYTES);
      const escrow = decodeEscrowV4(escrowData);
      const expectedEscrow = PublicKey.findProgramAddressSync([
        Buffer.from("referral_escrow_v4"), escrow.campaignIdHash,
      ], this.programId)[0];
      if (!escrow.vault.equals(this.vaultAddress) || !expectedEscrow.equals(bet.escrow) ||
          escrow.phase === 3) throw new Error("V4 bet escrow is not a live canonical campaign");
      const epochData = anchoredAccount(metadataByKey.get(bet.epoch.toBase58()) ?? null,
        this.programId, "ReferralEpochV4", REFERRAL_EPOCH_V4_ACCOUNT_BYTES);
      const epoch = decodeEpochV4(epochData);
      const expectedEpoch = PublicKey.findProgramAddressSync([
        Buffer.from("referral_epoch_v4"), bet.escrow.toBuffer(), u64(epoch.index),
      ], this.programId)[0];
      const cohortStart = escrow.startsAtSlot + epoch.index * escrow.epochLengthSlots;
      const cohortEnd = cohortStart + escrow.epochLengthSlots - 1n;
      if (cohortEnd > U64_MAX || !epoch.escrow.equals(bet.escrow) ||
          !expectedEpoch.equals(bet.epoch) || epoch.endSlot !== cohortEnd ||
          bet.placedSlot < cohortStart || bet.placedSlot > cohortEnd ||
          epoch.openBets === 0n || epoch.pendingStake < bet.stake || epoch.published) {
        throw new Error("V4 bet cohort metadata differs from canonical epoch");
      }
      const expectedReserve = (bet.stake * BigInt(escrow.volumeBps) + 9_999n) / 10_000n;
      if (bet.referralReserve !== expectedReserve) throw new Error("V4 referral reserve differs from policy");
      return PublicKey.findProgramAddressSync([
        Buffer.from("referral_owner_epoch_v4"), bet.escrow.toBuffer(),
        u64(epoch.index), bet.player.toBuffer(),
      ], this.programId)[0];
    });
    const uniqueOwners = [...new Map(ownerAddresses.map((address) =>
      [address.toBase58(), address])).values()];
    const owners = await this.connection.getMultipleAccountsInfoAndContext(uniqueOwners, {
      commitment: "confirmed", minContextSlot: metadata.context.slot,
    });
    if (owners.context.slot < metadata.context.slot) throw new Error("stale V4 owner context");
    const ownerByKey = new Map(uniqueOwners.map((address, index) =>
      [address.toBase58(), owners.value[index]] as const));
    const pendingByOwner = new Map<string, bigint>();
    const countByOwner = new Map<string, bigint>();
    const pendingByEpoch = new Map<string, bigint>();
    const countByEpoch = new Map<string, bigint>();
    for (const bet of decodedBets) {
      const ownerKey = bet.escrow.toBase58() + ":" + bet.epoch.toBase58() + ":" + bet.player.toBase58();
      pendingByOwner.set(ownerKey, (pendingByOwner.get(ownerKey) ?? 0n) + bet.stake);
      countByOwner.set(ownerKey, (countByOwner.get(ownerKey) ?? 0n) + 1n);
      const epochKey = bet.epoch.toBase58();
      pendingByEpoch.set(epochKey, (pendingByEpoch.get(epochKey) ?? 0n) + bet.stake);
      countByEpoch.set(epochKey, (countByEpoch.get(epochKey) ?? 0n) + 1n);
    }
    return decodedBets.map((bet, index) => {
      const ownerAddress = ownerAddresses[index];
      const ownerData = anchoredAccount(ownerByKey.get(ownerAddress.toBase58()) ?? null,
        this.programId, "OwnerEpochVolumeV4", OWNER_EPOCH_VOLUME_V4_ACCOUNT_BYTES);
      const owner = decodeOwnerEpochV4(ownerData);
      const ownerKey = bet.escrow.toBase58() + ":" + bet.epoch.toBase58() + ":" + bet.player.toBase58();
      const epoch = decodeEpochV4(anchoredAccount(metadataByKey.get(bet.epoch.toBase58()) ?? null,
        this.programId, "ReferralEpochV4", REFERRAL_EPOCH_V4_ACCOUNT_BYTES));
      if (!owner.escrow.equals(bet.escrow) || !owner.epoch.equals(bet.epoch) ||
          !owner.owner.equals(bet.player) || !owner.referrer.equals(bet.referrer) ||
          owner.status !== 0 || owner.pendingStake < pendingByOwner.get(ownerKey)! ||
          owner.openBets < countByOwner.get(ownerKey)! ||
          epoch.pendingStake < pendingByEpoch.get(bet.epoch.toBase58())! ||
          epoch.openBets < countByEpoch.get(bet.epoch.toBase58())!) {
        throw new Error("V4 owner/epoch terminal counters do not cover the bet batch");
      }
      const payout = action === "settle"
        ? bet.requestedBps > 0 && bet.requestedBps <= decodedRound.crashBps
          ? bet.stake * BigInt(bet.requestedBps) / 10_000n : 0n
        : bet.requestedBps > 0
          ? bet.stake * BigInt(bet.requestedBps) / 10_000n : bet.stake;
      if (payout < 0n || payout > U64_MAX || payout > bet.maxPayout || payout > U128_MAX) {
        throw new Error("V4 quoted payout exceeds bet reserve");
      }
      const instruction = new TransactionInstruction({
        programId: this.programId,
        keys: [this.vaultAddress, this.exitGuardAddress, round, addresses[index],
          bet.escrow, bet.epoch, ownerAddress, bet.player].map((pubkey) =>
          ({ pubkey, isSigner: false, isWritable: true })),
        data: Buffer.concat([disc("global", action === "settle"
          ? "settle_referral_bet_v4" : "refund_referral_bet_v4"),
          ...(action === "settle" ? [u64(payout)] : [])]),
      });
      return { betAddress: addresses[index].toBase58(), expectedPayoutLamports: payout, instruction };
    });
  }

  async scanUnsettledPlay(roundId: string, limit: number,
    minContextSlot?: string): Promise<ScannedPlayBetV4[]> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 4096) {
      throw new Error("invalid V4 Play bet scan limit");
    }
    const round = this.roundAddress(roundId);
    const minimum = minContextSlot === undefined ? undefined : Number(minContextSlot);
    if (minimum !== undefined && (!Number.isSafeInteger(minimum) || minimum < 0)) {
      throw new Error("invalid V4 Play bet scan context slot");
    }
    const accounts = await this.connection.getProgramAccounts(this.programId, {
      commitment: "confirmed",
      ...(minimum === undefined ? {} : { minContextSlot: minimum }),
      filters: [
        { dataSize: PLAY_BET_V4_ACCOUNT_BYTES },
        { memcmp: { offset: 8, bytes: round.toBase58() } },
        { memcmp: { offset: 296, bytes: "1" } },
      ],
    });
    const bets: ScannedPlayBetV4[] = [];
    const seen = new Set<string>();
    for (const { pubkey, account } of accounts) {
      const data = anchoredAccount(account, this.programId, "PlayBetV4", PLAY_BET_V4_ACCOUNT_BYTES);
      const bet = decodePlayBetV4(data);
      const [expected, bump] = PublicKey.findProgramAddressSync([
        Buffer.from("play_bet_v4"), round.toBuffer(), bet.player.toBuffer(),
      ], this.programId);
      if (!bet.round.equals(round) || !pubkey.equals(expected) || bet.bump !== bump ||
          bet.settled || seen.has(pubkey.toBase58())) {
        throw new Error("invalid or repeated unsettled PlayBetV4 PDA");
      }
      seen.add(pubkey.toBase58());
      bets.push({ kind: "referral-play-v4", address: pubkey.toBase58(), roundId,
        player: bet.player.toBase58() });
      if (bets.length >= limit) break;
    }
    return bets;
  }

  /** Build checked V4 Play settlement/refund instructions. No signer or send
   * path is exposed; the existing V2 relayer cannot broadcast them. */
  async preparePlay(roundId: string, bets: ScannedPlayBetV4[], action: "settle" | "refund",
    minContextSlot?: string): Promise<PreparedBetV4[]> {
    if (bets.length < 1 || bets.length > 4) {
      throw new Error("V4 Play settlement batch must contain 1..4 bets");
    }
    const minimum = minContextSlot === undefined ? undefined : Number(minContextSlot);
    if (minimum !== undefined && (!Number.isSafeInteger(minimum) || minimum < 0)) {
      throw new Error("invalid V4 Play settlement context slot");
    }
    const round = this.roundAddress(roundId);
    const addresses = bets.map((bet) => {
      if (bet.kind !== "referral-play-v4" || bet.roundId !== roundId) {
        throw new Error("wrong V4 Play bet kind or round");
      }
      const [expected] = PublicKey.findProgramAddressSync([
        Buffer.from("play_bet_v4"), round.toBuffer(), new PublicKey(bet.player).toBuffer(),
      ], this.programId);
      if (expected.toBase58() !== bet.address) throw new Error("V4 Play scanned bet PDA changed");
      return expected;
    });
    if (new Set(addresses.map((address) => address.toBase58())).size !== addresses.length) {
      throw new Error("duplicate V4 Play settlement bet");
    }
    const first = await this.connection.getMultipleAccountsInfoAndContext([round, ...addresses], {
      commitment: "confirmed", ...(minimum === undefined ? {} : { minContextSlot: minimum }),
    });
    if (minimum !== undefined && first.context.slot < minimum) {
      throw new Error("stale V4 Play settlement context");
    }
    const decodedRound = decodeRoundPrerequisite(anchoredAccount(first.value[0],
      this.programId, "Round", ROUND_ACCOUNT_BYTES));
    if (!decodedRound.vault.equals(this.vaultAddress) || decodedRound.id !== BigInt(roundId) ||
        decodedRound.state !== (action === "settle" ? 1 : 2)) {
      throw new Error("V4 Play settlement round phase changed");
    }
    const decodedBets = bets.map((bet, index) => {
      const decoded = decodePlayBetV4(anchoredAccount(first.value[index + 1],
        this.programId, "PlayBetV4", PLAY_BET_V4_ACCOUNT_BYTES));
      const [expected, bump] = PublicKey.findProgramAddressSync([
        Buffer.from("play_bet_v4"), round.toBuffer(), decoded.player.toBuffer(),
      ], this.programId);
      if (!decoded.round.equals(round) || !expected.equals(addresses[index]) ||
          decoded.bump !== bump || decoded.player.toBase58() !== bet.player || decoded.settled) {
        throw new Error("V4 Play bet changed before settlement quote");
      }
      return decoded;
    });
    const metadataKeys = [...new Map(decodedBets.flatMap((bet) => {
      const [play] = PublicKey.findProgramAddressSync([
        Buffer.from("play"), bet.player.toBuffer(),
      ], this.programId);
      return [bet.escrow, bet.epoch, play];
    }).map((address) => [address.toBase58(), address])).values()];
    const metadata = await this.connection.getMultipleAccountsInfoAndContext(metadataKeys, {
      commitment: "confirmed", minContextSlot: first.context.slot,
    });
    if (metadata.context.slot < first.context.slot) throw new Error("stale V4 Play metadata context");
    const metadataByKey = new Map(metadataKeys.map((address, index) =>
      [address.toBase58(), metadata.value[index]] as const));
    const ownerAddresses = decodedBets.map((bet) => {
      const escrow = decodeEscrowV4(anchoredAccount(metadataByKey.get(bet.escrow.toBase58()) ?? null,
        this.programId, "ReferralEscrowV4", REFERRAL_ESCROW_V4_ACCOUNT_BYTES));
      const expectedEscrow = PublicKey.findProgramAddressSync([
        Buffer.from("referral_escrow_v4"), escrow.campaignIdHash,
      ], this.programId)[0];
      if (!escrow.vault.equals(this.vaultAddress) || !expectedEscrow.equals(bet.escrow) ||
          escrow.phase === 3) throw new Error("V4 Play bet escrow is not a live canonical campaign");
      const epoch = decodeEpochV4(anchoredAccount(metadataByKey.get(bet.epoch.toBase58()) ?? null,
        this.programId, "ReferralEpochV4", REFERRAL_EPOCH_V4_ACCOUNT_BYTES));
      const expectedEpoch = PublicKey.findProgramAddressSync([
        Buffer.from("referral_epoch_v4"), bet.escrow.toBuffer(), u64(epoch.index),
      ], this.programId)[0];
      const cohortStart = escrow.startsAtSlot + epoch.index * escrow.epochLengthSlots;
      const cohortEnd = cohortStart + escrow.epochLengthSlots - 1n;
      if (cohortEnd > U64_MAX || !epoch.escrow.equals(bet.escrow) ||
          !expectedEpoch.equals(bet.epoch) || epoch.endSlot !== cohortEnd ||
          bet.placedSlot < cohortStart || bet.placedSlot > cohortEnd ||
          epoch.openBets === 0n || epoch.pendingStake < bet.stake || epoch.published) {
        throw new Error("V4 Play bet cohort metadata differs from canonical epoch");
      }
      const expectedReserve = (bet.stake * BigInt(escrow.volumeBps) + 9_999n) / 10_000n;
      if (bet.referralReserve !== expectedReserve) {
        throw new Error("V4 Play referral reserve differs from policy");
      }
      const [play, playBump] = PublicKey.findProgramAddressSync([
        Buffer.from("play"), bet.player.toBuffer(),
      ], this.programId);
      const playData = anchoredAccount(metadataByKey.get(play.toBase58()) ?? null,
        this.programId, "PlayAccount", PLAY_ACCOUNT_BYTES);
      if (!key(playData, 8).equals(bet.player) || playData[80] !== playBump) {
        throw new Error("V4 Play payout account differs from bet owner");
      }
      return PublicKey.findProgramAddressSync([
        Buffer.from("referral_owner_epoch_v4"), bet.escrow.toBuffer(),
        u64(epoch.index), bet.player.toBuffer(),
      ], this.programId)[0];
    });
    const uniqueOwners = [...new Map(ownerAddresses.map((address) =>
      [address.toBase58(), address])).values()];
    const owners = await this.connection.getMultipleAccountsInfoAndContext(uniqueOwners, {
      commitment: "confirmed", minContextSlot: metadata.context.slot,
    });
    if (owners.context.slot < metadata.context.slot) throw new Error("stale V4 Play owner context");
    const ownerByKey = new Map(uniqueOwners.map((address, index) =>
      [address.toBase58(), owners.value[index]] as const));
    const pendingByOwner = new Map<string, bigint>();
    const countByOwner = new Map<string, bigint>();
    const pendingByEpoch = new Map<string, bigint>();
    const countByEpoch = new Map<string, bigint>();
    for (const bet of decodedBets) {
      const ownerKey = bet.escrow.toBase58() + ":" + bet.epoch.toBase58() + ":" + bet.player.toBase58();
      pendingByOwner.set(ownerKey, (pendingByOwner.get(ownerKey) ?? 0n) + bet.stake);
      countByOwner.set(ownerKey, (countByOwner.get(ownerKey) ?? 0n) + 1n);
      const epochKey = bet.epoch.toBase58();
      pendingByEpoch.set(epochKey, (pendingByEpoch.get(epochKey) ?? 0n) + bet.stake);
      countByEpoch.set(epochKey, (countByEpoch.get(epochKey) ?? 0n) + 1n);
    }
    return decodedBets.map((bet, index) => {
      const ownerAddress = ownerAddresses[index];
      const owner = decodeOwnerEpochV4(anchoredAccount(
        ownerByKey.get(ownerAddress.toBase58()) ?? null, this.programId,
        "OwnerEpochVolumeV4", OWNER_EPOCH_VOLUME_V4_ACCOUNT_BYTES));
      const ownerKey = bet.escrow.toBase58() + ":" + bet.epoch.toBase58() + ":" + bet.player.toBase58();
      const epoch = decodeEpochV4(anchoredAccount(metadataByKey.get(bet.epoch.toBase58()) ?? null,
        this.programId, "ReferralEpochV4", REFERRAL_EPOCH_V4_ACCOUNT_BYTES));
      if (!owner.escrow.equals(bet.escrow) || !owner.epoch.equals(bet.epoch) ||
          !owner.owner.equals(bet.player) || !owner.referrer.equals(bet.referrer) ||
          owner.status !== 0 || owner.pendingStake < pendingByOwner.get(ownerKey)! ||
          owner.openBets < countByOwner.get(ownerKey)! ||
          epoch.pendingStake < pendingByEpoch.get(bet.epoch.toBase58())! ||
          epoch.openBets < countByEpoch.get(bet.epoch.toBase58())!) {
        throw new Error("V4 Play owner/epoch terminal counters do not cover the bet batch");
      }
      const payout = action === "settle"
        ? bet.requestedBps > 0 && bet.requestedBps <= decodedRound.crashBps
          ? bet.stake * BigInt(bet.requestedBps) / 10_000n : 0n
        : bet.requestedBps > 0
          ? bet.stake * BigInt(bet.requestedBps) / 10_000n : bet.stake;
      if (payout < 0n || payout > U64_MAX || payout > bet.maxPayout || payout > U128_MAX) {
        throw new Error("V4 Play quoted payout exceeds bet reserve");
      }
      const [play] = PublicKey.findProgramAddressSync([
        Buffer.from("play"), bet.player.toBuffer(),
      ], this.programId);
      const instruction = new TransactionInstruction({
        programId: this.programId,
        keys: [this.vaultAddress, this.exitGuardAddress, round, addresses[index],
          play, bet.escrow, bet.epoch, ownerAddress].map((pubkey) =>
          ({ pubkey, isSigner: false, isWritable: true })),
        data: Buffer.concat([disc("global", action === "settle"
          ? "settle_referral_play_bet_v4" : "refund_referral_play_bet_v4"),
          ...(action === "settle" ? [u64(payout)] : [])]),
      });
      return { betAddress: addresses[index].toBase58(), expectedPayoutLamports: payout,
        instruction };
    });
  }
}
