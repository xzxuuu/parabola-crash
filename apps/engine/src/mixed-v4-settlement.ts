import { createHash } from "node:crypto";
import { PublicKey, TransactionInstruction, type AccountInfo, type Connection } from "@solana/web3.js";
import type { ChainBet } from "./chain.ts";
import { LIVE_V2_DEVNET_PROGRAMDATA_SHA256 as PINNED_LIVE_V2_PROGRAMDATA,
  verifyStartupProgramData } from "./programdata-guard.ts";
import { SourceOnlyReferralV4SettlementAdapter,
  type ScannedBetV4, type ScannedPlayBetV4 } from "./referral-v4-settlement.ts";
import { decodeBet, decodePlayBet, decodeRound, PLAY_BET_ACCOUNT_BYTES,
  ROUND_ACCOUNT_BYTES, settlementPayoutLamports, WALLET_BET_ACCOUNT_BYTES } from "./solana.ts";

/** The exact full ProgramData hash pinned by the running V2 Devnet engine.
 * A staged candidate must be different even if an operator supplies a V4 IDL. */
export const LIVE_V2_DEVNET_PROGRAMDATA_SHA256 =
  PINNED_LIVE_V2_PROGRAMDATA;
const SHA256 = /^[0-9a-f]{64}$/;
const U64_MAX = (1n << 64n) - 1n;
const MAX_ROUND_BETS = 4096;
const MAX_BATCH = 4;

type LegacyBet = ChainBet & { kind: "wallet" | "play" };
export type MixedSettlementBet = LegacyBet | ScannedBetV4 | ScannedPlayBetV4;
export type MixedSettlementAction = "settle" | "refund";

export interface MixedSettlementScan {
  roundId: string;
  contextSlot: string;
  action: MixedSettlementAction;
  outstandingBets: string;
  bets: MixedSettlementBet[];
}

export interface PreparedMixedSettlement {
  kind: MixedSettlementBet["kind"];
  betAddress: string;
  expectedPayoutLamports: bigint;
  instruction: TransactionInstruction;
}

export interface ReviewedMixedV4Candidate {
  network: "devnet" | "localnet";
  /** Independently reviewed SHA-256 of the complete finalized ProgramData account. */
  programDataSha256: string;
  /** Independently reviewed SHA-256 of candidateIdlBytes; never the live served IDL. */
  idlSha256: string;
  candidateIdlBytes: Uint8Array;
  /** An explicit local validator exception; no public network can use it. */
  allowLocalnet?: boolean;
}

function disc(namespace: "account" | "global", name: string): Buffer {
  return createHash("sha256").update(`${namespace}:${name}`).digest().subarray(0, 8);
}

function u64(value: string | bigint): Buffer {
  const integer = BigInt(value);
  if (integer < 0n || integer > U64_MAX) throw new Error("mixed settlement value outside u64");
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64LE(integer);
  return bytes;
}

function slot(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0 || String(parsed) !== value) {
    throw new Error("invalid mixed settlement minimum context slot");
  }
  return parsed;
}

function anchored(account: AccountInfo<Buffer> | null, program: PublicKey,
  name: string, length: number): Buffer {
  if (!account || account.executable || !account.owner.equals(program) ||
      account.data.length !== length || !account.data.subarray(0, 8).equals(disc("account", name))) {
    throw new Error(`invalid mixed settlement ${name} owner, discriminator, or length`);
  }
  return account.data;
}

const TERMINAL_ABI = [
  ["settle_bet", ["vault", "exit_guard", "round", "bet", "player"], [["expected_payout", "u64"]]],
  ["refund_bet", ["vault", "exit_guard", "round", "bet", "player"], []],
  ["settle_play_bet", ["vault", "exit_guard", "round", "play_bet", "play"], [["expected_payout", "u64"]]],
  ["refund_play_bet", ["vault", "exit_guard", "round", "play_bet", "play"], []],
  ["settle_referral_bet_v4", ["vault", "exit_guard", "round", "bet", "escrow", "epoch", "owner_volume", "player"], [["expected_payout", "u64"]]],
  ["refund_referral_bet_v4", ["vault", "exit_guard", "round", "bet", "escrow", "epoch", "owner_volume", "player"], []],
  ["settle_referral_play_bet_v4", ["vault", "exit_guard", "round", "play_bet_v4", "play", "escrow", "epoch", "owner_volume"], [["expected_payout", "u64"]]],
  ["refund_referral_play_bet_v4", ["vault", "exit_guard", "round", "play_bet_v4", "play", "escrow", "epoch", "owner_volume"], []],
] as const;

