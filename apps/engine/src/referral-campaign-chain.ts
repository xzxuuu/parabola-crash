import { createHash } from "node:crypto";
import {
  ComputeBudgetProgram, PublicKey, SystemProgram,
  type AccountInfo, type ParsedTransactionWithMeta, type RpcResponseAndContext,
} from "@solana/web3.js";
import { decodeRound, decodeVault, ROUND_ACCOUNT_BYTES } from "./solana.ts";
import { campaignIdHash, campaignPolicyHash, type CampaignPolicy, type CampaignProofVerifier,
  type VerifiedCampaignEscrow, type VerifiedCampaignFunding, type VerifiedCampaignPayout,
  type VerifiedPublishedEpoch, type VerifiedApprovedAward,
  type VerifiedSettledWager, type VerifiedFeeCollection, type VerifiedEpochCompleteness,
  type VerifiedReferralBinding } from "./referral-campaign.ts";

const BASE58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const U64_MAX = (1n << 64n) - 1n;
const CAMPAIGN_ID = /^[a-z0-9][a-z0-9-]{0,47}$/;
const SIGNATURE = /^[1-9A-HJ-NP-Za-km-z]{64,88}$/;
const MAX_ESCROW_CONTEXT_LAG_SLOTS = 32;
const PLACEMENT_HISTORY_PAGE_SIZE = 1000;
// A bounded address scan improves pilot liveness. Paid campaigns still need a
// durable checkpointed archival placement index: providers may prune history
// or a spammed Bet address may exceed this budget.
const MAX_PLACEMENT_HISTORY_PAGES = 4;
const V3_MIN_STAKE = 10_000_000n;
const V3_MAX_STAKE = 10_000_000_000n;
const V3_MIN_CASHOUT_BPS = 10_103;
const V3_MAX_CASHOUT_BPS = 1_000_000;

export function assertIndependentReferralRpc(primary: string, audit: string,
  network: "devnet" | "localnet"): void {
  let primaryUrl: URL;
  let auditUrl: URL;
  try { primaryUrl = new URL(primary); auditUrl = new URL(audit); }
  catch { throw new Error("independent referral RPC URL is invalid"); }
  if (!/^https?:$/.test(auditUrl.protocol) ||
      (network === "devnet" && (auditUrl.protocol !== "https:" ||
        primaryUrl.hostname === auditUrl.hostname)) ||
      (network === "localnet" && primaryUrl.origin === auditUrl.origin)) {
    throw new Error("referral audit RPC must use an independent endpoint");
  }
}
const DISCS = new Map([
  "place_bet", "place_play_bet", "settle_bet", "settle_play_bet", "collect_fees",
  "fund_referral_escrow", "claim_referral_award",
].map((name) => [name, anchorDiscriminator("global:" + name)]));
const EVENT_DISCS = new Map([
  "BetPlaced", "PlayBetPlaced", "BetSettled", "PlayBetSettled",
].map((name) => [name, anchorDiscriminator("event:" + name)]));

function anchorDiscriminator(name: string): Buffer {
  return createHash("sha256").update(name).digest().subarray(0, 8);
}

function decodeBase58(value: string): Buffer {
  if (!value || value.length > 512) throw new Error("invalid base58 transaction data");
  let number = 0n;
  for (const character of value) {
    const digit = BASE58.indexOf(character);
    if (digit < 0) throw new Error("invalid base58 transaction data");
    number = number * 58n + BigInt(digit);
  }
  const hex = number.toString(16);
  const bytes = number === 0n ? Buffer.alloc(0) : Buffer.from(hex.length % 2 ? "0" + hex : hex, "hex");
  return Buffer.concat([Buffer.alloc(value.match(/^1*/)?.[0].length ?? 0), bytes]);
}

function canonicalAddress(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try { return new PublicKey(value).toBase58() === value ? value : null; }
  catch { return null; }
}

function successfulFinalizedTransaction(tx: ParsedTransactionWithMeta | null, signature: string): tx is ParsedTransactionWithMeta {
  return tx !== null && tx.meta?.err === null && Number.isSafeInteger(tx.slot) && tx.slot >= 0 &&
    tx.transaction.signatures[0] === signature;
}

function signedBy(tx: ParsedTransactionWithMeta, address: string): boolean {
  return tx.transaction.message.accountKeys.some((key) => key.signer && key.pubkey.toBase58() === address);
}

interface EventRecord { name: string; data: Buffer }

function programEvents(tx: ParsedTransactionWithMeta, programId: string): EventRecord[] {
  const logs = tx.meta?.logMessages;
  if (!logs) return [];
  const stack: Array<{ address: string; events: EventRecord[] }> = [];
  const events: EventRecord[] = [];
  for (const log of logs) {
    const invoke = /^Program ([1-9A-HJ-NP-Za-km-z]{32,44}) invoke \[[0-9]+\]$/.exec(log);
    if (invoke) { stack.push({ address: invoke[1], events: [] }); continue; }
    const exit = /^Program ([1-9A-HJ-NP-Za-km-z]{32,44}) (success|failed:.*)$/.exec(log);
    if (exit) {
      const frame = stack.pop();
      if (!frame || frame.address !== exit[1]) return [];
      if (exit[2] === "success") events.push(...frame.events);
      continue;
    }
    const data = /^Program data: ([A-Za-z0-9+/]+={0,2})$/.exec(log);
    if (!data || stack.at(-1)?.address !== programId) continue;
    const bytes = Buffer.from(data[1], "base64");
    if (bytes.toString("base64") !== data[1]) return [];
    for (const [name, disc] of EVENT_DISCS) {
      if (bytes.subarray(0, 8).equals(disc)) stack.at(-1)!.events.push({ name, data: bytes });
    }
  }
  return stack.length === 0 ? events : [];
}

type ProgramInstruction = ParsedTransactionWithMeta["transaction"]["message"]["instructions"][number];

/** Stable execution-order ordinal for top-level and inner instructions. */
function transactionInstructions(tx: ParsedTransactionWithMeta): Array<{
  index: number; instruction: ProgramInstruction; topLevel: boolean;
}> | null {
  const outer = tx.transaction.message.instructions;
  const groups = tx.meta?.innerInstructions ?? [];
  if (groups.some((group) => !Number.isSafeInteger(group.index) || group.index < 0 || group.index >= outer.length) ||
      new Set(groups.map((group) => group.index)).size !== groups.length) return null;
  const byParent = new Map(groups.map((group) => [group.index, group.instructions]));
  const result: Array<{ index: number; instruction: ProgramInstruction; topLevel: boolean }> = [];
  for (const [parent, instruction] of outer.entries()) {
    result.push({ index: result.length, instruction, topLevel: true });
    for (const inner of byParent.get(parent) ?? []) result.push({ index: result.length, instruction: inner,
      topLevel: false });
  }
  return result.length <= 65_536 ? result : null;
}

/** An epoch only needs to inspect settlement and fee collection calls. A
 * transaction cannot invoke this program unless its executable key is in the
 * signed message (including address table keys). When that key is present,
 * require recorded inner instructions before concluding there was no relevant
 * CPI. Log output alone is not a complete instruction trace. */
function epochReplayInterest(tx: ParsedTransactionWithMeta, program: PublicKey): boolean | null {
  const message = tx.transaction.message;
  const mentionsProgram = message.accountKeys.some((key) => key.pubkey.equals(program)) ||
    (tx.meta?.loadedAddresses?.writable ?? []).some((key) => key.equals(program)) ||
    (tx.meta?.loadedAddresses?.readonly ?? []).some((key) => key.equals(program)) ||
    message.instructions.some((instruction) => instruction.programId.equals(program));
  if (!mentionsProgram) {
    // An RPC response that reports a CPI without the executable account is
    // internally inconsistent; do not use it as evidence for an empty epoch.
    return tx.meta?.innerInstructions?.some((group) =>
      group.instructions.some((instruction) => instruction.programId.equals(program))) ? null : false;
  }
  if (!Array.isArray(tx.meta?.innerInstructions)) return null;
  const instructions = transactionInstructions(tx);
  if (!instructions) return null;
  for (const { instruction } of instructions) {
    if (!instruction.programId.equals(program)) continue;
    const data = instructionData(instruction, program);
    if (!data) return null;
    if (data.subarray(0, 8).equals(DISCS.get("settle_bet")!) ||
        data.subarray(0, 8).equals(DISCS.get("settle_play_bet")!) ||
        data.subarray(0, 8).equals(DISCS.get("collect_fees")!)) return true;
  }
  return false;
}

