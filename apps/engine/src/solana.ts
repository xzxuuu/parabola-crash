import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import {
  ComputeBudgetProgram,
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  SYSVAR_SLOT_HASHES_PUBKEY,
  Transaction,
  TransactionInstruction,
  type FetchMiddleware,
} from "@solana/web3.js";
import type { ChainBet, ChainExitGuard, ChainGateway, ChainRound, ChainVault } from "./chain.ts";
import { LOCALNET_FIXTURE_PROGRAM_ID } from "./cluster.ts";

export const DEFAULT_PROGRAM_ID = LOCALNET_FIXTURE_PROGRAM_ID;
const UPGRADEABLE_LOADER = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
const BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
// Anchor's 8-byte discriminator plus the fixed-width Round fields in lib.rs.
export const ROUND_ACCOUNT_BYTES = 191;
export const WALLET_BET_ACCOUNT_BYTES = 122;
export const PLAY_BET_ACCOUNT_BYTES = 186;
// Keep enough SOL for capture/reveal and fee variance after paying round rent.
export const OPERATOR_FEE_RESERVE_LAMPORTS = 1_000_000;
// Mirror the on-chain admission cap. A failed batch may need one transaction
// per bet, so round admission must fund that fallback before accepting bets.
export const MAX_BETS_PER_ROUND = 4_096;
export const SETTLEMENT_FEE_BUFFER_MULTIPLIER = 2;
export const RPC_HTTP_TIMEOUT_MS = 8_000;

// The deployed program and this checked-in IDL are promoted together. During
// the V2-to-V3 cutover, the existing live process keeps using the V2 layout;
// a restarted process adopts the reviewed settlement receipt argument.
const SERVED_IDL = JSON.parse(readFileSync(
  new URL("../../../packages/idl/crash_bankroll.json", import.meta.url), "utf8")) as {
    instructions?: Array<{ name: string; args?: Array<{ name: string; type: unknown }>;
      accounts?: Array<{ name: string; writable?: boolean; signer?: boolean }> }>;
  };

/** The V4 candidate reuses this gateway for round mutation and legacy account
 * reads. Refuse to start if the staged IDL changes any of those exact shapes. */
export function assertV4SharedRoundGatewayAbi(candidateBytes: Uint8Array,
  programId: string): void {
  let candidate: { address?: string; instructions?: Array<{ name: string }>;
    accounts?: Array<{ name: string }>; types?: Array<{ name: string }> };
  try { candidate = JSON.parse(Buffer.from(candidateBytes).toString("utf8")); }
  catch { throw new Error("V4 shared gateway IDL is invalid JSON"); }
  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
    throw new Error("V4 shared gateway IDL is invalid JSON");
  }
  const names = ["open_round", "capture_entropy", "reveal_round", "cancel_round"];
  const accountNames = ["Vault", "Round", "ExitGuard", "Bet", "PlayBet"];
  const sameNamed = (a: Array<{ name: string }> | undefined,
    b: Array<{ name: string }> | undefined, name: string) => {
    const left = a?.filter((item) => item.name === name) ?? [];
    const right = b?.filter((item) => item.name === name) ?? [];
    return left.length === 1 && right.length === 1 &&
      JSON.stringify(left[0]) === JSON.stringify(right[0]);
  };
  const served = SERVED_IDL as typeof candidate;
  if (candidate.address !== programId ||
      names.some((name) => !sameNamed(served.instructions,
        candidate.instructions, name)) ||
      accountNames.some((name) => !sameNamed(served.accounts,
        candidate.accounts, name) ||
        !sameNamed(served.types, candidate.types, name))) {
    throw new Error("V4 shared round gateway ABI differs from the served layout");
  }
}

export const SETTLEMENT_PAYOUT_ARGUMENT = (() => {
  const shapes = ["settle_bet", "settle_play_bet"].map((name) =>
    SERVED_IDL.instructions?.find((instruction) => instruction.name === name)?.args);
  if (shapes.every((args) => Array.isArray(args) && args.length === 0)) return false;
  if (shapes.every((args) => Array.isArray(args) && args.length === 1 &&
      args[0].name === "expected_payout" && args[0].type === "u64")) return true;
  throw new Error("settlement ABI is neither the reviewed V2 nor V3 layout");
})();

/** A reviewed V4 initialization ABI separates the authority PDA from the
 * wallet paying account rent. The served V2 IDL keeps the old account list.
 * Refuse a mixed or unrecognized IDL instead of guessing account positions. */
export function initializerHasSeparatePayer(idl: typeof SERVED_IDL): boolean {
  const names = ["initialize_vault", "initialize_exit_guard"];
  const actual = names.map((name) => idl.instructions?.find((item) => item.name === name)
    ?.accounts?.map((item) => [item.name, !!item.writable, !!item.signer]));
  const old = [
    [["vault", true, false], ["program_data", false, false], ["admin", true, true],
      ["system_program", false, false]],
    [["vault", false, false], ["exit_guard", true, false], ["admin", true, true],
      ["system_program", false, false]],
  ];
  const governed = [
    [["vault", true, false], ["program_data", false, false], ["admin", false, true],
      ["payer", true, true], ["system_program", false, false]],
    [["vault", false, false], ["exit_guard", true, false], ["admin", false, true],
      ["payer", true, true], ["system_program", false, false]],
  ];
  if (JSON.stringify(actual) === JSON.stringify(old)) return false;
  if (JSON.stringify(actual) === JSON.stringify(governed)) return true;
  throw new Error("initialization ABI is neither the deployed V2 nor reviewed governed layout");
}

export const INITIALIZER_SEPARATE_RENT_PAYER = initializerHasSeparatePayer(SERVED_IDL);

export function settlementPayoutLamports(stake: bigint, requestedBps: number, crashBps: number): bigint {
  if (stake < 0n || stake > (1n << 64n) - 1n || !Number.isSafeInteger(requestedBps) ||
      requestedBps < 0 || requestedBps > 1_000_000 || !Number.isSafeInteger(crashBps) ||
      crashBps < 10_000 || crashBps > 1_000_000) throw new Error("invalid settlement quote inputs");
  return requestedBps > 0 && requestedBps <= crashBps
    ? stake * BigInt(requestedBps) / 10_000n : 0n;
}