/** The existing round controller uses these instructions on a V4 deployment.
 * Keep its source-only gateway pinned to their exact candidate account metas. */
const ROUND_ENGINE_ABI = [
  ["open_round", [["vault", true, false], ["exit_guard", false, false],
    ["round", true, false], ["operator", true, true],
    ["system_program", false, false]],
    [["round_id", "u64"], ["start_slot", "u64"], ["duration_slots", "u64"]]],
  ["capture_entropy", [["round", true, false], ["slot_hashes", false, false]], []],
  ["reveal_round", [["vault", true, false], ["round", true, false]],
    [["seed", { array: ["u8", 32] }]]],
  ["cancel_round", [["vault", true, false], ["round", true, false]], []],
] as const;

export const MIXED_V4_ACCOUNT_LAYOUT: Record<string, {
  bytes: number; fields: Record<string, [number, string]>
}> = {
  Vault: { bytes: 198, fields: {
    admin: [8, "pubkey"], operator: [40, "pubkey"], fee_recipient: [72, "pubkey"],
    next_seed_commitment: [104, "array:u8:32"], next_round_id: [136, "u64"],
    active_round_id: [144, "u64"], total_shares: [152, "u64"],
    unsettled_stakes: [160, "u64"], reserved_payout: [168, "u64"],
    operator_bond: [176, "u64"], accrued_fees: [184, "u64"],
    protocol_fee_bps: [192, "u16"], active: [194, "bool"],
    paused: [195, "bool"], chain_requires_rotation: [196, "bool"],
    bump: [197, "u8"],
  } },
  ExitGuard: { bytes: 49, fields: {
    vault: [8, "pubkey"], next_round_earliest_slot: [40, "u64"],
    bump: [48, "u8"],
  } },
  Round: { bytes: 191, fields: {
    vault: [8, "pubkey"], id: [40, "u64"], start_slot: [48, "u64"],
    end_slot: [56, "u64"], seed_commitment: [64, "array:u8:32"],
    entropy_hash: [96, "array:u8:32"], revealed_seed: [128, "array:u8:32"],
    crash_bps: [160, "u32"], total_stakes: [164, "u64"],
    reserved_payout: [172, "u64"], outstanding_bets: [180, "u64"],
    entropy_captured: [188, "bool"], state: [189, "u8"], bump: [190, "u8"],
  } },
  Bet: { bytes: WALLET_BET_ACCOUNT_BYTES, fields: {
    round: [8, "pubkey"], player: [40, "pubkey"], nonce: [72, "u64"],
    stake: [80, "u64"], max_cashout_bps: [88, "u32"], max_payout: [92, "u64"],
    requested_bps: [100, "u32"], cashout_slot: [104, "u64"], payout: [112, "u64"],
    settled: [120, "bool"], bump: [121, "u8"],
  } },
  PlayBet: { bytes: PLAY_BET_ACCOUNT_BYTES, fields: {
    round: [8, "pubkey"], player: [40, "pubkey"], stake: [136, "u64"],
    max_cashout_bps: [144, "u32"], max_payout: [148, "u64"],
    requested_bps: [156, "u32"], cashout_slot: [160, "u64"],
    payout: [168, "u64"], settled_slot: [176, "u64"],
    settled: [184, "bool"], bump: [185, "u8"],
  } },
  BetV4: { bytes: 234, fields: {
    round: [8, "pubkey"], player: [40, "pubkey"], referrer: [72, "pubkey"],
    escrow: [104, "pubkey"], epoch: [136, "pubkey"], nonce: [168, "u64"],
    stake: [176, "u64"], max_cashout_bps: [184, "u32"], max_payout: [188, "u64"],
    requested_bps: [196, "u32"], cashout_slot: [200, "u64"], placed_slot: [208, "u64"],
    payout: [216, "u64"], referral_reserve: [224, "u64"],
    settled: [232, "bool"], bump: [233, "u8"],
  } },
  PlayBetV4: { bytes: 298, fields: {
    round: [8, "pubkey"], player: [40, "pubkey"], delegate: [72, "pubkey"],
    rent_payer: [104, "pubkey"], referrer: [136, "pubkey"],
    escrow: [168, "pubkey"], epoch: [200, "pubkey"], stake: [232, "u64"],
    max_cashout_bps: [240, "u32"], max_payout: [244, "u64"],
    requested_bps: [252, "u32"], cashout_slot: [256, "u64"], placed_slot: [264, "u64"],
    payout: [272, "u64"], referral_reserve: [280, "u64"],
    settled_slot: [288, "u64"], settled: [296, "bool"], bump: [297, "u8"],
  } },
  PlayAccount: { bytes: 81, fields: { owner: [8, "pubkey"], bump: [80, "u8"] } },
  ReferralEscrowV4: { bytes: 318, fields: {
    vault: [8, "pubkey"], campaign_id_hash: [104, "array:u8:32"],
    starts_at_slot: [168, "u64"], epoch_length_slots: [176, "u64"],
    volume_bps: [184, "u16"], phase: [316, "u8"],
  } },
  ReferralEpochV4: { bytes: 204, fields: {
    escrow: [8, "pubkey"], index: [40, "u64"], end_slot: [48, "u64"],
    open_bets: [56, "u64"], pending_stake: [64, "u128"],
    published: [202, "bool"],
  } },
  OwnerEpochVolumeV4: { bytes: 202, fields: {
    escrow: [8, "pubkey"], epoch: [40, "pubkey"], owner: [72, "pubkey"],
    referrer: [104, "pubkey"], pending_stake: [136, "u128"],
    open_bets: [184, "u64"], status: [200, "u8"],
  } },
};