/** A caught CPI failure leaves the outer transaction successful. Pair each
 * Crash invocation with its own success log before crediting an instruction. */
function successfulProgramInstructions(tx: ParsedTransactionWithMeta, program: PublicKey): Set<number> | null {
  const instructions = transactionInstructions(tx);
  const logs = tx.meta?.logMessages;
  if (!instructions) return null;
  const programId = program.toBase58();
  const programCalls = instructions.filter(({ instruction }) => instruction.programId.equals(program));
  const indices = programCalls.map(({ index }) => index);
  // A successful transaction proves every top-level instruction completed.
  // If logs are truncated, inner CPI outcomes remain ambiguous and must not
  // be treated as a complete epoch proof.
  const topLevelFallback = () => programCalls.some((item) => !item.topLevel) ? null
    : new Set(programCalls.map(({ index }) => index));
  if (!logs) return topLevelFallback();
  const outcomes: boolean[] = [];
  const stack: Array<{ address: string; targetIndex: number | null }> = [];
  for (const log of logs) {
    const invoke = /^Program ([1-9A-HJ-NP-Za-km-z]{32,44}) invoke \[([0-9]+)\]$/.exec(log);
    if (invoke) {
      if (Number(invoke[2]) !== stack.length + 1) return topLevelFallback();
      const targetIndex = invoke[1] === programId ? outcomes.push(false) - 1 : null;
      stack.push({ address: invoke[1], targetIndex });
      continue;
    }
    const exit = /^Program ([1-9A-HJ-NP-Za-km-z]{32,44}) (success|failed:.*)$/.exec(log);
    if (exit) {
      const frame = stack.pop();
      if (!frame || frame.address !== exit[1]) return topLevelFallback();
      if (frame.targetIndex !== null) outcomes[frame.targetIndex] = exit[2] === "success";
    }
  }
  if (stack.length || outcomes.length !== indices.length) return topLevelFallback();
  return new Set(indices.filter((_, order) => outcomes[order]));
}

function instructionData(instruction: ProgramInstruction,
  program: PublicKey): Buffer | null {
  if (!instruction.programId.equals(program) || !("accounts" in instruction) ||
      !("data" in instruction) || typeof instruction.data !== "string") return null;
  return decodeBase58(instruction.data);
}

function keyAt(instruction: ProgramInstruction,
  index: number): string | null {
  return "accounts" in instruction && instruction.accounts[index]
    ? instruction.accounts[index].toBase58() : null;
}

function eventU64(bytes: Buffer, offset: number): bigint { return bytes.readBigUInt64LE(offset); }
function eventKey(bytes: Buffer, offset: number): string { return new PublicKey(bytes.subarray(offset, offset + 32)).toBase58(); }

export interface Placed {
  index: number;
  kind: "wallet" | "play";
  round: string;
  bet: string;
  owner: string;
  roundId: bigint;
  nonce: bigint | null;
  stake: bigint;
  maxCashoutBps: number;
}

function placedBets(tx: ParsedTransactionWithMeta, program: PublicKey, vaultAddress: string): Placed[] | null {
  const instructions = transactionInstructions(tx);
  const successful = successfulProgramInstructions(tx, program);
  if (!instructions || !successful) return null;
  const events = programEvents(tx, program.toBase58());
  const candidates: Placed[] = [];
  for (const { index, instruction } of instructions) {
    if (!successful.has(index)) continue;
    const data = instructionData(instruction, program);
    if (!data) continue;
    const wallet = data.subarray(0, 8).equals(DISCS.get("place_bet")!);
    const play = data.subarray(0, 8).equals(DISCS.get("place_play_bet")!);
    if (!wallet && !play) continue;
    if (data.length !== (wallet ? 28 : 20) || !("accounts" in instruction) ||
        instruction.accounts.length !== (wallet ? 5 : 8) || keyAt(instruction, 0) !== vaultAddress ||
        keyAt(instruction, wallet ? 4 : 7) !== SystemProgram.programId.toBase58()) return null;
    const round = keyAt(instruction, 1)!;
    const bet = keyAt(instruction, wallet ? 2 : 4)!;
    const nonce = wallet ? data.readBigUInt64LE(8) : null;
    const stake = data.readBigUInt64LE(wallet ? 16 : 8);
    const maxCashoutBps = data.readUInt32LE(wallet ? 24 : 16);
    if (stake === 0n) return null;
    const expectedEventName = wallet ? "BetPlaced" : "PlayBetPlaced";
    const matched = events.filter((item) => item.name === expectedEventName &&
      item.data.length === (wallet ? 68 : 92) && eventU64(item.data, wallet ? 56 : 80) === stake &&
      item.data.readUInt32LE(wallet ? 64 : 88) === maxCashoutBps &&
      (wallet ? eventU64(item.data, 48) === nonce && eventKey(item.data, 16) === keyAt(instruction, 3)
        : PublicKey.findProgramAddressSync(
          [Buffer.from("play"), new PublicKey(eventKey(item.data, 16)).toBuffer()], program)[0].toBase58() ===
          keyAt(instruction, 2)) &&
      PublicKey.findProgramAddressSync([
        Buffer.from("round"), item.data.subarray(8, 16),
      ], program)[0].toBase58() === round);
    if (matched.length !== 1) return null;
    const event = matched[0].data;
    const roundId = eventU64(event, 8);
    const owner = eventKey(event, 16);
    const roundBytes = Buffer.alloc(8);
    roundBytes.writeBigUInt64LE(roundId);
    const [expectedRound] = PublicKey.findProgramAddressSync([Buffer.from("round"), roundBytes], program);
    if (round !== expectedRound.toBase58()) return null;
    const betSeeds = wallet
      ? [Buffer.from("bet"), expectedRound.toBuffer(), new PublicKey(owner).toBuffer(), data.subarray(8, 16)]
      : [Buffer.from("play_bet"), expectedRound.toBuffer(), new PublicKey(owner).toBuffer()];
    const [expectedBet] = PublicKey.findProgramAddressSync(betSeeds, program);
    if (bet !== expectedBet.toBase58()) return null;
    if (wallet) {
      if (keyAt(instruction, 3) !== owner || !signedBy(tx, owner)) return null;
    } else {
      const [expectedPlay] = PublicKey.findProgramAddressSync(
        [Buffer.from("play"), new PublicKey(owner).toBuffer()], program);
      const [expectedSession] = PublicKey.findProgramAddressSync(
        [Buffer.from("play_session"), new PublicKey(owner).toBuffer()], program);
      if (keyAt(instruction, 2) !== expectedPlay.toBase58() ||
          keyAt(instruction, 3) !== expectedSession.toBase58() ||
          keyAt(instruction, 5) !== eventKey(event, 48) ||
          !signedBy(tx, keyAt(instruction, 5)!) || !signedBy(tx, keyAt(instruction, 6)!)) return null;
    }
    candidates.push({ index, kind: wallet ? "wallet" : "play", round, bet, owner, roundId, nonce,
      stake, maxCashoutBps });
  }
  return new Set(candidates.map((candidate) => candidate.bet)).size === candidates.length ? candidates : null;
}

interface Settled { index: number; payout: bigint; crashBps: number | null }

function settledBet(tx: ParsedTransactionWithMeta, program: PublicKey, vaultAddress: string,
  placement: Placed): Settled | null {
  const expectedInstruction = placement.kind === "wallet" ? "settle_bet" : "settle_play_bet";
  const expectedEventName = placement.kind === "wallet" ? "BetSettled" : "PlayBetSettled";
  const matches: number[] = [];
  const instructions = transactionInstructions(tx);
  const successful = successfulProgramInstructions(tx, program);
  if (!instructions || !successful) return null;
  for (const { index, instruction } of instructions) {
    if (!successful.has(index)) continue;
    const data = instructionData(instruction, program);
    if (!data || !data.equals(DISCS.get(expectedInstruction)!)) continue;
    if (!("accounts" in instruction) || instruction.accounts.length !== 5 ||
        keyAt(instruction, 0) !== vaultAddress || keyAt(instruction, 2) !== placement.round ||
        keyAt(instruction, 3) !== placement.bet) continue;
    if (placement.kind === "wallet" && keyAt(instruction, 4) !== placement.owner) continue;
    if (placement.kind === "play") {
      const [play] = PublicKey.findProgramAddressSync(
        [Buffer.from("play"), new PublicKey(placement.owner).toBuffer()], program);
      if (keyAt(instruction, 4) !== play.toBase58()) continue;
    }
    matches.push(index);
  }
  if (matches.length !== 1) return null;
  const events = programEvents(tx, program.toBase58()).filter((item) =>
    item.name === expectedEventName && item.data.length === (placement.kind === "wallet" ? 68 : 60) &&
    eventU64(item.data, 8) === placement.roundId && eventKey(item.data, 16) === placement.owner &&
    (placement.kind === "wallet" ? eventU64(item.data, 48) === placement.nonce : true));
  if (events.length !== 1) return null;
  const bytes = events[0].data;
  const payout = eventU64(bytes, placement.kind === "wallet" ? 56 : 48);
  const crashBps = bytes.readUInt32LE(placement.kind === "wallet" ? 64 : 56);
  return { index: matches[0], payout, crashBps };
}