/** Abort the underlying HTTP request so a stalled RPC cannot hold the engine's operation lock indefinitely. */
export function boundedRpcFetchMiddleware(timeoutMs = RPC_HTTP_TIMEOUT_MS): FetchMiddleware {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) throw new Error("invalid RPC HTTP timeout");
  return (info, init, next) => {
    const deadline = AbortSignal.timeout(timeoutMs);
    const signal = init?.signal ? AbortSignal.any([init.signal, deadline]) : deadline;
    next(info, { ...init, signal });
  };
}

function encodeBase58(bytes: Uint8Array): string {
  let number = BigInt(`0x${Buffer.from(bytes).toString("hex")}`);
  let encoded = "";
  while (number > 0n) {
    encoded = BASE58_ALPHABET[Number(number % 58n)] + encoded;
    number /= 58n;
  }
  let leadingZeros = 0;
  while (leadingZeros < bytes.length && bytes[leadingZeros] === 0) leadingZeros += 1;
  return "1".repeat(leadingZeros) + encoded;
}

export function assertOperatorCanFundRound(
  balanceLamports: number,
  rentLamports: number,
  feeLamports: number,
  settlementFeeLamports: number,
  operatorAddress: string,
): void {
  for (const [label, value] of [
    ["balance", balanceLamports], ["round rent", rentLamports],
    ["transaction fee", feeLamports], ["settlement transaction fee", settlementFeeLamports],
  ] as const) {
    if (!Number.isSafeInteger(value) || value < 0) throw new Error(`invalid operator ${label} quote from RPC`);
  }
  const settlementReserve = BigInt(settlementFeeLamports) * BigInt(MAX_BETS_PER_ROUND) *
    BigInt(SETTLEMENT_FEE_BUFFER_MULTIPLIER);
  const required = BigInt(rentLamports) + BigInt(feeLamports) + BigInt(OPERATOR_FEE_RESERVE_LAMPORTS) + settlementReserve;
  if (BigInt(balanceLamports) < required) {
    throw new Error(`Operator fee payer ${operatorAddress} needs at least ${required} lamports to open a round ` +
      `(round rent ${rentLamports}, transaction fee ${feeLamports}, settlement fee reserve ${settlementReserve}, ` +
      `operating reserve ${OPERATOR_FEE_RESERVE_LAMPORTS}); ` +
      `confirmed balance is ${balanceLamports} lamports. Top up the operator wallet.`);
  }
}

export function assertProgramDeployment(rpcUrl: string, programId: string): void {
  const url = new URL(rpcUrl);
  if (!/^https?:$/.test(url.protocol)) throw new Error("Solana RPC URL must use http or https");
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (!loopback && programId === DEFAULT_PROGRAM_ID) {
    throw new Error("public localnet fixture program ID cannot be used with a nonlocal RPC endpoint");
  }
}

export function validateProtocolFeeBps(value: number): number {
  if (!Number.isInteger(value) || value < 0 || value > 50) throw new Error("protocol fee must be 0..50 bps");
  return value;
}

/** Match the contract's symmetric virtual-unit deposit quote, rounding down. */
export function quoteDepositShares(amount: bigint, totalShares: bigint, navLamports: bigint): bigint {
  if (amount <= 0n || amount > 0xffff_ffff_ffff_ffffn ||
      totalShares < 0n || totalShares >= 0xffff_ffff_ffff_ffffn ||
      navLamports < 0n || navLamports >= 0xffff_ffff_ffff_ffffn) {
    throw new Error("invalid deposit quote inputs");
  }
  const shares = amount * (totalShares + 1n) / (navLamports + 1n);
  if (shares <= 0n) throw new Error("bootstrap deposit would mint no usable shares");
  if (shares > 0xffff_ffff_ffff_ffffn) throw new Error("deposit share quote overflows u64");
  return shares;
}

function discriminator(namespace: "account" | "global", name: string): Buffer {
  return createHash("sha256").update(`${namespace}:${name}`).digest().subarray(0, 8);
}

function u64(value: string | number | bigint): Buffer {
  const integer = BigInt(value);
  if (integer < 0n || integer > 0xffff_ffff_ffff_ffffn) throw new RangeError("value outside u64");
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64LE(integer);
  return bytes;
}

class Decoder {
  private offset = 0;
  private readonly bytes: Buffer;
  constructor(bytes: Buffer) { this.bytes = bytes; }
  take(length: number): Buffer {
    if (this.offset + length > this.bytes.length) throw new Error("truncated on-chain account data");
    const result = this.bytes.subarray(this.offset, this.offset + length);
    this.offset += length;
    return result;
  }
  u8() { return this.take(1)[0]; }
  bool() {
    const value = this.u8();
    if (value !== 0 && value !== 1) throw new Error("invalid on-chain bool");
    return value === 1;
  }
  u16() { return this.take(2).readUInt16LE(); }
  u32() { return this.take(4).readUInt32LE(); }
  u64() { return this.take(8).readBigUInt64LE(); }
  pubkey() { return new PublicKey(this.take(32)); }
  bytes32() { return this.take(32).toString("hex"); }
}

export interface DecodedVault {
  admin: PublicKey;
  operator: PublicKey;
  feeRecipient: PublicKey;
  nextSeedCommitment: string;
  nextRoundId: bigint;
  activeRoundId: bigint;
  totalShares: bigint;
  unsettledStakes: bigint;
  reservedPayout: bigint;
  operatorBond: bigint;
  accruedFees: bigint;
  protocolFeeBps: number;
  active: boolean;
  paused: boolean;
  chainRequiresRotation: boolean;
  bump: number;
}