function fixedType(type: unknown): [string, number] {
  const fixed: Record<string, number> = {
    pubkey: 32, u8: 1, bool: 1, u16: 2, u32: 4, u64: 8, u128: 16,
  };
  if (typeof type === "string" && Object.hasOwn(fixed, type)) return [type, fixed[type]];
  if (typeof type === "object" && type && "array" in type &&
      Array.isArray(type.array) && type.array.length === 2 &&
      type.array[0] === "u8" && Number.isSafeInteger(type.array[1]) &&
      type.array[1] >= 0) {
    return [`array:u8:${type.array[1]}`, type.array[1]];
  }
  throw new Error("mixed V4 candidate IDL uses an unsupported fixed account type");
}

/** Validate settlement and core round-controller surfaces before V4 runtime
 * composition. The candidate's full hash is required because ABI shape is not a
 * sufficient review of the deployed program. */
export function assertReviewedMixedV4Candidate(candidate: ReviewedMixedV4Candidate,
  programId: PublicKey): void {
  if (!SHA256.test(candidate.programDataSha256) || !SHA256.test(candidate.idlSha256)) {
    throw new Error("mixed V4 settlement requires reviewed ProgramData and IDL SHA-256 pins");
  }
  if (candidate.network === "devnet" &&
      candidate.programDataSha256 === LIVE_V2_DEVNET_PROGRAMDATA_SHA256) {
    throw new Error("mixed V4 settlement cannot use the live V2 Devnet fingerprint");
  }
  if (candidate.network === "localnet" && candidate.allowLocalnet !== true) {
    throw new Error("mixed V4 localnet settlement requires explicit opt-in");
  }
  if (candidate.network !== "devnet" && candidate.network !== "localnet") {
    throw new Error("mixed V4 settlement supports only Devnet or localnet");
  }
  const actual = createHash("sha256").update(candidate.candidateIdlBytes).digest("hex");
  if (actual !== candidate.idlSha256) throw new Error("mixed V4 candidate IDL SHA-256 mismatch");
  let idl: { address?: string; metadata?: { name?: string }; instructions?: Array<{
    name?: string; discriminator?: number[]; args?: Array<{ name?: string; type?: unknown }>;
    accounts?: Array<{ name?: string; writable?: boolean; signer?: boolean }>;
  }>; accounts?: Array<{ name?: string; discriminator?: number[] }>;
    types?: Array<{ name?: string; type?: { kind?: string;
      fields?: Array<{ name?: string; type?: unknown }> } }> };
  try { idl = JSON.parse(Buffer.from(candidate.candidateIdlBytes).toString("utf8")); }
  catch { throw new Error("mixed V4 candidate IDL is not JSON"); }
  if (idl?.address !== programId.toBase58() || idl.metadata?.name !== "crash_bankroll" ||
      !Array.isArray(idl.instructions) || !Array.isArray(idl.accounts) ||
      !Array.isArray(idl.types)) {
    throw new Error("mixed V4 candidate IDL program identity mismatch");
  }
  for (const [name, expected] of Object.entries(MIXED_V4_ACCOUNT_LAYOUT)) {
    const matches = idl.accounts.filter((item) => item.name === name);
    if (matches.length !== 1 || !Buffer.from(matches[0].discriminator ?? []).equals(disc("account", name))) {
      throw new Error(`mixed V4 candidate IDL account ABI mismatch: ${name}`);
    }
    const types = idl.types.filter((item) => item.name === name);
    if (types.length !== 1 || types[0].type?.kind !== "struct" ||
        !Array.isArray(types[0].type.fields)) {
      throw new Error(`mixed V4 candidate IDL account layout mismatch: ${name}`);
    }
    let cursor = 8;
    const fields = new Map<string, [number, string]>();
    for (const field of types[0].type.fields) {
      if (!field.name || fields.has(field.name)) {
        throw new Error(`mixed V4 candidate IDL duplicate account field: ${name}`);
      }
      const [type, length] = fixedType(field.type);
      fields.set(field.name, [cursor, type]);
      cursor += length;
    }
    if (cursor !== expected.bytes || Object.entries(expected.fields).some(([field, shape]) =>
      JSON.stringify(fields.get(field)) !== JSON.stringify(shape))) {
      throw new Error(`mixed V4 candidate IDL account layout mismatch: ${name}`);
    }
  }
  for (const [name, names, args] of TERMINAL_ABI) {
    const matches = idl.instructions.filter((item) => item.name === name);
    const ix = matches[0];
    const expectedAccounts = names.map((account) => [account, true, false]);
    if (matches.length !== 1 || !Buffer.from(ix?.discriminator ?? []).equals(disc("global", name)) ||
        JSON.stringify(ix.args?.map((arg) => [arg.name, arg.type])) !== JSON.stringify(args) ||
        JSON.stringify(ix.accounts?.map((account) =>
          [account.name, !!account.writable, !!account.signer])) !== JSON.stringify(expectedAccounts)) {
      throw new Error(`mixed V4 candidate IDL terminal ABI mismatch: ${name}`);
    }
  }
  for (const [name, accounts, args] of ROUND_ENGINE_ABI) {
    const matches = idl.instructions.filter((item) => item.name === name);
    const ix = matches[0];
    if (matches.length !== 1 || !Buffer.from(ix?.discriminator ?? []).equals(disc("global", name)) ||
        JSON.stringify(ix.args?.map((arg) => [arg.name, arg.type])) !== JSON.stringify(args) ||
        JSON.stringify(ix.accounts?.map((account) =>
          [account.name, !!account.writable, !!account.signer])) !== JSON.stringify(accounts)) {
      throw new Error(`mixed V4 candidate IDL round engine ABI mismatch: ${name}`);
    }
  }
}