/** V3 game actions are transaction-level only. A successful finalized
 * transaction proves every top-level instruction completed, so its signed
 * arguments remain a receipt even when RPC logs and inner traces are absent. */
function topLevelInstructions(tx: ParsedTransactionWithMeta) {
  return tx.transaction.message.instructions.map((instruction, index) => ({ instruction, index }));
}

export function signedMessageShape(tx: ParsedTransactionWithMeta): string {
  const message = tx.transaction.message;
  return JSON.stringify({
    signatures: tx.transaction.signatures,
    recentBlockhash: message.recentBlockhash,
    accountKeys: message.accountKeys.map((key) => ({
      address: key.pubkey.toBase58(), signer: key.signer, writable: key.writable,
    })),
    instructions: message.instructions.map((instruction) => ({
      program: instruction.programId.toBase58(),
      accounts: "accounts" in instruction ? instruction.accounts.map((key) => key.toBase58()) : null,
      data: "data" in instruction ? instruction.data : null,
    })),
  });
}

async function checkedAccountPair(reader: CampaignChainReader, auditReader: CampaignChainReader | null,
  address: PublicKey, program: PublicKey, minimumSlot: number, length: number,
  immutableSpans: ReadonlyArray<readonly [number, number]>): Promise<{
    primary: RpcResponseAndContext<AccountInfo<Buffer>>;
    audit: RpcResponseAndContext<AccountInfo<Buffer>> | null;
  } | null> {
  const [primary, audit] = await Promise.all([
    reader.getAccountInfoAndContext(address, "finalized"),
    auditReader?.getAccountInfoAndContext(address, "finalized") ?? Promise.resolve(null),
  ]);
  const valid = (response: RpcResponseAndContext<AccountInfo<Buffer> | null> | null):
    response is RpcResponseAndContext<AccountInfo<Buffer>> =>
    response !== null && Number.isSafeInteger(response.context.slot) &&
    response.context.slot >= minimumSlot && response.value !== null &&
    !response.value.executable && response.value.owner.equals(program) &&
    response.value.data.length === length;
  if (!valid(primary) || (auditReader && !valid(audit))) return null;
  if (audit && immutableSpans.some(([start, end]) => !Buffer.from(primary.value!.data)
    .subarray(start, end).equals(Buffer.from(audit.value!.data).subarray(start, end)))) return null;
  return { primary, audit: valid(audit) ? audit : null };
}

async function verifiedAccountPair(reader: CampaignChainReader, auditReader: CampaignChainReader | null,
  address: PublicKey, program: PublicKey, minimumSlot: number, length: number,
  immutableSpans: ReadonlyArray<readonly [number, number]>): Promise<AccountInfo<Buffer> | null> {
  return (await checkedAccountPair(reader, auditReader, address, program, minimumSlot,
    length, immutableSpans))?.primary.value ?? null;
}

async function placedBetsV3(tx: ParsedTransactionWithMeta, program: PublicKey,
  vaultAddress: string, reader: CampaignChainReader,
  auditReader: CampaignChainReader | null = null,
  requireRevealed = true): Promise<Placed[] | null> {
  const candidates: Placed[] = [];
  const rounds = new Map<string, bigint>();
  const owners = new Map<string, string>();
  for (const { index, instruction } of topLevelInstructions(tx)) {
    if (!instruction.programId.equals(program)) continue;
    const data = instructionData(instruction, program);
    if (!data) return null;
    const wallet = data.subarray(0, 8).equals(DISCS.get("place_bet")!);
    const play = data.subarray(0, 8).equals(DISCS.get("place_play_bet")!);
    if (!wallet && !play) continue;
    if (data.length !== (wallet ? 28 : 20) || !("accounts" in instruction) ||
        instruction.accounts.length !== (wallet ? 5 : 8) || keyAt(instruction, 0) !== vaultAddress ||
        keyAt(instruction, wallet ? 4 : 7) !== SystemProgram.programId.toBase58()) return null;
    const round = keyAt(instruction, 1);
    const bet = keyAt(instruction, wallet ? 2 : 4);
    if (!round || !bet) return null;
    let roundId = rounds.get(round);
    if (roundId === undefined) {
      const account = await verifiedAccountPair(reader, auditReader, new PublicKey(round), program,
        tx.slot, ROUND_ACCOUNT_BYTES, [[0, 164], [189, 191]]);
      if (!account) return null;
      try {
        const decoded = decodeRound(Buffer.from(account.data));
        const idBytes = Buffer.alloc(8);
        idBytes.writeBigUInt64LE(decoded.id);
        const [expected, bump] = PublicKey.findProgramAddressSync([Buffer.from("round"), idBytes], program);
        if (!expected.equals(new PublicKey(round)) || decoded.bump !== bump ||
            decoded.vault.toBase58() !== vaultAddress || (requireRevealed && decoded.state !== 1) ||
            BigInt(tx.slot) >= decoded.startSlot) return null;
        roundId = decoded.id;
        rounds.set(round, roundId);
      } catch { return null; }
    }
    const nonce = wallet ? data.readBigUInt64LE(8) : null;
    const stake = data.readBigUInt64LE(wallet ? 16 : 8);
    const maxCashoutBps = data.readUInt32LE(wallet ? 24 : 16);
    if (stake < V3_MIN_STAKE || stake > V3_MAX_STAKE ||
        maxCashoutBps < V3_MIN_CASHOUT_BPS || maxCashoutBps > V3_MAX_CASHOUT_BPS) return null;
    let owner = keyAt(instruction, 3);
    if (play) {
      const playAddress = keyAt(instruction, 2);
      if (!playAddress) return null;
      owner = owners.get(playAddress) ?? null;
      if (!owner) {
        const account = await verifiedAccountPair(reader, auditReader, new PublicKey(playAddress), program,
          tx.slot, 81, [[0, 40], [80, 81]]);
        if (!account ||
            !account.data.subarray(0, 8).equals(anchorDiscriminator("account:PlayAccount"))) return null;
        const ownerKey = new PublicKey(account.data.subarray(8, 40));
        const [expected, bump] = PublicKey.findProgramAddressSync(
          [Buffer.from("play"), ownerKey.toBuffer()], program);
        if (!expected.equals(new PublicKey(playAddress)) || account.data[80] !== bump) return null;
        owner = ownerKey.toBase58();
        owners.set(playAddress, owner);
      }
    }
    if (!owner) return null;
    const roundKey = new PublicKey(round);
    const ownerKey = new PublicKey(owner);
    const seeds = wallet
      ? [Buffer.from("bet"), roundKey.toBuffer(), ownerKey.toBuffer(), data.subarray(8, 16)]
      : [Buffer.from("play_bet"), roundKey.toBuffer(), ownerKey.toBuffer()];
    if (PublicKey.findProgramAddressSync(seeds, program)[0].toBase58() !== bet) return null;
    if (wallet) {
      if (!signedBy(tx, owner)) return null;
    } else {
      const [session] = PublicKey.findProgramAddressSync([Buffer.from("play_session"), ownerKey.toBuffer()], program);
      if (keyAt(instruction, 3) !== session.toBase58() ||
          !signedBy(tx, keyAt(instruction, 5)!) || !signedBy(tx, keyAt(instruction, 6)!)) return null;
    }
    candidates.push({ index, kind: wallet ? "wallet" : "play", round, bet, owner,
      roundId, nonce, stake, maxCashoutBps });
  }
  return new Set(candidates.map((candidate) => candidate.bet)).size === candidates.length ? candidates : null;
}