export function decodeVault(data: Buffer): DecodedVault {
  const reader = new Decoder(data);
  if (!reader.take(8).equals(discriminator("account", "Vault"))) throw new Error("invalid Vault discriminator");
  const vault: DecodedVault = {
    admin: reader.pubkey(),
    operator: reader.pubkey(),
    feeRecipient: reader.pubkey(),
    nextSeedCommitment: reader.bytes32(),
    nextRoundId: reader.u64(),
    activeRoundId: reader.u64(),
    totalShares: reader.u64(),
    unsettledStakes: reader.u64(),
    reservedPayout: reader.u64(),
    operatorBond: reader.u64(),
    accruedFees: reader.u64(),
    protocolFeeBps: reader.u16(),
    active: reader.bool(),
    paused: reader.bool(),
    chainRequiresRotation: reader.bool(),
    bump: reader.u8(),
  };
  return vault;
}

export interface DecodedExitGuard {
  vault: PublicKey;
  nextRoundEarliestSlot: bigint;
  bump: number;
}

export function decodeExitGuard(data: Buffer): DecodedExitGuard {
  if (data.length !== 49) throw new Error("invalid ExitGuard account length");
  const reader = new Decoder(data);
  if (!reader.take(8).equals(discriminator("account", "ExitGuard"))) throw new Error("invalid ExitGuard discriminator");
  return {
    vault: reader.pubkey(),
    nextRoundEarliestSlot: reader.u64(),
    bump: reader.u8(),
  };
}

export interface DecodedRound {
  vault: PublicKey;
  id: bigint;
  startSlot: bigint;
  endSlot: bigint;
  seedCommitment: string;
  entropyHash: string;
  revealedSeed: string;
  crashBps: number;
  totalStakes: bigint;
  reservedPayout: bigint;
  outstandingBets: bigint;
  entropyCaptured: boolean;
  state: number;
  bump: number;
}

export function decodeRound(data: Buffer): DecodedRound {
  const reader = new Decoder(data);
  if (!reader.take(8).equals(discriminator("account", "Round"))) throw new Error("invalid Round discriminator");
  const round: DecodedRound = {
    vault: reader.pubkey(),
    id: reader.u64(),
    startSlot: reader.u64(),
    endSlot: reader.u64(),
    seedCommitment: reader.bytes32(),
    entropyHash: reader.bytes32(),
    revealedSeed: reader.bytes32(),
    crashBps: reader.u32(),
    totalStakes: reader.u64(),
    reservedPayout: reader.u64(),
    outstandingBets: reader.u64(),
    entropyCaptured: reader.bool(),
    state: reader.u8(),
    bump: reader.u8(),
  };
  if (round.state > 2) throw new Error("invalid on-chain round state");
  return round;
}

export interface DecodedBet {
  round: PublicKey;
  player: PublicKey;
  nonce: bigint;
  stake: bigint;
  maxCashoutBps: number;
  maxPayout: bigint;
  requestedBps: number;
  cashoutSlot: bigint;
  payout: bigint;
  settled: boolean;
  bump: number;
}

export function decodeBet(data: Buffer): DecodedBet {
  if (data.length !== WALLET_BET_ACCOUNT_BYTES) throw new Error("invalid Bet account length");
  const reader = new Decoder(data);
  if (!reader.take(8).equals(discriminator("account", "Bet"))) throw new Error("invalid Bet discriminator");
  return {
    round: reader.pubkey(),
    player: reader.pubkey(),
    nonce: reader.u64(),
    stake: reader.u64(),
    maxCashoutBps: reader.u32(),
    maxPayout: reader.u64(),
    requestedBps: reader.u32(),
    cashoutSlot: reader.u64(),
    payout: reader.u64(),
    settled: reader.bool(),
    bump: reader.u8(),
  };
}

export interface DecodedPlayBet {
  round: PublicKey;
  player: PublicKey;
  delegate: PublicKey;
  rentPayer: PublicKey;
  stake: bigint;
  maxCashoutBps: number;
  maxPayout: bigint;
  requestedBps: number;
  cashoutSlot: bigint;
  payout: bigint;
  settledSlot: bigint;
  settled: boolean;
  bump: number;
}

export function decodePlayBet(data: Buffer): DecodedPlayBet {
  if (data.length !== PLAY_BET_ACCOUNT_BYTES) throw new Error("invalid PlayBet account length");
  const reader = new Decoder(data);
  if (!reader.take(8).equals(discriminator("account", "PlayBet"))) throw new Error("invalid PlayBet discriminator");
  return {
    round: reader.pubkey(),
    player: reader.pubkey(),
    delegate: reader.pubkey(),
    rentPayer: reader.pubkey(),
    stake: reader.u64(),
    maxCashoutBps: reader.u32(),
    maxPayout: reader.u64(),
    requestedBps: reader.u32(),
    cashoutSlot: reader.u64(),
    payout: reader.u64(),
    settledSlot: reader.u64(),
    settled: reader.bool(),
    bump: reader.u8(),
  };
}

export function loadOperator(path: string): Keypair {
  const stats = statSync(path);
  if ((stats.mode & 0o077) !== 0) throw new Error("operator keypair file must have mode 0600");
  const raw = JSON.parse(readFileSync(path, "utf8"));
  if (!Array.isArray(raw) || raw.length !== 64 || raw.some((byte) => !Number.isInteger(byte) || byte < 0 || byte > 255)) {
    throw new Error("operator keypair must be a Solana CLI 64-byte JSON array");
  }
  return Keypair.fromSecretKey(Uint8Array.from(raw));
}

export class SolanaGateway implements ChainGateway {
  readonly connection: Connection;
  readonly programId: PublicKey;
  readonly vaultAddress: PublicKey;
  readonly exitGuardAddress: PublicKey;
  private readonly operator: Keypair;
  private readonly priorityFeeMicroLamports: number;
  private rentMinimum: number | null = null;
  private roundRentMinimum: number | null = null;
  private roundFundingRetryAt = 0;
  private roundFundingError: Error | null = null;
  /** Keep later confirmed reads at least as recent as state already observed through this gateway. */
  private confirmedReadFloor = 0;