/** Source-only planner. It has no keypair, send method, controller registration,
 * relay integration, or public API. Every operation rechecks finalized binary
 * identity and fails if one of the four account scans is unavailable. */
export class SourceOnlyMixedV4SettlementGateway {
  readonly connection: Connection;
  readonly programId: PublicKey;
  readonly vaultAddress: PublicKey;
  readonly exitGuardAddress: PublicKey;
  private readonly candidate: ReviewedMixedV4Candidate;
  private readonly v4: SourceOnlyReferralV4SettlementAdapter;

  private constructor(connection: Connection, programId: PublicKey,
    candidate: ReviewedMixedV4Candidate) {
    this.connection = connection;
    this.programId = programId;
    this.candidate = { ...candidate,
      candidateIdlBytes: Buffer.from(candidate.candidateIdlBytes) };
    this.v4 = new SourceOnlyReferralV4SettlementAdapter(connection, programId);
    this.vaultAddress = this.v4.vaultAddress;
    this.exitGuardAddress = this.v4.exitGuardAddress;
  }

  static async create(connection: Connection, programId: PublicKey,
    candidate: ReviewedMixedV4Candidate): Promise<SourceOnlyMixedV4SettlementGateway> {
    assertReviewedMixedV4Candidate(candidate, programId);
    const gateway = new SourceOnlyMixedV4SettlementGateway(connection, programId, candidate);
    await gateway.assertDeployment();
    return gateway;
  }