/** Index successful direct placements while their persistent Round may still
 * be open. A later settlement proof independently requires a revealed Round. */
export async function indexableV3Placements(tx: ParsedTransactionWithMeta, program: PublicKey,
  vaultAddress: string, reader: CampaignChainReader,
  auditReader: CampaignChainReader): Promise<Placed[] | null> {
  return placedBetsV3(tx, program, vaultAddress, reader, auditReader, false);
}

function settledBetV3(tx: ParsedTransactionWithMeta, program: PublicKey,
  vaultAddress: string, placement: Placed): Settled | null {
  const expected = DISCS.get(placement.kind === "wallet" ? "settle_bet" : "settle_play_bet")!;
  const [exitGuard] = PublicKey.findProgramAddressSync(
    [Buffer.from("exit_guard"), new PublicKey(vaultAddress).toBuffer()], program);
  const matches: Array<{ index: number; payout: bigint }> = [];
  for (const { index, instruction } of topLevelInstructions(tx)) {
    if (!instruction.programId.equals(program)) continue;
    const data = instructionData(instruction, program);
    if (!data) return null;
    if (!data.subarray(0, 8).equals(expected)) continue;
    if (data.length !== 16 || !("accounts" in instruction) || instruction.accounts.length !== 5) return null;
    if (keyAt(instruction, 0) !== vaultAddress || keyAt(instruction, 1) !== exitGuard.toBase58() ||
        keyAt(instruction, 2) !== placement.round ||
        keyAt(instruction, 3) !== placement.bet) continue;
    if (placement.kind === "wallet" && keyAt(instruction, 4) !== placement.owner) continue;
    if (placement.kind === "play") {
      const [play] = PublicKey.findProgramAddressSync(
        [Buffer.from("play"), new PublicKey(placement.owner).toBuffer()], program);
      if (keyAt(instruction, 4) !== play.toBase58()) continue;
    }
    const payout = data.readBigUInt64LE(8);
    if (payout > placement.stake * BigInt(placement.maxCashoutBps) / 10_000n) return null;
    matches.push({ index, payout });
  }
  return matches.length === 1 ? { ...matches[0], crashBps: null } : null;
}

export interface CampaignChainReader {
  getParsedTransaction(signature: string, options: {
    commitment: "finalized";
    maxSupportedTransactionVersion: 1;
  }): Promise<ParsedTransactionWithMeta | null>;
  getAccountInfoAndContext(address: PublicKey, commitment: "finalized"):
    Promise<RpcResponseAndContext<AccountInfo<Buffer> | null>>;
  getSlot?(commitment: "finalized"): Promise<number>;
  getFirstAvailableBlock?(): Promise<number>;
  getBlocks?(startSlot: number, endSlot: number, commitment: "finalized"): Promise<number[]>;
  getParsedBlock?(slot: number, config: {
    commitment: "finalized"; maxSupportedTransactionVersion: 1; transactionDetails: "full"; rewards: false;
  }): Promise<unknown>;
  getSignaturesForAddress?(address: PublicKey, options: { limit: number; before?: string }, commitment: "finalized"):
    Promise<Array<{ signature: string; slot: number; err: unknown | null }>>;
}

export interface DurableReferralPlacementLookup {
  ensureThrough(endSlot: number): Promise<boolean>;
  lookup(betAddress: string, settlementSlot: number): {
    signature: string; instructionIndex: number; slot: number;
  } | null;
}

interface ScannedBlock {
  blockhash: string;
  parentSlot: number;
  transactions: Array<{
    transaction: ParsedTransactionWithMeta["transaction"];
    meta: ParsedTransactionWithMeta["meta"];
  }>;
}

function scannedBlock(value: unknown): value is ScannedBlock {
  if (!value || typeof value !== "object") return false;
  const block = value as Partial<ScannedBlock>;
  return typeof block.blockhash === "string" && block.blockhash.length >= 32 &&
    Number.isSafeInteger(block.parentSlot) && block.parentSlot! >= 0 &&
    Array.isArray(block.transactions) && block.transactions.every((entry) =>
      entry && Array.isArray(entry.transaction?.signatures) &&
      Array.isArray(entry.transaction?.message?.instructions) && entry.meta !== undefined);
}

/**
 * Read-only finalized transaction adapter. Epoch completeness intentionally fails closed:
 * a durable archival indexer must reconcile all rounds, placements, settlements, and refunds.
 */
export class SolanaReferralCampaignVerifier implements CampaignProofVerifier {
  private readonly program: PublicKey;
  private readonly reader: CampaignChainReader;
  private readonly auditReader: CampaignChainReader | null;
  private readonly policy: CampaignPolicy;
  private readonly proofMode: "legacy-log" | "v3-direct";
  private readonly placementIndex: DurableReferralPlacementLookup | null;

  constructor(reader: CampaignChainReader, policy: CampaignPolicy, auditReader: CampaignChainReader | null = null,
    proofMode: "legacy-log" | "v3-direct" = "legacy-log",
    placementIndex: DurableReferralPlacementLookup | null = null) {
    this.reader = reader;
    this.auditReader = auditReader;
    this.policy = policy;
    this.program = new PublicKey(policy.playerProgramId);
    this.proofMode = proofMode;
    this.placementIndex = placementIndex;
    if (placementIndex && (proofMode !== "v3-direct" || !auditReader)) {
      throw new Error("durable placement index requires V3 direct proof and an independent audit reader");
    }
    if (!CAMPAIGN_ID.test(policy.id) || !["devnet", "localnet"].includes(policy.network)) {
      throw new Error("invalid referral campaign policy");
    }
  }

  private async transaction(signature: string): Promise<ParsedTransactionWithMeta | null> {
    const tx = await this.reader.getParsedTransaction(signature, {
      commitment: "finalized", maxSupportedTransactionVersion: 1,
    });
    return successfulFinalizedTransaction(tx, signature) ? tx : null;
  }

  async verifyReferralBinding(owner: string): Promise<VerifiedReferralBinding | null> {
    const ownerKey = canonicalAddress(owner);
    if (!ownerKey) return null;
    const [address, bump] = PublicKey.findProgramAddressSync(
      [Buffer.from("referral_binding"), new PublicKey(ownerKey).toBuffer()], this.program);
    const pair = await checkedAccountPair(this.reader, this.auditReader, address, this.program,
      0, 81, [[0, 81]]);
    const account = pair?.primary.value;
    if (!account ||
        !account.data.subarray(0, 8).equals(anchorDiscriminator("account:ReferralBinding")) ||
        !account.data.subarray(8, 40).equals(new PublicKey(ownerKey).toBuffer()) || account.data[80] !== bump) {
      return null;
    }
    const boundSlot = account.data.readBigUInt64LE(72);
    if (boundSlot > BigInt(pair.primary.context.slot) ||
        (pair.audit && boundSlot > BigInt(pair.audit.context.slot))) return null;
    const referrer = new PublicKey(account.data.subarray(40, 72)).toBase58();
    if (referrer === ownerKey) return null;
    return { network: this.policy.network, programId: this.program.toBase58(), owner: ownerKey,
      referrer, boundSlot };
  }