  constructor(rpcUrl: string, operatorKeypairPath: string, programId = DEFAULT_PROGRAM_ID, priorityFeeMicroLamports = 0) {
    assertProgramDeployment(rpcUrl, programId);
    this.connection = new Connection(rpcUrl, {
      commitment: "confirmed", disableRetryOnRateLimit: true,
      fetchMiddleware: boundedRpcFetchMiddleware(),
    });
    this.programId = new PublicKey(programId);
    this.operator = loadOperator(operatorKeypairPath);
    this.priorityFeeMicroLamports = priorityFeeMicroLamports;
    this.vaultAddress = PublicKey.findProgramAddressSync([Buffer.from("vault")], this.programId)[0];
    this.exitGuardAddress = PublicKey.findProgramAddressSync(
      [Buffer.from("exit_guard"), this.vaultAddress.toBuffer()], this.programId,
    )[0];
  }

  get operatorAddress() { return this.operator.publicKey.toBase58(); }

  private roundAddress(id: string): PublicKey {
    return PublicKey.findProgramAddressSync([Buffer.from("round"), u64(id)], this.programId)[0];
  }

  private betAddress(roundId: string, player: PublicKey, nonce: string): PublicKey {
    return PublicKey.findProgramAddressSync([
      Buffer.from("bet"), this.roundAddress(roundId).toBuffer(), player.toBuffer(), u64(nonce),
    ], this.programId)[0];
  }

  private playBetAddress(roundId: string, player: PublicKey): PublicKey {
    return PublicKey.findProgramAddressSync([
      Buffer.from("play_bet"), this.roundAddress(roundId).toBuffer(), player.toBuffer(),
    ], this.programId)[0];
  }

  private playAddress(player: PublicKey): PublicKey {
    return PublicKey.findProgramAddressSync([Buffer.from("play"), player.toBuffer()], this.programId)[0];
  }

  private confirmedMinimum(requested?: string): number | undefined {
    const minimum = requested === undefined ? 0 : Number(requested);
    if (!Number.isSafeInteger(minimum) || minimum < 0) throw new Error("invalid minimum confirmed context slot");
    return Math.max(minimum, this.confirmedReadFloor) || undefined;
  }

  private observeConfirmedContext(slot: number, minimum?: number): void {
    if (!Number.isSafeInteger(slot) || slot < 0) throw new Error("invalid confirmed RPC context slot");
    if (minimum !== undefined && slot < minimum) throw new Error("confirmed RPC context is older than the required slot");
    this.confirmedReadFloor = Math.max(this.confirmedReadFloor, slot);
  }

  private async maybeReadVaultAccount() {
    const minimum = this.confirmedMinimum();
    const { context, value: account } = await this.connection.getAccountInfoAndContext(this.vaultAddress, {
      commitment: "confirmed",
      ...(minimum === undefined ? {} : { minContextSlot: minimum }),
    });
    this.observeConfirmedContext(context.slot, minimum);
    if (!account) return null;
    if (!account.owner.equals(this.programId)) throw new Error("vault account is owned by another program");
    return { data: decodeVault(account.data), lamports: account.lamports, size: account.data.length, slot: context.slot };
  }

  private async readVaultAccount() {
    const account = await this.maybeReadVaultAccount();
    if (!account) throw new Error(`vault ${this.vaultAddress.toBase58()} is not initialized`);
    return account;
  }

  async readVaultConfig(): Promise<DecodedVault | null> {
    return (await this.maybeReadVaultAccount())?.data ?? null;
  }

  async readExitGuard(minContextSlot?: string): Promise<ChainExitGuard | null> {
    const minimum = this.confirmedMinimum(minContextSlot);
    const { context, value: account } = await this.connection.getAccountInfoAndContext(this.exitGuardAddress, {
      commitment: "confirmed",
      ...(minimum === undefined ? {} : { minContextSlot: minimum }),
    });
    this.observeConfirmedContext(context.slot, minimum);
    if (!account) return null;
    if (!account.owner.equals(this.programId)) throw new Error("ExitGuard account is owned by another program");
    const guard = decodeExitGuard(account.data);
    if (!guard.vault.equals(this.vaultAddress)) throw new Error("ExitGuard vault PDA mismatch");
    return {
      address: this.exitGuardAddress.toBase58(),
      nextRoundEarliestSlot: guard.nextRoundEarliestSlot.toString(),
    };
  }

  async readVault(): Promise<ChainVault> {
    const { data, lamports, size, slot } = await this.readVaultAccount();
    if (!Number.isSafeInteger(lamports) || lamports < 0) {
      throw new Error("vault balance exceeds safe integer range of the configured RPC client");
    }
    if (this.rentMinimum === null) this.rentMinimum = await this.connection.getMinimumBalanceForRentExemption(size, "confirmed");
    const nav = BigInt(lamports) - BigInt(this.rentMinimum) - data.unsettledStakes - data.accruedFees - data.operatorBond;
    if (nav < 0n) throw new Error("vault accounting exceeds account lamports");
    return {
      address: this.vaultAddress.toBase58(),
      nextSeedCommitment: data.nextSeedCommitment,
      nextRoundId: data.nextRoundId.toString(),
      activeRoundId: data.active ? data.activeRoundId.toString() : null,
      vaultLamports: String(lamports),
      shareSupply: data.totalShares.toString(),
      totalBetLamports: data.unsettledStakes.toString(),
      lockedExposureLamports: data.reservedPayout.toString(),
      stakerNavLamports: nav.toString(),
      operatorBondLamports: data.operatorBond.toString(),
      paused: data.paused,
      chainRequiresRotation: data.chainRequiresRotation,
      slot: String(slot),
    };
  }

  async readRound(id: string, commitment: "confirmed" | "finalized" = "confirmed", minContextSlot?: string): Promise<ChainRound | null> {
    const address = this.roundAddress(id);
    const minimum = commitment === "confirmed" ? this.confirmedMinimum(minContextSlot) : undefined;
    const { context, value: account } = await this.connection.getAccountInfoAndContext(address, {
      commitment,
      ...(minimum === undefined ? {} : { minContextSlot: minimum }),
    });
    if (commitment === "confirmed") this.observeConfirmedContext(context.slot, minimum);
    if (!account) return null;
    if (!account.owner.equals(this.programId)) throw new Error("round account is owned by another program");
    const data = decodeRound(account.data);
    if (!data.vault.equals(this.vaultAddress) || data.id.toString() !== id) throw new Error("round PDA data mismatch");
    return {
      address: address.toBase58(),
      id,
      contextSlot: commitment === "confirmed" ? String(context.slot) : undefined,
      commitment: data.seedCommitment,
      startSlot: data.startSlot.toString(),
      endSlot: data.endSlot.toString(),
      status: data.state === 0 ? "open" : data.state === 1 ? "revealed" : "cancelled",
      entropySlotHash: data.entropyCaptured ? data.entropyHash : null,
      seedHex: data.state === 1 ? data.revealedSeed : null,
      crashMultiplierBps: data.state === 1 ? data.crashBps : null,
      totalStakes: data.totalStakes.toString(),
      outstandingBets: data.outstandingBets.toString(),
    };
  }