  get candidateIdentity(): Readonly<Pick<ReviewedMixedV4Candidate,
    "network" | "programDataSha256" | "idlSha256">> {
    return { network: this.candidate.network,
      programDataSha256: this.candidate.programDataSha256,
      idlSha256: this.candidate.idlSha256 };
  }

  /** Recheck the reviewed binary at the send boundary, including retries. */
  async assertCurrentDeployment(): Promise<void> {
    await this.assertDeployment();
  }

  private async assertDeployment(): Promise<void> {
    if (this.candidate.network === "localnet") return;
    await verifyStartupProgramData(this.connection, this.programId, "devnet",
      this.candidate.programDataSha256);
  }

  private roundAddress(roundId: string): PublicKey {
    return PublicKey.findProgramAddressSync([Buffer.from("round"), u64(roundId)], this.programId)[0];
  }

  private async readRound(roundId: string, minimum?: number) {
    const address = this.roundAddress(roundId);
    const result = await this.connection.getAccountInfoAndContext(address, {
      commitment: "confirmed", ...(minimum === undefined ? {} : { minContextSlot: minimum }),
    });
    if (!Number.isSafeInteger(result.context.slot) || result.context.slot < (minimum ?? 0)) {
      throw new Error("mixed settlement Round RPC context is stale");
    }
    const data = anchored(result.value, this.programId, "Round", ROUND_ACCOUNT_BYTES);
    const round = decodeRound(data);
    const [expected, bump] = PublicKey.findProgramAddressSync([
      Buffer.from("round"), u64(roundId),
    ], this.programId);
    if (!address.equals(expected) || round.bump !== bump || !round.vault.equals(this.vaultAddress) ||
        round.id !== BigInt(roundId) || (round.state !== 1 && round.state !== 2) ||
        round.outstandingBets > BigInt(MAX_ROUND_BETS) ||
        (round.state === 1 && (round.crashBps < 10_000 || round.crashBps > 1_000_000))) {
      throw new Error("mixed settlement Round is not a canonical terminal round");
    }
    return { slot: result.context.slot, round };
  }