  async verifyCampaignEscrow(): Promise<VerifiedCampaignEscrow | null> {
    if (!this.reader.getSlot || (this.auditReader && !this.auditReader.getSlot)) return null;
    const idHash = campaignIdHash(this.policy.id);
    const [address, bump] = PublicKey.findProgramAddressSync(
      [Buffer.from("referral_escrow"), idHash], this.program);
    if (address.toBase58() !== this.policy.promotionTreasuryAddress) return null;
    const [escrowPair, vaultPair, head, auditHead] = await Promise.all([
      checkedAccountPair(this.reader, this.auditReader, address, this.program,
        0, 266, [[0, 266]]),
      checkedAccountPair(this.reader, this.auditReader,
        new PublicKey(this.policy.houseVaultAddress), this.program,
        0, 198, [[0, 104], [192, 194], [197, 198]]),
      this.reader.getSlot("finalized"),
      this.auditReader?.getSlot?.("finalized") ?? Promise.resolve(null),
    ]);
    const account = escrowPair?.primary.value;
    const vaultAccount = vaultPair?.primary.value;
    const fresh = (slot: number, observed: number) => Number.isSafeInteger(slot) &&
      Number.isSafeInteger(observed) && slot >= observed &&
      slot - observed <= MAX_ESCROW_CONTEXT_LAG_SLOTS;
    if (!escrowPair || !vaultPair || !account || !vaultAccount ||
        !fresh(head, escrowPair.primary.context.slot) ||
        !fresh(head, vaultPair.primary.context.slot) ||
        (this.auditReader && (auditHead === null || !escrowPair.audit || !vaultPair.audit ||
          !fresh(auditHead, escrowPair.audit.context.slot) ||
          !fresh(auditHead, vaultPair.audit.context.slot))) ||
        !account.data.subarray(0, 8).equals(anchorDiscriminator("account:ReferralEscrow"))) return null;
    const vault = decodeVault(Buffer.from(vaultAccount.data));
    if (!Number.isSafeInteger(vault.protocolFeeBps) || vault.protocolFeeBps < 0 ||
        vault.protocolFeeBps > 50) return null;
    let offset = 8;
    const pubkey = () => { const key = new PublicKey(account.data.subarray(offset, offset + 32)); offset += 32; return key; };
    const bytes32 = () => { const value = account.data.subarray(offset, offset + 32); offset += 32; return value; };
    const u64 = () => { const value = account.data.readBigUInt64LE(offset); offset += 8; return value; };
    const savedVault = pubkey();
    const admin = pubkey();
    const funder = pubkey();
    const savedIdHash = bytes32();
    const savedPolicyHash = bytes32();
    const starts = u64();
    const length = u64();
    const perOwner = u64();
    const minAward = u64();
    const maxEpoch = u64();
    const budget = u64();
    const nextEpochIndex = u64();
    const totalFunded = u64();
    const available = u64();
    const reserved = u64();
    const totalPaid = u64();
    const totalWithdrawn = u64();
    const active = account.data[offset++] === 1;
    const savedBump = account.data[offset];
    if (!savedVault.equals(new PublicKey(this.policy.houseVaultAddress)) ||
        !admin.equals(vault.admin) || !funder.equals(vault.feeRecipient) ||
        funder.toBase58() !== this.policy.promotionFunderAddress ||
        !savedIdHash.equals(idHash) || !savedPolicyHash.equals(campaignPolicyHash(this.policy)) ||
        starts !== this.policy.startsAtSlot || length !== this.policy.epochLengthSlots ||
        perOwner !== this.policy.perPlayerCapLamports || minAward !== this.policy.minAwardLamports ||
        maxEpoch !== this.policy.maxEpochAwardLamports || budget !== this.policy.budgetCapLamports ||
        savedBump !== bump || totalPaid + totalWithdrawn > totalFunded ||
        available + reserved !== totalFunded - totalPaid - totalWithdrawn ||
        BigInt(account.lamports) < available + reserved ||
        (escrowPair.audit && BigInt(escrowPair.audit.value.lamports) < available + reserved)) return null;
    return { network: this.policy.network, programId: this.program.toBase58(),
      address: address.toBase58(), campaignIdHash: idHash.toString("hex"),
      policyHash: campaignPolicyHash(this.policy).toString("hex"), active, nextEpochIndex,
      totalFundedLamports: totalFunded, availableLamports: available, reservedLamports: reserved,
      totalPaidLamports: totalPaid, totalWithdrawnLamports: totalWithdrawn,
      protocolFeeBps: vault.protocolFeeBps,
      observedSlot: BigInt(escrowPair.primary.context.slot) };
  }

  async verifyPublishedEpoch(epochIndex: bigint): Promise<VerifiedPublishedEpoch | null> {
    if (epochIndex < 0n || epochIndex > U64_MAX) return null;
    const epochBytes = Buffer.alloc(8);
    epochBytes.writeBigUInt64LE(epochIndex);
    const escrow = new PublicKey(this.policy.promotionTreasuryAddress);
    const [address, bump] = PublicKey.findProgramAddressSync([
      Buffer.from("referral_epoch"), escrow.toBuffer(), epochBytes,
    ], this.program);
    const pair = await checkedAccountPair(this.reader, this.auditReader, address, this.program,
      0, 105, [[0, 96], [104, 105]]);
    const account = pair?.primary.value;
    if (!account ||
        !account.data.subarray(0, 8).equals(anchorDiscriminator("account:ReferralEpoch")) ||
        !account.data.subarray(8, 40).equals(escrow.toBuffer()) ||
        account.data.readBigUInt64LE(40) !== epochIndex || account.data[104] !== bump) return null;
    const endSlot = account.data.readBigUInt64LE(48);
    const expectedEnd = this.policy.startsAtSlot + (epochIndex + 1n) * this.policy.epochLengthSlots - 1n;
    if (expectedEnd > U64_MAX || endSlot !== expectedEnd) return null;
    const poolLamports = account.data.readBigUInt64LE(88);
    const primaryApproved = account.data.readBigUInt64LE(96);
    const auditApproved = pair.audit?.value.data.readBigUInt64LE(96) ?? primaryApproved;
    if (primaryApproved > poolLamports || auditApproved > poolLamports) return null;
    const approvedLamports = primaryApproved < auditApproved ? primaryApproved : auditApproved;
    return { network: this.policy.network, programId: this.program.toBase58(),
      campaignId: this.policy.id, epochIndex, endSlot,
      evidenceDigest: account.data.subarray(56, 88).toString("hex"),
      poolLamports, approvedLamports };
  }

  async verifyApprovedAward(epochIndex: bigint, owner: string): Promise<VerifiedApprovedAward | null> {
    const ownerAddress = canonicalAddress(owner);
    if (!ownerAddress || epochIndex < 0n || epochIndex > U64_MAX) return null;
    const escrow = new PublicKey(this.policy.promotionTreasuryAddress);
    const epochBytes = Buffer.alloc(8);
    epochBytes.writeBigUInt64LE(epochIndex);
    const [address, bump] = PublicKey.findProgramAddressSync([
      Buffer.from("referral_award"), escrow.toBuffer(), epochBytes,
      new PublicKey(ownerAddress).toBuffer(),
    ], this.program);
    const pair = await checkedAccountPair(this.reader, this.auditReader, address, this.program,
      0, 170, [[0, 170]]);
    const account = pair?.primary.value;
    if (!account ||
        !account.data.subarray(0, 8).equals(anchorDiscriminator("account:ReferralAward")) ||
        !account.data.subarray(8, 40).equals(escrow.toBuffer()) ||
        account.data.readBigUInt64LE(40) !== epochIndex ||
        !account.data.subarray(48, 80).equals(new PublicKey(ownerAddress).toBuffer()) ||
        account.data[169] !== bump) return null;
    const referrer = new PublicKey(account.data.subarray(80, 112)).toBase58();
    const settledVolume = account.data.readBigUInt64LE(112);
    const amount = account.data.readBigUInt64LE(120);
    const claimed = account.data[160] === 1;
    const claimedSlot = account.data.readBigUInt64LE(161);
    if (referrer === ownerAddress || settledVolume === 0n ||
        amount < this.policy.minAwardLamports || amount > this.policy.perPlayerCapLamports ||
        amount > this.policy.maxEpochAwardLamports ||
        (claimed ? claimedSlot > BigInt(pair.primary.context.slot) ||
          (pair.audit && claimedSlot > BigInt(pair.audit.context.slot)) : claimedSlot !== 0n)) return null;
    const epoch = await this.verifyPublishedEpoch(epochIndex);
    if (!epoch || amount > epoch.poolLamports || amount > epoch.approvedLamports) return null;
    const expectedHash = createHash("sha256").update("PARABOLA_REFERRAL_AWARD_V1", "ascii")
      .update(campaignIdHash(this.policy.id)).update(campaignPolicyHash(this.policy))
      .update(epochBytes).update(new PublicKey(ownerAddress).toBuffer())
      .update(new PublicKey(referrer).toBuffer())
      .update(account.data.subarray(112, 128))
      .update(Buffer.from(epoch.evidenceDigest, "hex")).digest();
    if (!account.data.subarray(128, 160).equals(expectedHash)) return null;
    const binding = await this.verifyReferralBinding(ownerAddress);
    if (!binding || binding.referrer !== referrer || binding.boundSlot >= epoch.endSlot) return null;
    return { network: this.policy.network, programId: this.program.toBase58(),
      campaignId: this.policy.id, epochIndex, owner: ownerAddress, referrer,
      settledVolumeLamports: settledVolume, amountLamports: amount, claimed };
  }