  private instruction(name: string, keys: TransactionInstruction["keys"], args: Buffer = Buffer.alloc(0)) {
    return new TransactionInstruction({
      programId: this.programId,
      keys,
      data: Buffer.concat([discriminator("global", name), args]),
    });
  }

  private async sendMany(instructions: TransactionInstruction[], signer = this.operator, roundRentLamports = 0): Promise<string> {
    if (instructions.length < 1 || instructions.length > 4) throw new Error("transaction instruction batch must contain 1..4 instructions");
    // The prior quote/balance failure is already cached for a short retry
    // window. Do not consume another blockhash RPC before that window ends.
    if (roundRentLamports > 0 && this.roundFundingError && Date.now() < this.roundFundingRetryAt) {
      throw this.roundFundingError;
    }
    const transaction = new Transaction();
    if (instructions.length > 1) transaction.add(ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 }));
    if (this.priorityFeeMicroLamports > 0) {
      transaction.add(ComputeBudgetProgram.setComputeUnitPrice({ microLamports: this.priorityFeeMicroLamports }));
    }
    for (const instruction of instructions) transaction.add(instruction);
    const { blockhash } = await this.connection.getLatestBlockhash("confirmed");
    transaction.feePayer = signer.publicKey;
    transaction.recentBlockhash = blockhash;
    transaction.sign(signer);
    if (roundRentLamports > 0) {
      try {
        let fee: number | null;
        let settlementFee: number | null;
        try {
          fee = (await this.connection.getFeeForMessage(transaction.compileMessage(), "confirmed")).value;
          // Quote the actual one-bet fallback transaction with this blockhash
          // and priority fee. Four-bet batches amortize the signature fee, but
          // can fail when a wallet independently settles one of their bets.
          // Keep the quoted player distinct from the operator fee payer so
          // account-key de-duplication matches a normal player settlement.
          const player = SystemProgram.programId;
          const fallback = new Transaction();
          if (this.priorityFeeMicroLamports > 0) {
            fallback.add(ComputeBudgetProgram.setComputeUnitPrice({ microLamports: this.priorityFeeMicroLamports }));
          }
          fallback.add(this.settlementInstructions("settle_bet", "0", [{
            roundId: "0", player: player.toBase58(), nonce: "0",
            address: this.betAddress("0", player, "0").toBase58(),
          }], SETTLEMENT_PAYOUT_ARGUMENT ? [0n] : undefined)[0]);
          fallback.feePayer = signer.publicKey;
          fallback.recentBlockhash = blockhash;
          settlementFee = (await this.connection.getFeeForMessage(fallback.compileMessage(), "confirmed")).value;
        } catch (cause) {
          throw new Error(`Unable to quote the operator round and settlement transaction fees; no transaction sent: ${String(cause)}`);
        }
        if (fee === null || settlementFee === null) {
          throw new Error("Unable to quote the operator round and settlement transaction fees for this blockhash; no transaction sent");
        }
        let balance: number;
        try {
          balance = await this.connection.getBalance(signer.publicKey, "confirmed");
        } catch (cause) {
          throw new Error(`Unable to read the operator fee payer balance; no transaction sent: ${String(cause)}`);
        }
        assertOperatorCanFundRound(balance, roundRentLamports, fee, settlementFee, signer.publicKey.toBase58());
        this.roundFundingError = null;
        this.roundFundingRetryAt = 0;
      } catch (cause) {
        const error = cause instanceof Error ? cause : new Error(String(cause));
        this.roundFundingError = error;
        this.roundFundingRetryAt = Date.now() + 5_000;
        throw error;
      }
    }
    // Public Devnet RPC frequently rejects websocket subscriptions. Confirm
    // over HTTP so a transaction can complete without opening a WS connection.
    const signedSignature = transaction.signature;
    if (!signedSignature) throw new Error("operator transaction was not signed");
    const signature = encodeBase58(signedSignature);
    try {
      const submittedSignature = await this.connection.sendRawTransaction(transaction.serialize(), {
        skipPreflight: true,
        maxRetries: 2,
      });
      if (submittedSignature !== signature) throw new Error("RPC returned a signature different from the signed transaction");
    } catch (error) {
      // A transport timeout can happen after the RPC accepted the bytes. The
      // first signature is already known locally; check it before retrying any
      // state-changing instruction with a new blockhash.
      if (!/abort|timeout/i.test(String(error))) throw error;
    }
    const deadline = Date.now() + 25_000;
    while (Date.now() < deadline) {
      let status;
      try {
        const response = await this.connection.getSignatureStatuses([signature]);
        status = response.value[0];
        if ((status?.confirmationStatus === "confirmed" || status?.confirmationStatus === "finalized") &&
            status.slot !== undefined) {
          // The status response's context can be ahead of the transaction's
          // confirmed inclusion slot; pin account reads to the inclusion slot.
          this.observeConfirmedContext(status.slot);
        }
      } catch (error) {
        if (!/429|rate limit|timeout|abort/i.test(String(error))) throw error;
        await new Promise((resolve) => setTimeout(resolve, 1_500));
        continue;
      }
      if (status?.err) throw new Error(`transaction ${signature} failed on-chain: ${JSON.stringify(status.err)}`);
      if (status?.confirmationStatus === "confirmed" || status?.confirmationStatus === "finalized") return signature;
      await new Promise((resolve) => setTimeout(resolve, 1_500));
    }
    throw new Error(`transaction ${signature} was not confirmed over HTTP before timeout`);
  }

  private async send(name: string, keys: TransactionInstruction["keys"], args: Buffer = Buffer.alloc(0), signer = this.operator, roundRentLamports = 0): Promise<string> {
    return this.sendMany([this.instruction(name, keys, args)], signer, roundRentLamports);
  }

  async initializeVault(adminKeypairPath: string, feeRecipient: string, firstCommitment: string, protocolFeeBps: number): Promise<string | null> {
    if (!/^[0-9a-f]{64}$/.test(firstCommitment)) throw new Error("first commitment must be a 32-byte lowercase hex string");
    validateProtocolFeeBps(protocolFeeBps);
    const admin = loadOperator(adminKeypairPath);
    const feeKey = new PublicKey(feeRecipient);
    const existing = await this.readVaultConfig();
    if (existing) {
      if (!existing.admin.equals(admin.publicKey) || !existing.operator.equals(this.operator.publicKey) ||
        !existing.feeRecipient.equals(feeKey) || existing.protocolFeeBps !== protocolFeeBps) {
        throw new Error("vault already exists with different admin/operator/fee/commitment configuration");
      }
      if (existing.nextRoundId === 0n && existing.nextSeedCommitment !== firstCommitment) {
        throw new Error("vault first seed commitment differs from encrypted seed-chain anchor");
      }
      if (existing.nextRoundId > 0n && (await this.readRound("0"))?.commitment !== firstCommitment) {
        throw new Error("vault first round commitment differs from encrypted seed-chain anchor");
      }
      return null;
    }
    const feeBps = Buffer.alloc(2);
    feeBps.writeUInt16LE(protocolFeeBps);
    const programData = PublicKey.findProgramAddressSync(
      [this.programId.toBuffer()], UPGRADEABLE_LOADER,
    )[0];
    return this.send("initialize_vault", [
      { pubkey: this.vaultAddress, isSigner: false, isWritable: true },
      { pubkey: programData, isSigner: false, isWritable: false },
      { pubkey: admin.publicKey, isSigner: true, isWritable: !INITIALIZER_SEPARATE_RENT_PAYER },
      ...(INITIALIZER_SEPARATE_RENT_PAYER
        ? [{ pubkey: admin.publicKey, isSigner: true, isWritable: true }] : []),
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ], Buffer.concat([this.operator.publicKey.toBuffer(), feeKey.toBuffer(), Buffer.from(firstCommitment, "hex"), feeBps]), admin);
  }

  async initializeExitGuard(adminKeypairPath: string): Promise<string | null> {
    const admin = loadOperator(adminKeypairPath);
    const vault = await this.readVaultAccount();
    if (!vault.data.admin.equals(admin.publicKey)) throw new Error("admin keypair does not match vault admin");
    if (await this.readExitGuard()) return null;
    const signature = await this.send("initialize_exit_guard", [
      { pubkey: this.vaultAddress, isSigner: false, isWritable: false },
      { pubkey: this.exitGuardAddress, isSigner: false, isWritable: true },
      { pubkey: admin.publicKey, isSigner: true, isWritable: !INITIALIZER_SEPARATE_RENT_PAYER },
      ...(INITIALIZER_SEPARATE_RENT_PAYER
        ? [{ pubkey: admin.publicKey, isSigner: true, isWritable: true }] : []),
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ], Buffer.alloc(0), admin);
    if (!(await this.readExitGuard())) throw new Error("initialize_exit_guard was not confirmed on-chain");
    return signature;
  }

  async setPaused(adminKeypairPath: string, paused: boolean): Promise<string | null> {
    const admin = loadOperator(adminKeypairPath);
    const vault = await this.readVaultAccount();
    if (!vault.data.admin.equals(admin.publicKey)) throw new Error("admin keypair does not match vault admin");
    if (vault.data.paused === paused) return null;
    const signature = await this.send("set_paused", [
      { pubkey: this.vaultAddress, isSigner: false, isWritable: true },
      { pubkey: admin.publicKey, isSigner: true, isWritable: false },
    ], Buffer.from([paused ? 1 : 0]), admin);
    const confirmed = await this.readVaultConfig();
    if (!confirmed || confirmed.paused !== paused) throw new Error("set_paused was not confirmed on-chain");
    return signature;
  }

  /** Pause a deployed local vault only once every prior round and bet has closed. */
  async pauseIfInitializedForUpgrade(adminKeypairPath: string): Promise<string | null> {
    const before = await this.readVaultConfig();
    if (!before) return null;
    if (before.active || before.unsettledStakes !== 0n) {
      throw new Error("wait for the active round and every bet to settle before upgrading");
    }
    const signature = await this.setPaused(adminKeypairPath, true);
    const after = await this.readVaultConfig();
    if (!after || !after.paused || after.active || after.unsettledStakes !== 0n) {
      throw new Error("vault changed while pausing for upgrade; stop and inspect confirmed state");
    }
    return signature;
  }

  async fundOperatorBondTo(targetLamports: bigint): Promise<{ signature: string | null; fundedLamports: string }> {
    if (targetLamports < 0n || targetLamports > 0xffff_ffff_ffff_ffffn) throw new Error("invalid target bond amount");
    const vault = await this.readVaultAccount();
    if (!vault.data.operator.equals(this.operator.publicKey)) throw new Error("operator keypair does not match vault operator");
    if (vault.data.operatorBond >= targetLamports) return { signature: null, fundedLamports: "0" };
    const difference = targetLamports - vault.data.operatorBond;
    const signature = await this.send("fund_operator_bond", [
      { pubkey: this.vaultAddress, isSigner: false, isWritable: true },
      { pubkey: this.operator.publicKey, isSigner: true, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ], u64(difference));
    const confirmed = await this.readVaultAccount();
    if (confirmed.data.operatorBond < targetLamports) throw new Error("fund_operator_bond did not reach requested target");
    return { signature, fundedLamports: difference.toString() };
  }

  /** Localnet/bootstrap helper: fund an empty vault once, without doubling a stake on rerun. */
  async stakeIfEmpty(stakerKeypairPath: string, amountLamports: bigint): Promise<string | null> {
    if (amountLamports <= 0n || amountLamports > 0xffff_ffff_ffff_ffffn) throw new Error("invalid bootstrap stake amount");
    const staker = loadOperator(stakerKeypairPath);
    const vault = await this.readVault();
    if (BigInt(vault.shareSupply) > 0n) return null;
    if (BigInt(vault.totalBetLamports) !== 0n) throw new Error("cannot bootstrap stake during unsettled exposure");
    const minSharesOut = quoteDepositShares(amountLamports, 0n, BigInt(vault.stakerNavLamports));
    const position = PublicKey.findProgramAddressSync([Buffer.from("position"), staker.publicKey.toBuffer()], this.programId)[0];
    const signature = await this.send("deposit", [
      { pubkey: this.vaultAddress, isSigner: false, isWritable: true },
      { pubkey: position, isSigner: false, isWritable: true },
      { pubkey: staker.publicKey, isSigner: true, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ], Buffer.concat([u64(amountLamports), u64(minSharesOut)]), staker);
    const confirmed = await this.readVaultAccount();
    if (confirmed.data.totalShares === 0n) throw new Error("bootstrap stake did not mint shares");
    return signature;
  }

  async rotateSeedChain(adminKeypairPath: string, newCommitment: string): Promise<string | null> {
    if (!/^[0-9a-f]{64}$/.test(newCommitment)) throw new Error("new commitment must be a 32-byte lowercase hex string");
    const admin = loadOperator(adminKeypairPath);
    const vault = await this.readVaultAccount();
    if (!vault.data.admin.equals(admin.publicKey)) throw new Error("admin keypair does not match vault admin");
    if (vault.data.active) throw new Error("cannot rotate seed chain during an active round");
    if (vault.data.nextSeedCommitment === newCommitment && !vault.data.chainRequiresRotation) return null;
    if (vault.data.nextSeedCommitment === newCommitment) throw new Error("rotation must use a fresh anchor");
    const signature = await this.send("rotate_seed_chain", [
      { pubkey: this.vaultAddress, isSigner: false, isWritable: true },
      { pubkey: admin.publicKey, isSigner: true, isWritable: false },
    ], Buffer.from(newCommitment, "hex"), admin);
    const confirmed = await this.readVaultAccount();
    if (confirmed.data.nextSeedCommitment !== newCommitment || confirmed.data.chainRequiresRotation) {
      throw new Error("seed-chain rotation was not confirmed on-chain");
    }
    return signature;
  }

  async openRound(roundId: string, startSlot: string, durationSlots: number): Promise<string> {
    const vault = await this.readVaultAccount();
    if (!vault.data.operator.equals(this.operator.publicKey)) throw new Error("operator keypair does not match vault operator");
    if (vault.data.paused) throw new Error("vault is paused");
    if (this.roundFundingError && Date.now() < this.roundFundingRetryAt) throw this.roundFundingError;
    if (this.roundRentMinimum === null) {
      const rent = await this.connection.getMinimumBalanceForRentExemption(ROUND_ACCOUNT_BYTES, "confirmed");
      if (!Number.isSafeInteger(rent) || rent <= 0) throw new Error("RPC returned an invalid Round account rent minimum");
      this.roundRentMinimum = rent;
    }
    return this.send("open_round", [
      { pubkey: this.vaultAddress, isSigner: false, isWritable: true },
      { pubkey: this.exitGuardAddress, isSigner: false, isWritable: false },
      { pubkey: this.roundAddress(roundId), isSigner: false, isWritable: true },
      { pubkey: this.operator.publicKey, isSigner: true, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ], Buffer.concat([u64(roundId), u64(startSlot), u64(durationSlots)]), this.operator, this.roundRentMinimum);
  }

  async captureEntropy(roundId: string): Promise<string> {
    return this.send("capture_entropy", [
      { pubkey: this.roundAddress(roundId), isSigner: false, isWritable: true },
      { pubkey: SYSVAR_SLOT_HASHES_PUBKEY, isSigner: false, isWritable: false },
    ]);
  }

  async revealRound(roundId: string, seed: Uint8Array): Promise<string> {
    if (seed.length !== 32) throw new Error("reveal seed must be exactly 32 bytes");
    return this.send("reveal_round", [
      { pubkey: this.vaultAddress, isSigner: false, isWritable: true },
      { pubkey: this.roundAddress(roundId), isSigner: false, isWritable: true },
    ], Buffer.from(seed));
  }

  async expireRound(roundId: string): Promise<string> {
    return this.send("cancel_round", [
      { pubkey: this.vaultAddress, isSigner: false, isWritable: true },
      { pubkey: this.roundAddress(roundId), isSigner: false, isWritable: true },
    ]);
  }

  async listUnsettledBets(roundId: string, limit: number, minContextSlot?: string): Promise<ChainBet[]> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 4096) throw new Error("invalid bet scan limit");
    const roundAddress = this.roundAddress(roundId);
    const minimum = this.confirmedMinimum(minContextSlot);
    const [walletAccounts, playAccounts] = await Promise.all([
      this.connection.getProgramAccounts(this.programId, {
        commitment: "confirmed",
        ...(minimum === undefined ? {} : { minContextSlot: minimum }),
        filters: [
          { dataSize: WALLET_BET_ACCOUNT_BYTES },
          { memcmp: { offset: 8, bytes: roundAddress.toBase58() } },
          // Bet.settled is byte 120 in the fixed-width V1 account.
          { memcmp: { offset: 120, bytes: "1" } },
        ],
      }),
      this.connection.getProgramAccounts(this.programId, {
        commitment: "confirmed",
        ...(minimum === undefined ? {} : { minContextSlot: minimum }),
        filters: [
          { dataSize: PLAY_BET_ACCOUNT_BYTES },
          { memcmp: { offset: 8, bytes: roundAddress.toBase58() } },
          // PlayBet.settled is byte 184 in the fixed-width V2 account.
          { memcmp: { offset: 184, bytes: "1" } },
        ],
      }),
    ]);
    const bets: ChainBet[] = [];
    for (const { pubkey, account } of walletAccounts) {
      if (!account.data.subarray(0, 8).equals(discriminator("account", "Bet"))) continue;
      const bet = decodeBet(account.data);
      if (!bet.round.equals(roundAddress)) throw new Error("Bet account round mismatch");
      const derived = this.betAddress(roundId, bet.player, bet.nonce.toString());
      if (!pubkey.equals(derived)) throw new Error("Bet PDA mismatch");
      if (bet.settled) continue;
      bets.push({ address: pubkey.toBase58(), roundId, player: bet.player.toBase58(), nonce: bet.nonce.toString(), kind: "wallet" });
      if (bets.length >= limit) break;
    }
    if (bets.length >= limit) return bets;
    for (const { pubkey, account } of playAccounts) {
      if (!account.data.subarray(0, 8).equals(discriminator("account", "PlayBet"))) continue;
      const bet = decodePlayBet(account.data);
      if (!bet.round.equals(roundAddress)) throw new Error("PlayBet account round mismatch");
      if (!pubkey.equals(this.playBetAddress(roundId, bet.player))) throw new Error("PlayBet PDA mismatch");
      if (bet.settled) continue;
      bets.push({ address: pubkey.toBase58(), roundId, player: bet.player.toBase58(), nonce: "0", kind: "play" });
      if (bets.length >= limit) break;
    }
    return bets;
  }

  async settleBet(roundId: string, player: string, nonce: string, kind: ChainBet["kind"] = "wallet"): Promise<string> {
    const playerKey = new PublicKey(player);
    const address = kind === "play" ? this.playBetAddress(roundId, playerKey) : this.betAddress(roundId, playerKey, nonce);
    return this.settleBets(roundId, [{ roundId, player, nonce, kind, address: address.toBase58() }]);
  }

  async refundBet(roundId: string, player: string, nonce: string, kind: ChainBet["kind"] = "wallet"): Promise<string> {
    const playerKey = new PublicKey(player);
    const address = kind === "play" ? this.playBetAddress(roundId, playerKey) : this.betAddress(roundId, playerKey, nonce);
    return this.refundBets(roundId, [{ roundId, player, nonce, kind, address: address.toBase58() }]);
  }

  private settlementInstructions(name: "settle_bet" | "refund_bet", roundId: string, bets: ChainBet[],
    expectedPayouts?: bigint[]) {
    if (bets.length < 1 || bets.length > 4) throw new Error("settlement batch must contain 1..4 bets");
    if (name === "settle_bet" && SETTLEMENT_PAYOUT_ARGUMENT && expectedPayouts?.length !== bets.length) {
      throw new Error("V3 settlement needs an independently read payout for every bet");
    }
    return bets.map((bet, index) => {
      if (bet.roundId !== roundId) throw new Error("bet belongs to another round");
      const playerKey = new PublicKey(bet.player);
      const isPlay = bet.kind === "play";
      const address = isPlay ? this.playBetAddress(roundId, playerKey) : this.betAddress(roundId, playerKey, bet.nonce);
      if (address.toBase58() !== bet.address) throw new Error("bet PDA differs from scanned account");
      const args = name === "settle_bet" && SETTLEMENT_PAYOUT_ARGUMENT
        ? u64(expectedPayouts![index]) : Buffer.alloc(0);
      return this.instruction(isPlay ? (name === "settle_bet" ? "settle_play_bet" : "refund_play_bet") : name, [
        { pubkey: this.vaultAddress, isSigner: false, isWritable: true },
        { pubkey: this.exitGuardAddress, isSigner: false, isWritable: true },
        { pubkey: this.roundAddress(roundId), isSigner: false, isWritable: true },
        { pubkey: address, isSigner: false, isWritable: true },
        { pubkey: isPlay ? this.playAddress(playerKey) : playerKey, isSigner: false, isWritable: true },
      ], args);
    });
  }

  async settleBets(roundId: string, bets: ChainBet[]): Promise<string> {
    if (!SETTLEMENT_PAYOUT_ARGUMENT) return this.sendMany(this.settlementInstructions("settle_bet", roundId, bets));
    if (bets.length < 1 || bets.length > 4) throw new Error("settlement batch must contain 1..4 bets");
    const roundAddress = this.roundAddress(roundId);
    const addresses = bets.map((bet) => new PublicKey(bet.address));
    const { value } = await this.connection.getMultipleAccountsInfoAndContext([roundAddress, ...addresses], "confirmed");
    const [roundAccount, ...betAccounts] = value;
    if (!roundAccount?.owner.equals(this.programId) || roundAccount.data.length !== ROUND_ACCOUNT_BYTES) {
      throw new Error("revealed settlement round is unavailable");
    }
    const round = decodeRound(roundAccount.data);
    if (round.id !== BigInt(roundId) || !round.vault.equals(this.vaultAddress) || round.state !== 1) {
      throw new Error("settlement round changed before payout quote");
    }
    const payouts = bets.map((bet, index) => {
      const account = betAccounts[index];
      if (!account?.owner.equals(this.programId)) throw new Error("unsettled bet is unavailable");
      const isPlay = bet.kind === "play";
      const decoded = isPlay ? decodePlayBet(account.data) : decodeBet(account.data);
      if (!decoded.round.equals(roundAddress) || decoded.player.toBase58() !== bet.player ||
          decoded.settled || (!isPlay && (decoded as DecodedBet).nonce !== BigInt(bet.nonce))) {
        throw new Error("bet changed before payout quote");
      }
      const expectedAddress = isPlay
        ? this.playBetAddress(roundId, decoded.player)
        : this.betAddress(roundId, decoded.player, bet.nonce);
      if (!expectedAddress.equals(addresses[index])) throw new Error("settlement bet PDA changed");
      const payout = settlementPayoutLamports(decoded.stake, decoded.requestedBps, round.crashBps);
      if (payout > decoded.maxPayout) throw new Error("quoted payout exceeds bet reserve");
      return payout;
    });
    return this.sendMany(this.settlementInstructions("settle_bet", roundId, bets, payouts));
  }

  async refundBets(roundId: string, bets: ChainBet[]): Promise<string> {
    return this.sendMany(this.settlementInstructions("refund_bet", roundId, bets));
  }
}