  private async scanLegacy(roundId: string, kind: "wallet" | "play", minimum: number): Promise<LegacyBet[]> {
    const round = this.roundAddress(roundId);
    const size = kind === "wallet" ? WALLET_BET_ACCOUNT_BYTES : PLAY_BET_ACCOUNT_BYTES;
    const name = kind === "wallet" ? "Bet" : "PlayBet";
    const accounts = await this.connection.getProgramAccounts(this.programId, {
      commitment: "confirmed", minContextSlot: minimum,
      filters: [{ dataSize: size }, { memcmp: { offset: 8, bytes: round.toBase58() } },
        { memcmp: { offset: kind === "wallet" ? 120 : 184, bytes: "1" } }],
    });
    if (accounts.length > MAX_ROUND_BETS) throw new Error("mixed settlement legacy scan exceeds round cap");
    const rows: LegacyBet[] = [];
    const seen = new Set<string>();
    for (const { pubkey, account } of accounts) {
      const data = anchored(account, this.programId, name, size);
      const bet = kind === "wallet" ? decodeBet(data) : decodePlayBet(data);
      const seeds = kind === "wallet"
        ? [Buffer.from("bet"), round.toBuffer(), bet.player.toBuffer(), u64((bet as ReturnType<typeof decodeBet>).nonce)]
        : [Buffer.from("play_bet"), round.toBuffer(), bet.player.toBuffer()];
      const [address, bump] = PublicKey.findProgramAddressSync(seeds, this.programId);
      if (!bet.round.equals(round) || !pubkey.equals(address) || bet.bump !== bump || bet.settled ||
          bet.stake < 10_000_000n || bet.stake > 10_000_000_000n ||
          bet.maxCashoutBps < 10_103 || bet.maxCashoutBps > 1_000_000 ||
          bet.maxPayout !== bet.stake * BigInt(bet.maxCashoutBps) / 10_000n ||
          (bet.requestedBps !== 0 && (bet.requestedBps < 10_103 || bet.requestedBps > bet.maxCashoutBps)) ||
          (bet.requestedBps === 0 ? bet.cashoutSlot !== 0n : bet.cashoutSlot === 0n) ||
          bet.payout !== 0n || (kind === "play" && (bet as ReturnType<typeof decodePlayBet>).settledSlot !== 0n) ||
          seen.has(pubkey.toBase58())) {
        throw new Error(`invalid or repeated unsettled ${name} account`);
      }
      seen.add(pubkey.toBase58());
      rows.push({ address: pubkey.toBase58(), roundId, player: bet.player.toBase58(),
        nonce: kind === "wallet" ? (bet as ReturnType<typeof decodeBet>).nonce.toString() : "0", kind });
    }
    return rows;
  }

  /** Exercise every account generation before opening an empty Round. A
   * rejected filtered scan must stop round creation before players can bet. */
  async assertUnopenedRoundScans(roundId: string, minContextSlot: string): Promise<void> {
    await this.assertDeployment();
    const minimum = slot(minContextSlot);
    if (minimum === undefined) throw new Error("mixed settlement preflight needs a context slot");
    const [wallet, play, directV4, playV4] = await Promise.all([
      this.scanLegacy(roundId, "wallet", minimum),
      this.scanLegacy(roundId, "play", minimum),
      this.v4.scanUnsettled(roundId, MAX_ROUND_BETS, minContextSlot),
      this.v4.scanUnsettledPlay(roundId, MAX_ROUND_BETS, minContextSlot),
    ]);
    if (wallet.length + play.length + directV4.length + playV4.length !== 0) {
      throw new Error("mixed settlement preflight found accounts for an unopened round");
    }
    await this.assertDeployment();
  }

  async scanRound(roundId: string, minContextSlot?: string): Promise<MixedSettlementScan> {
    await this.assertDeployment();
    const start = await this.readRound(roundId, slot(minContextSlot));
    const floor = String(start.slot);
    // All scans must succeed; Promise.all rejects on any unavailable provider.
    const [wallet, play, directV4, playV4] = await Promise.all([
      this.scanLegacy(roundId, "wallet", start.slot),
      this.scanLegacy(roundId, "play", start.slot),
      this.v4.scanUnsettled(roundId, MAX_ROUND_BETS, floor),
      this.v4.scanUnsettledPlay(roundId, MAX_ROUND_BETS, floor),
    ]);
    const bets: MixedSettlementBet[] = [...wallet, ...play, ...directV4, ...playV4];
    const addresses = bets.map((bet) => bet.address);
    if (bets.length > MAX_ROUND_BETS || new Set(addresses).size !== addresses.length ||
        BigInt(bets.length) !== start.round.outstandingBets) {
      throw new Error("mixed settlement scan does not match canonical Round outstanding count");
    }
    const end = await this.readRound(roundId, start.slot);
    if (end.round.state !== start.round.state ||
        end.round.outstandingBets !== start.round.outstandingBets) {
      throw new Error("mixed settlement Round changed during account scans");
    }
    await this.assertDeployment();
    bets.sort((a, b) => a.address.localeCompare(b.address));
    return { roundId, contextSlot: String(end.slot),
      action: end.round.state === 1 ? "settle" : "refund",
      outstandingBets: end.round.outstandingBets.toString(), bets };
  }