  async verifySettledWager(placementSignature: string, settlementSignature: string,
    betAddress?: string): Promise<VerifiedSettledWager | null> {
    const [placedTx, settledTx] = await Promise.all([
      this.transaction(placementSignature), this.transaction(settlementSignature),
    ]);
    if (!placedTx || !settledTx || placedTx.slot >= settledTx.slot) return null;
    if (this.proofMode === "v3-direct" && this.auditReader) {
      const [auditPlaced, auditSettled] = await Promise.all([
        this.auditReader.getParsedTransaction(placementSignature, {
          commitment: "finalized", maxSupportedTransactionVersion: 1,
        }),
        this.auditReader.getParsedTransaction(settlementSignature, {
          commitment: "finalized", maxSupportedTransactionVersion: 1,
        }),
      ]);
      if (!successfulFinalizedTransaction(auditPlaced, placementSignature) ||
          !successfulFinalizedTransaction(auditSettled, settlementSignature) ||
          auditPlaced.slot !== placedTx.slot || auditSettled.slot !== settledTx.slot ||
          signedMessageShape(auditPlaced) !== signedMessageShape(placedTx) ||
          signedMessageShape(auditSettled) !== signedMessageShape(settledTx)) return null;
    }
    const placements = this.proofMode === "v3-direct"
      ? await placedBetsV3(placedTx, this.program, this.policy.houseVaultAddress,
        this.reader, this.auditReader)
      : placedBets(placedTx, this.program, this.policy.houseVaultAddress);
    if (!placements) return null;
    const candidates = placements.filter((placement) => !betAddress || placement.bet === betAddress)
      .map((placement) => ({ placement,
        settlement: this.proofMode === "v3-direct"
          ? settledBetV3(settledTx, this.program, this.policy.houseVaultAddress, placement)
          : settledBet(settledTx, this.program, this.policy.houseVaultAddress, placement) }))
      .filter((item): item is { placement: Placed; settlement: Settled } => item.settlement !== null);
    if (candidates.length !== 1) return null;
    const { placement, settlement } = candidates[0];
    const account = this.proofMode === "v3-direct"
      ? await verifiedAccountPair(this.reader, this.auditReader, new PublicKey(placement.round),
        this.program, settledTx.slot, ROUND_ACCOUNT_BYTES, [[0, 164], [189, 191]])
      : await this.reader.getAccountInfoAndContext(new PublicKey(placement.round), "finalized")
        .then((response) => response.context.slot >= settledTx.slot && response.value &&
          response.value.owner.equals(this.program) && response.value.data.length === ROUND_ACCOUNT_BYTES
          ? response.value : null);
    if (!account) return null;
    const round = decodeRound(Buffer.from(account.data));
    if (round.state !== 1 || round.id !== placement.roundId ||
        round.vault.toBase58() !== this.policy.houseVaultAddress ||
        (this.proofMode === "v3-direct" && BigInt(settledTx.slot) <= round.endSlot) ||
        (this.proofMode === "legacy-log" && round.crashBps !== settlement.crashBps)) return null;
    return {
      network: this.policy.network, programId: this.program.toBase58(),
      betKind: placement.kind, betAddress: placement.bet, roundAddress: placement.round,
      roundId: placement.roundId, owner: placement.owner, stakeLamports: placement.stake,
      payoutLamports: settlement.payout, placementSignature,
      placementInstructionIndex: placement.index, placementSlot: BigInt(placedTx.slot),
      settlementSignature, settlementInstructionIndex: settlement.index,
      settlementSlot: BigInt(settledTx.slot),
    };
  }

  async verifyFeeCollection(signature: string): Promise<VerifiedFeeCollection | null> {
    const proofs = await this.verifyFeeCollections(signature);
    return proofs.length === 1 ? proofs[0] : null;
  }

  async verifyFeeCollections(signature: string): Promise<VerifiedFeeCollection[]> {
    const tx = await this.transaction(signature);
    if (tx && this.proofMode === "v3-direct" && this.auditReader) {
      const audit = await this.auditReader.getParsedTransaction(signature, {
        commitment: "finalized", maxSupportedTransactionVersion: 1,
      });
      if (!successfulFinalizedTransaction(audit, signature) || audit.slot !== tx.slot ||
          signedMessageShape(audit) !== signedMessageShape(tx)) return [];
    }
    const instructions = tx && (this.proofMode === "v3-direct" ? topLevelInstructions(tx) : transactionInstructions(tx));
    const successful = tx && (this.proofMode === "v3-direct"
      ? new Set(instructions?.map(({ index }) => index)) : successfulProgramInstructions(tx, this.program));
    if (!tx || !instructions || !successful) return [];
    const proofs: VerifiedFeeCollection[] = [];
    for (const { instruction, index } of instructions) {
      if (!successful.has(index)) continue;
      const data = instructionData(instruction, this.program);
      if (!data?.subarray(0, 8).equals(DISCS.get("collect_fees")!)) continue;
      if (data.length !== 16 || !("accounts" in instruction) || instruction.accounts.length !== 2 ||
          keyAt(instruction, 0) !== this.policy.houseVaultAddress ||
          keyAt(instruction, 1) !== this.policy.promotionFunderAddress ||
          data.readBigUInt64LE(8) === 0n) return [];
      // A successful finalized invocation of the pinned program proves this
      // transfer. Transaction balance deltas are not per-instruction evidence:
      // unrelated transfers and a second collection can share the signature.
      proofs.push({
        signature, instructionIndex: index, network: this.policy.network,
        programId: this.program.toBase58(), vaultAddress: this.policy.houseVaultAddress,
        feeRecipientAddress: this.policy.promotionFunderAddress,
        amountLamports: data.readBigUInt64LE(8), slot: BigInt(tx.slot),
      });
    }
    return proofs;
  }

  private async placementForBet(betAddress: string, settlementSlot: number): Promise<{
    signature: string; instructionIndex: number | null; slot: number | null;
  } | null> {
    if (this.placementIndex) {
      const receipt = this.placementIndex.lookup(betAddress, settlementSlot);
      return receipt ? { signature: receipt.signature, instructionIndex: receipt.instructionIndex,
        slot: receipt.slot } : null;
    }
    if (!this.reader.getSignaturesForAddress) return null;
    const address = new PublicKey(betAddress);
    const seen = new Set<string>();
    let before: string | undefined;
    let previousSlot = Number.MAX_SAFE_INTEGER;
    let candidate: string | null = null;
    for (let page = 0; page < MAX_PLACEMENT_HISTORY_PAGES; page++) {
      const signatures = await this.reader.getSignaturesForAddress(address,
        before ? { limit: PLACEMENT_HISTORY_PAGE_SIZE, before }
          : { limit: PLACEMENT_HISTORY_PAGE_SIZE }, "finalized");
      if (!Array.isArray(signatures) || signatures.length > PLACEMENT_HISTORY_PAGE_SIZE) return null;
      // Validate the whole page before accepting a V3 placement found early in
      // it. An inclusive/repeated cursor or an out-of-order RPC page is not a
      // trustworthy address history.
      for (const item of signatures) {
        if (!item || !SIGNATURE.test(item.signature) || !Number.isSafeInteger(item.slot) ||
            item.slot < 0 || item.slot > previousSlot || !("err" in item) || item.err === undefined ||
            seen.has(item.signature)) return null;
        previousSlot = item.slot;
        seen.add(item.signature);
      }
      for (const item of signatures) {
        if (item.err !== null || item.slot >= settlementSlot) continue;
        const tx = await this.transaction(item.signature);
        if (!tx || tx.slot !== item.slot) return null;
        const placements = this.proofMode === "v3-direct"
          ? await placedBetsV3(tx, this.program, this.policy.houseVaultAddress, this.reader)
          : placedBets(tx, this.program, this.policy.houseVaultAddress);
        if (!placements) return null;
        if (!placements.some((placement) => placement.bet === betAddress)) continue;
        if (candidate) return null;
        candidate = item.signature;
        // The pinned V3 program can initialize this round/player Bet PDA only
        // once: placement closes before flight, settlement happens afterward,
        // and a closed Bet cannot be placed again in that round. The canonical
        // placement is therefore proven without exhausting unrelated history.
        if (this.proofMode === "v3-direct") {
          return { signature: candidate, instructionIndex: null, slot: null };
        }
      }
      if (signatures.length < PLACEMENT_HISTORY_PAGE_SIZE) {
        return candidate ? { signature: candidate, instructionIndex: null, slot: null } : null;
      }
      before = signatures.at(-1)!.signature;
    }
    // A bounded archival scan cannot claim historical completeness.
    return null;
  }

  async verifyEpochComplete(startSlot: bigint, endSlot: bigint): Promise<VerifiedEpochCompleteness | null> {
    if (!this.auditReader || this.auditReader === this.reader ||
        !this.auditReader.getSlot || !this.auditReader.getFirstAvailableBlock ||
        !this.auditReader.getBlocks || !this.auditReader.getParsedBlock ||
        !this.reader.getSlot || !this.reader.getFirstAvailableBlock || !this.reader.getBlocks ||
        !this.reader.getParsedBlock || (!this.placementIndex && !this.reader.getSignaturesForAddress) ||
        startSlot < 0n || endSlot < startSlot || endSlot > BigInt(Number.MAX_SAFE_INTEGER) ||
        endSlot - startSlot >= 2000n) return null;
    if (this.proofMode === "v3-direct" && this.placementIndex) {
      try { if (!await this.placementIndex.ensureThrough(Number(endSlot))) return null; }
      catch { return null; }
    }
    const start = Number(startSlot);
    const end = Number(endSlot);
    // Full finalized block replay avoids relying on still-open Bet accounts or
    // user-submitted signatures. A non-archival provider fails closed.
    const [head, first, slots, auditHead, auditFirst, auditSlots] = await Promise.all([
      this.reader.getSlot("finalized"), this.reader.getFirstAvailableBlock(),
      this.reader.getBlocks(start, end, "finalized"),
      this.auditReader.getSlot("finalized"), this.auditReader.getFirstAvailableBlock(),
      this.auditReader.getBlocks(start, end, "finalized"),
    ]);
    if (!Number.isSafeInteger(head) || head <= end || !Number.isSafeInteger(first) || first > start ||
        !Number.isSafeInteger(auditHead) || auditHead <= end ||
        !Number.isSafeInteger(auditFirst) || auditFirst > start ||
        !Array.isArray(slots) || slots.some((slot, index) =>
          !Number.isSafeInteger(slot) || slot < start || slot > end ||
          (index > 0 && slot <= slots[index - 1])) ||
        !Array.isArray(auditSlots) || auditSlots.length !== slots.length ||
        auditSlots.some((slot, index) => slot !== slots[index])) return null;
    const digest = createHash("sha256").update(this.placementIndex
      ? "PARABOLA_REFERRAL_EPOCH_INDEX_V3_ARCHIVAL_V1\n"
      : this.proofMode === "v3-direct"
        ? "PARABOLA_REFERRAL_EPOCH_INDEX_V3_DIRECT_V1\n" : "PARABOLA_REFERRAL_EPOCH_INDEX_V1\n")
      .update(this.program.toBase58() + ":" + start + ":" + end + "\n");
    const bets: string[] = [];
    const settlementProofs: Array<{ placementSignature: string; settlementSignature: string; betAddress: string }> = [];
    const feeKeys: string[] = [];
    const feeSignatures: string[] = [];
    let previousProducedSlot: number | null = null;
    for (const slot of slots) {
      const config = {
        commitment: "finalized", maxSupportedTransactionVersion: 1,
        transactionDetails: "full", rewards: false,
      } as const;
      const [value, auditValue] = await Promise.all([
        this.reader.getParsedBlock(slot, config), this.auditReader.getParsedBlock(slot, config),
      ]);
      if (!scannedBlock(value) || !scannedBlock(auditValue) ||
          value.blockhash !== auditValue.blockhash || value.parentSlot !== auditValue.parentSlot ||
          value.transactions.length !== auditValue.transactions.length ||
          value.transactions.some((tx, index) =>
            tx.transaction.signatures[0] !== auditValue.transactions[index].transaction.signatures[0])) return null;
      if (previousProducedSlot === null ? value.parentSlot >= start : value.parentSlot !== previousProducedSlot) {
        return null;
      }
      previousProducedSlot = slot;
      digest.update(slot + ":" + value.blockhash + "\n");
      for (const [transactionIndex, item] of value.transactions.entries()) {
        const auditItem = auditValue.transactions[transactionIndex];
        const signature = item.transaction.signatures[0];
        if (!signature || !SIGNATURE.test(signature) || !item.meta || !auditItem.meta ||
            (item.meta.err === null) !== (auditItem.meta.err === null)) return null;
        digest.update(signature + "\n");
        if (item.meta.err !== null) continue;
        const replayTx = { slot, transaction: item.transaction, meta: item.meta } as ParsedTransactionWithMeta;
        const auditReplayTx = { slot, transaction: auditItem.transaction, meta: auditItem.meta } as ParsedTransactionWithMeta;
        if (this.proofMode === "v3-direct") {
          // The pinned V3 program rejects CPI game actions and fee collection.
          // A successful transaction proves its top-level instructions; RPC
          // logs/inner traces are neither needed nor complete evidence here.
          const primary = topLevelInstructions(replayTx)
            .filter(({ instruction }) => instruction.programId.equals(this.program));
          const audit = topLevelInstructions(auditReplayTx)
            .filter(({ instruction }) => instruction.programId.equals(this.program));
          const shape = (entries: typeof primary) => entries.map(({ instruction, index }) => ({
            index, data: instructionData(instruction, this.program)?.toString("hex") ?? null,
            accounts: "accounts" in instruction ? instruction.accounts.map((key) => key.toBase58()) : null,
          }));
          if (JSON.stringify(shape(primary)) !== JSON.stringify(shape(audit)) ||
              primary.some(({ instruction }) => !instructionData(instruction, this.program))) return null;
          let feeProofs: VerifiedFeeCollection[] | null = null;
          for (const { index, instruction } of primary) {
            const data = instructionData(instruction, this.program)!;
            const settlement = data.subarray(0, 8).equals(DISCS.get("settle_bet")!) ||
              data.subarray(0, 8).equals(DISCS.get("settle_play_bet")!);
            const fee = data.subarray(0, 8).equals(DISCS.get("collect_fees")!);
            if (!settlement && !fee) continue;
            if (fee) {
              if (data.length !== 16) return null;
              feeProofs ??= await this.verifyFeeCollections(signature);
              const proof = feeProofs.find((item) => item.instructionIndex === index);
              if (!proof || proof.slot !== BigInt(slot) || proof.amountLamports !== data.readBigUInt64LE(8)) return null;
              feeKeys.push(signature + ":" + index);
              feeSignatures.push(signature);
            } else {
              if (data.length !== 16 || !("accounts" in instruction) || instruction.accounts.length !== 5 ||
                  keyAt(instruction, 0) !== this.policy.houseVaultAddress) return null;
              const bet = keyAt(instruction, 3);
              if (!bet) return null;
              const placement = await this.placementForBet(bet, slot);
              if (!placement) return null;
              const proof = await this.verifySettledWager(placement.signature, signature, bet);
              if (!proof || proof.betAddress !== bet || proof.settlementSlot !== BigInt(slot) ||
                  proof.settlementInstructionIndex !== index ||
                  (placement.instructionIndex !== null &&
                    proof.placementInstructionIndex !== placement.instructionIndex) ||
                  (placement.slot !== null && proof.placementSlot !== BigInt(placement.slot)) ||
                  proof.payoutLamports !== data.readBigUInt64LE(8)) return null;
              bets.push(bet);
              settlementProofs.push({ placementSignature: placement.signature,
                settlementSignature: signature, betAddress: bet });
            }
          }
          continue;
        }
        const interest = epochReplayInterest(replayTx, this.program);
        const auditInterest = epochReplayInterest(auditReplayTx, this.program);
        if (interest === null || interest !== auditInterest) return null;
        if (!interest) continue;
        const instructions = transactionInstructions(replayTx);
        const auditInstructions = transactionInstructions(auditReplayTx);
        const successful = successfulProgramInstructions(replayTx, this.program);
        const auditSuccessful = successfulProgramInstructions(auditReplayTx, this.program);
        if (!instructions || !auditInstructions || !successful || !auditSuccessful) return null;
        const crashShape = (entries: typeof instructions, outcomes: Set<number>) => entries!
          .filter(({ instruction }) => instruction.programId.equals(this.program))
          .map(({ instruction, index }) => ({ index,
            data: instructionData(instruction, this.program)?.toString("hex") ?? null,
            accounts: "accounts" in instruction ? instruction.accounts.map((key) => key.toBase58()) : null,
            success: outcomes.has(index),
          }));
        if (JSON.stringify(crashShape(instructions, successful)) !==
            JSON.stringify(crashShape(auditInstructions, auditSuccessful))) return null;
        let feeProofs: VerifiedFeeCollection[] | null = null;
        for (const { index, instruction } of instructions) {
          if (!successful.has(index)) continue;
          if (!instruction.programId.equals(this.program)) continue;
          const data = instructionData(instruction, this.program);
          if (!data) return null;
          const settlement = data.subarray(0, 8).equals(DISCS.get("settle_bet")!) ||
            data.subarray(0, 8).equals(DISCS.get("settle_play_bet")!);
          const fee = data.subarray(0, 8).equals(DISCS.get("collect_fees")!);
          if (!settlement && !fee) continue;
          if (fee) {
            feeProofs ??= await this.verifyFeeCollections(signature);
            const proof = feeProofs.find((item) => item.instructionIndex === index);
            if (!proof || proof.slot !== BigInt(slot)) return null;
            feeKeys.push(signature + ":" + proof.instructionIndex);
            feeSignatures.push(signature);
          } else {
            if (data.length !== 8 || !("accounts" in instruction) || instruction.accounts.length !== 5 ||
                keyAt(instruction, 0) !== this.policy.houseVaultAddress) return null;
            const bet = keyAt(instruction, 3);
            if (!bet) return null;
            const placement = await this.placementForBet(bet, slot);
            if (!placement) return null;
            const proof = await this.verifySettledWager(placement.signature, signature, bet);
            if (!proof || proof.betAddress !== bet || proof.settlementSlot !== BigInt(slot) ||
                proof.settlementInstructionIndex !== index ||
                (placement.instructionIndex !== null &&
                  proof.placementInstructionIndex !== placement.instructionIndex) ||
                (placement.slot !== null && proof.placementSlot !== BigInt(placement.slot))) return null;
            bets.push(bet);
            settlementProofs.push({ placementSignature: placement.signature,
              settlementSignature: signature, betAddress: bet });
          }
        }
      }
    }
    const [nextSlots, auditNextSlots] = await Promise.all([
      this.reader.getBlocks(end + 1, Math.min(head, end + 2000), "finalized"),
      this.auditReader.getBlocks(end + 1, Math.min(auditHead, end + 2000), "finalized"),
    ]);
    if (!nextSlots.length || !auditNextSlots.length || nextSlots[0] !== auditNextSlots[0]) return null;
    const config = {
      commitment: "finalized", maxSupportedTransactionVersion: 1,
      transactionDetails: "full", rewards: false,
    } as const;
    const [nextBlock, auditNextBlock] = await Promise.all([
      this.reader.getParsedBlock(nextSlots[0], config),
      this.auditReader.getParsedBlock(nextSlots[0], config),
    ]);
    if (!scannedBlock(nextBlock) || !scannedBlock(auditNextBlock) ||
        nextBlock.blockhash !== auditNextBlock.blockhash ||
        nextBlock.parentSlot !== auditNextBlock.parentSlot ||
        nextBlock.parentSlot !== (previousProducedSlot ?? nextBlock.parentSlot) ||
        (previousProducedSlot === null && nextBlock.parentSlot >= start)) return null;
    if (new Set(bets).size !== bets.length || new Set(feeKeys).size !== feeKeys.length) return null;
    return { network: this.policy.network, programId: this.program.toBase58(),
      startSlot, endSlot, finalizedThroughSlot: BigInt(head), betAddresses: bets.sort(),
      feeCollectionKeys: feeKeys.sort(), settlementProofs, feeCollectionSignatures: feeSignatures,
      evidenceDigest: digest.digest("hex") };
  }