  private async prepareLegacy(roundId: string, bets: LegacyBet[],
    action: MixedSettlementAction, minimum: number): Promise<PreparedMixedSettlement[]> {
    if (bets.length === 0) return [];
    const roundAddress = this.roundAddress(roundId);
    const addresses = bets.map((bet) => new PublicKey(bet.address));
    const playAddresses = bets.filter((bet) => bet.kind === "play").map((bet) =>
      PublicKey.findProgramAddressSync([
        Buffer.from("play"), new PublicKey(bet.player).toBuffer(),
      ], this.programId)[0]);
    const result = await this.connection.getMultipleAccountsInfoAndContext(
      [roundAddress, ...addresses, ...playAddresses], {
      commitment: "confirmed", minContextSlot: minimum,
    });
    if (result.context.slot < minimum) throw new Error("mixed legacy settlement RPC context is stale");
    const round = decodeRound(anchored(result.value[0], this.programId, "Round", ROUND_ACCOUNT_BYTES));
    if (!round.vault.equals(this.vaultAddress) || round.id !== BigInt(roundId) ||
        round.state !== (action === "settle" ? 1 : 2)) {
      throw new Error("mixed legacy settlement Round phase changed");
    }
    for (const [index, playAddress] of playAddresses.entries()) {
      const data = anchored(result.value[1 + bets.length + index], this.programId,
        "PlayAccount", 81);
      const [expected, bump] = PublicKey.findProgramAddressSync([
        Buffer.from("play"), data.subarray(8, 40),
      ], this.programId);
      if (!playAddress.equals(expected) || data[80] !== bump) {
        throw new Error("mixed legacy PlayAccount payout destination differs from owner");
      }
    }
    return bets.map((bet, index) => {
      const kind = bet.kind;
      const data = anchored(result.value[index + 1], this.programId,
        kind === "wallet" ? "Bet" : "PlayBet",
        kind === "wallet" ? WALLET_BET_ACCOUNT_BYTES : PLAY_BET_ACCOUNT_BYTES);
      const decoded = kind === "wallet" ? decodeBet(data) : decodePlayBet(data);
      const seeds = kind === "wallet"
        ? [Buffer.from("bet"), roundAddress.toBuffer(), decoded.player.toBuffer(), u64((decoded as ReturnType<typeof decodeBet>).nonce)]
        : [Buffer.from("play_bet"), roundAddress.toBuffer(), decoded.player.toBuffer()];
      const [address, bump] = PublicKey.findProgramAddressSync(seeds, this.programId);
      if (!decoded.round.equals(roundAddress) || !address.equals(addresses[index]) || decoded.bump !== bump ||
          decoded.player.toBase58() !== bet.player || decoded.settled ||
          (kind === "wallet" && (decoded as ReturnType<typeof decodeBet>).nonce.toString() !== bet.nonce) ||
          (kind === "play" && bet.nonce !== "0") ||
          decoded.stake < 10_000_000n || decoded.stake > 10_000_000_000n ||
          decoded.maxCashoutBps < 10_103 || decoded.maxCashoutBps > 1_000_000 ||
          decoded.maxPayout !== decoded.stake * BigInt(decoded.maxCashoutBps) / 10_000n ||
          (decoded.requestedBps !== 0 &&
            (decoded.requestedBps < 10_103 || decoded.requestedBps > decoded.maxCashoutBps)) ||
          (decoded.requestedBps === 0 ? decoded.cashoutSlot !== 0n : decoded.cashoutSlot === 0n) ||
          decoded.payout !== 0n ||
          (kind === "play" && (decoded as ReturnType<typeof decodePlayBet>).settledSlot !== 0n)) {
        throw new Error("mixed legacy bet changed before settlement quote");
      }
      const payout = action === "settle"
        ? settlementPayoutLamports(decoded.stake, decoded.requestedBps, round.crashBps)
        : decoded.requestedBps > 0
          ? decoded.stake * BigInt(decoded.requestedBps) / 10_000n : decoded.stake;
      if (payout > decoded.maxPayout || payout > U64_MAX) {
        throw new Error("mixed legacy quoted payout exceeds bet reserve");
      }
      const name = kind === "wallet"
        ? (action === "settle" ? "settle_bet" : "refund_bet")
        : (action === "settle" ? "settle_play_bet" : "refund_play_bet");
      const destination = kind === "wallet" ? decoded.player : PublicKey.findProgramAddressSync([
        Buffer.from("play"), decoded.player.toBuffer(),
      ], this.programId)[0];
      const instruction = new TransactionInstruction({
        programId: this.programId,
        keys: [this.vaultAddress, this.exitGuardAddress, roundAddress, addresses[index], destination]
          .map((pubkey) => ({ pubkey, isSigner: false, isWritable: true })),
        data: Buffer.concat([disc("global", name), ...(action === "settle" ? [u64(payout)] : [])]),
      });
      return { kind, betAddress: address.toBase58(), expectedPayoutLamports: payout, instruction };
    });
  }

  /** Prepare at most four instructions and re-read every account. No send API. */
  async prepareNextBatch(scan: MixedSettlementScan): Promise<PreparedMixedSettlement[]> {
    await this.assertDeployment();
    if (scan.bets.length > MAX_ROUND_BETS ||
        BigInt(scan.bets.length) !== BigInt(scan.outstandingBets)) {
      throw new Error("mixed settlement snapshot is incomplete");
    }
    const selected = scan.bets.slice(0, MAX_BATCH);
    if (new Set(scan.bets.map((bet) => bet.address)).size !== scan.bets.length ||
        scan.bets.some((bet) => bet.roundId !== scan.roundId ||
          !["wallet", "play", "referral-v4", "referral-play-v4"].includes(bet.kind))) {
      throw new Error("mixed settlement snapshot has duplicate or wrong-round bets");
    }
    const minimum = slot(scan.contextSlot)!;
    const round = await this.readRound(scan.roundId, minimum);
    if (round.round.outstandingBets.toString() !== scan.outstandingBets ||
        (round.round.state === 1 ? "settle" : "refund") !== scan.action) {
      throw new Error("mixed settlement snapshot changed before instruction preparation");
    }
    if (selected.length === 0) {
      await this.assertDeployment();
      return [];
    }
    const legacy = selected.filter((bet): bet is LegacyBet => bet.kind === "wallet" || bet.kind === "play");
    const direct = selected.filter((bet): bet is ScannedBetV4 => bet.kind === "referral-v4");
    const play = selected.filter((bet): bet is ScannedPlayBetV4 => bet.kind === "referral-play-v4");
    if (legacy.length + direct.length + play.length !== selected.length) {
      throw new Error("mixed settlement snapshot has an unknown bet version");
    }
    const [legacyPrepared, directPrepared, playPrepared] = await Promise.all([
      this.prepareLegacy(scan.roundId, legacy, scan.action, round.slot),
      direct.length ? this.v4.prepare(scan.roundId, direct, scan.action, String(round.slot)) : Promise.resolve([]),
      play.length ? this.v4.preparePlay(scan.roundId, play, scan.action, String(round.slot)) : Promise.resolve([]),
    ]);
    const byAddress = new Map<string, PreparedMixedSettlement>();
    for (const item of legacyPrepared) byAddress.set(item.betAddress, item);
    for (const item of directPrepared) byAddress.set(item.betAddress,
      { ...item, kind: "referral-v4" });
    for (const item of playPrepared) byAddress.set(item.betAddress,
      { ...item, kind: "referral-play-v4" });
    if (byAddress.size !== selected.length) throw new Error("mixed settlement preparation omitted a bet");
    const end = await this.readRound(scan.roundId, round.slot);
    if (end.round.state !== round.round.state ||
        end.round.outstandingBets !== round.round.outstandingBets) {
      throw new Error("mixed settlement Round changed during instruction preparation");
    }
    await this.assertDeployment();
    return selected.map((bet) => {
      const item = byAddress.get(bet.address);
      if (!item || item.kind !== bet.kind) throw new Error("mixed settlement prepared bet kind changed");
      return item;
    });
  }
}