  async verifyCampaignFunding(signature: string): Promise<VerifiedCampaignFunding | null> {
    const tx = await this.transaction(signature);
    if (!tx) return null;
    const nonCompute = tx.transaction.message.instructions
      .map((instruction, index) => ({ instruction, index }))
      .filter(({ instruction }) => !instruction.programId.equals(ComputeBudgetProgram.programId));
    if (nonCompute.length !== 1) return null;
    const { instruction, index } = nonCompute[0];
    const data = instructionData(instruction, this.program);
    if (!data || data.length !== 16 || !data.subarray(0, 8).equals(DISCS.get("fund_referral_escrow")!) ||
        !("accounts" in instruction) || instruction.accounts.length !== 3 ||
        keyAt(instruction, 0) !== this.policy.promotionTreasuryAddress ||
        keyAt(instruction, 1) !== this.policy.promotionFunderAddress ||
        keyAt(instruction, 2) !== SystemProgram.programId.toBase58() ||
        !signedBy(tx, this.policy.promotionFunderAddress)) return null;
    const amount = data.readBigUInt64LE(8);
    const keys = tx.transaction.message.accountKeys;
    const escrowIndex = keys.findIndex((key) => key.pubkey.toBase58() === this.policy.promotionTreasuryAddress);
    const pre = tx.meta?.preBalances;
    const post = tx.meta?.postBalances;
    if (amount === 0n || !pre || !post || escrowIndex < 0 ||
        !Number.isSafeInteger(pre[escrowIndex]) || !Number.isSafeInteger(post[escrowIndex]) ||
        BigInt(post[escrowIndex] - pre[escrowIndex]) !== amount) return null;
    return { signature, instructionIndex: index, network: this.policy.network,
      source: this.policy.promotionFunderAddress, destination: this.policy.promotionTreasuryAddress,
      amountLamports: amount, slot: BigInt(tx.slot) };
  }

  async verifyCampaignPayout(signature: string): Promise<VerifiedCampaignPayout | null> {
    const proofs = await this.verifyCampaignPayouts(signature);
    return proofs.length === 1 ? proofs[0] : null;
  }

  async verifyCampaignPayouts(signature: string): Promise<VerifiedCampaignPayout[]> {
    const tx = await this.transaction(signature);
    const instructions = tx && transactionInstructions(tx);
    const successful = tx && successfulProgramInstructions(tx, this.program);
    if (!tx || !instructions || !successful) return [];
    const proofs: VerifiedCampaignPayout[] = [];
    for (const { instruction, index } of instructions) {
      if (!successful.has(index)) continue;
      const data = instructionData(instruction, this.program);
      if (!data?.subarray(0, 8).equals(DISCS.get("claim_referral_award")!)) continue;
      if (!data.equals(DISCS.get("claim_referral_award")!) ||
          !("accounts" in instruction) || instruction.accounts.length !== 3 ||
          keyAt(instruction, 0) !== this.policy.promotionTreasuryAddress) return [];
      const awardAddress = keyAt(instruction, 1);
      const referrer = keyAt(instruction, 2);
      if (!awardAddress || !referrer) return [];
      const response = await this.reader.getAccountInfoAndContext(new PublicKey(awardAddress), "finalized");
      const account = response.value;
      if (!account || !account.owner.equals(this.program) || account.data.length !== 170 ||
          !account.data.subarray(0, 8).equals(anchorDiscriminator("account:ReferralAward")) ||
          !account.data.subarray(8, 40).equals(new PublicKey(this.policy.promotionTreasuryAddress).toBuffer()) ||
          account.data[160] !== 1 || account.data.readBigUInt64LE(161) !== BigInt(tx.slot) ||
          response.context.slot < tx.slot) return [];
      const epoch = account.data.readBigUInt64LE(40);
      const owner = new PublicKey(account.data.subarray(48, 80));
      const savedReferrer = new PublicKey(account.data.subarray(80, 112));
      const amount = account.data.readBigUInt64LE(120);
      const [expected, bump] = PublicKey.findProgramAddressSync([
        Buffer.from("referral_award"), new PublicKey(this.policy.promotionTreasuryAddress).toBuffer(),
        account.data.subarray(40, 48), owner.toBuffer(),
      ], this.program);
      if (amount === 0n || !expected.equals(new PublicKey(awardAddress)) || account.data[169] !== bump ||
          savedReferrer.toBase58() !== referrer) return [];
      const approved = await this.verifyApprovedAward(epoch, owner.toBase58());
      if (!approved?.claimed || approved.referrer !== referrer || approved.amountLamports !== amount) return [];
      proofs.push({ signature, instructionIndex: index, network: this.policy.network,
        source: this.policy.promotionTreasuryAddress, destination: referrer,
        amountLamports: amount,
        awardReference: this.policy.id + ":" + epoch.toString() + ":" + owner.toBase58() });
    }
    return proofs;
  }
}
