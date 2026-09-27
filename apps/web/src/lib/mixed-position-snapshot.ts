import { PublicKey, type Connection } from "@solana/web3.js";
import { verifySettledPayout } from "./settlement-receipt.ts";

/** Source-only migration reader. Candidate nonces require a separate audited index. */
type SnapshotConnection = Pick<Connection, "getGenesisHash" | "getMultipleAccountsInfoAndContext">;
export type MixedPositionKind = "wallet-v2" | "play-v2" | "wallet-v4" | "play-v4";
export type MixedPositionStatus = "awaiting-flight-or-cashout" | "cashout-recorded" |
  "settlement-pending" | "refund-pending" | "settled-win" | "settled-loss" |
  "settled-refund" | "payout-mismatch";

export type MigrationRoundCandidates = Readonly<{
  roundId: string;
  /** Null means no trustworthy nonce index. An empty list is only a candidate list. */
  walletV2Nonces: readonly string[] | null;
  walletV4Nonces: readonly string[] | null;
}>;

export type MixedPosition = Readonly<{
  kind: MixedPositionKind;
  address: string;
  roundAddress: string;
  roundId: string;
  owner: string;
  nonce: string | null;
  referrer: string | null;
  stakeLamports: string;
  maxCashoutBps: number;
  requestedBps: number;
  payoutLamports: string;
  settled: boolean;
  roundState: "open" | "revealed" | "cancelled";
  status: MixedPositionStatus;
}>;

export type MixedPositionSnapshot = Readonly<{
  kind: "source-only-candidate-position-snapshot";
  contextSlot: number;
  genesisHash: string;
  programId: string;
  owner: string;
  positions: readonly MixedPosition[];
  missingCandidates: readonly Readonly<{ kind: MixedPositionKind; address: string; roundId: string }>[];
  unindexedWalletNamespaces: readonly Readonly<{ kind: "wallet-v2" | "wallet-v4"; roundId: string }>[];
  /** A bounded candidate read never proves that all historical positions were discovered. */
  completeness: "candidate-only-needs-audited-index";
  mayHaveUndiscoveredPositions: true;
}>;

const MAX_ACCOUNTS = 20; // The same-origin RPC proxy's getMultipleAccounts bound.
const U64_MAX = (1n << 64n) - 1n;
const MIN_STAKE = 10_000_000n;
const MAX_STAKE = 10_000_000_000n;
const MIN_CAP = 10_103;
const MAX_CAP = 1_000_000;
const encoder = new TextEncoder();
const utf8 = (value: string) => encoder.encode(value);

function fail(reason: string): never { throw new Error(`Mixed position snapshot: ${reason}`); }
function u64(value: string): bigint {
  if (!/^(0|[1-9][0-9]*)$/.test(value)) fail("round IDs and nonces must be canonical u64 strings");
  const parsed = BigInt(value);
  if (parsed > U64_MAX) fail("round ID or nonce exceeds u64");
  return parsed;
}
function u64Bytes(value: bigint): Uint8Array {
  const bytes = new Uint8Array(8);
  new DataView(bytes.buffer).setBigUint64(0, value, true);
  return bytes;
}
function pda(program: PublicKey, seed: string, ...parts: Uint8Array[]): [PublicKey, number] {
  return PublicKey.findProgramAddressSync([utf8(seed), ...parts], program);
}
function eq(left: Uint8Array, right: Uint8Array): boolean {
  return left.length === right.length && left.every((byte, index) => byte === right[index]);
}
function accountDiscriminator(name: string): Uint8Array {
  // SHA-256 account discriminators are fixed by Anchor's source ABI.
  const known: Record<string, number[]> = {
    Round: [87, 127, 165, 51, 73, 78, 116, 174],
    Bet: [147, 23, 35, 59, 15, 75, 155, 32],
    PlayBet: [175, 225, 175, 12, 43, 178, 166, 45],
    BetV4: [70, 16, 93, 94, 227, 60, 105, 165],
    PlayBetV4: [164, 137, 25, 59, 195, 49, 45, 190],
  };
  if (!known[name]) fail("unknown contract account kind");
  return Uint8Array.from(known[name]);
}
function at64(data: Uint8Array, at: number): bigint {
  return new DataView(data.buffer, data.byteOffset + at, 8).getBigUint64(0, true);
}
function at32(data: Uint8Array, at: number): number {
  return new DataView(data.buffer, data.byteOffset + at, 4).getUint32(0, true);
}
function key(data: Uint8Array, at: number): PublicKey { return new PublicKey(data.slice(at, at + 32)); }
function accountData(value: { owner: PublicKey; executable: boolean; data: Uint8Array } | null,
  program: PublicKey, name: string, bytes: number, bump: number): Uint8Array {
  if (!value || value.executable || !value.owner.equals(program) || value.data.length !== bytes ||
      !eq(value.data.slice(0, 8), accountDiscriminator(name)) || value.data[bytes - 1] !== bump) {
    fail(`${name} is missing or has a wrong owner, layout, discriminator, or PDA bump`);
  }
  return value.data;
}

type RoundTarget = { kind: "round"; address: PublicKey; bump: number; roundId: bigint };
type BetTarget = { kind: MixedPositionKind; address: PublicKey; bump: number;
  round: PublicKey; roundId: bigint; nonce: bigint | null };
type Target = RoundTarget | BetTarget;

function targets(program: PublicKey, owner: PublicKey, candidates: readonly MigrationRoundCandidates[]):
  { targets: Target[]; unindexed: MixedPositionSnapshot["unindexedWalletNamespaces"] } {
  if (candidates.length === 0 || candidates.length > 5) fail("provide one to five explicit rounds");
  const all: Target[] = [];
  const unindexed: Array<{ kind: "wallet-v2" | "wallet-v4"; roundId: string }> = [];
  const seenRound = new Set<string>();
  const seenAddress = new Set<string>();
  const add = (target: Target) => {
    const text = target.address.toBase58();
    if (seenAddress.has(text)) fail("duplicate or colliding candidate PDA");
    seenAddress.add(text); all.push(target);
    if (all.length > MAX_ACCOUNTS) fail("candidate snapshot exceeds the 20-account RPC bound");
  };
  for (const item of candidates) {
    const id = u64(item.roundId);
    if (seenRound.has(item.roundId)) fail("duplicate round candidate");
    seenRound.add(item.roundId);
    const [round, bump] = pda(program, "round", u64Bytes(id));
    add({ kind: "round", address: round, bump, roundId: id });
    for (const [kind, seed] of [["play-v2", "play_bet"], ["play-v4", "play_bet_v4"]] as const) {
      const [address, betBump] = pda(program, seed, round.toBytes(), owner.toBytes());
      add({ kind, address, bump: betBump, round, roundId: id, nonce: null });
    }
    for (const [kind, seed, nonces] of [
      ["wallet-v2", "bet", item.walletV2Nonces],
      ["wallet-v4", "bet_v4", item.walletV4Nonces],
    ] as const) {
      if (nonces === null) { unindexed.push({ kind, roundId: item.roundId }); continue; }
      if (!Array.isArray(nonces) || nonces.length > MAX_ACCOUNTS) fail("wallet nonce candidates are invalid");
      const seenNonce = new Set<string>();
      for (const text of nonces) {
        const nonce = u64(text);
        if (seenNonce.has(text)) fail("duplicate wallet nonce candidate");
        seenNonce.add(text);
        const [address, betBump] = pda(program, seed, round.toBytes(), owner.toBytes(), u64Bytes(nonce));
        add({ kind, address, bump: betBump, round, roundId: id, nonce });
      }
    }
  }
  return { targets: all, unindexed };
}

function validatedRound(raw: Uint8Array, target: RoundTarget, program: PublicKey) {
  const data = accountData({ owner: program, executable: false, data: raw }, program,
    "Round", 191, target.bump);
  const state = data[189];
  const crashBps = at32(data, 160);
  if (!key(data, 8).equals(pda(program, "vault")[0]) || at64(data, 40) !== target.roundId ||
      at64(data, 48) === 0n || at64(data, 56) <= at64(data, 48) ||
      state > 2 || (state === 1 && (crashBps < 10_000 || crashBps > MAX_CAP))) {
    fail("Round identity, schedule, or state differs");
  }
  return { start: at64(data, 48), end: at64(data, 56), state, crashBps };
}

function decodeBet(data: Uint8Array, kind: MixedPositionKind) {
  const v4 = kind === "wallet-v4" || kind === "play-v4";
  const play = kind === "play-v2" || kind === "play-v4";
  const round = key(data, 8);
  const owner = key(data, 40);
  const nonce = play ? null : at64(data, v4 ? 168 : 72);
  const stake = at64(data, v4 ? play ? 232 : 176 : play ? 136 : 80);
  const cap = at32(data, v4 ? play ? 240 : 184 : play ? 144 : 88);
  const maxPayout = at64(data, v4 ? play ? 244 : 188 : play ? 148 : 92);
  const requested = at32(data, v4 ? play ? 252 : 196 : play ? 156 : 100);
  const cashoutSlot = at64(data, v4 ? play ? 256 : 200 : play ? 160 : 104);
  const payout = at64(data, v4 ? play ? 272 : 216 : play ? 168 : 112);
  const settledSlot = play ? at64(data, v4 ? 288 : 176) : null;
  const settled = data[v4 ? play ? 296 : 232 : play ? 184 : 120];
  const placedSlot = v4 ? at64(data, play ? 264 : 208) : null;
  const referrer = v4 ? key(data, play ? 136 : 72) : null;
  const escrow = v4 ? key(data, play ? 168 : 104) : null;
  const epoch = v4 ? key(data, play ? 200 : 136) : null;
  const delegate = play ? key(data, 72) : null;
  const rentPayer = play ? key(data, 104) : null;
  const referralReserve = v4 ? at64(data, play ? 280 : 224) : null;
  if (stake < MIN_STAKE || stake > MAX_STAKE || cap < MIN_CAP || cap > MAX_CAP ||
      maxPayout !== stake * BigInt(cap) / 10_000n ||
      (requested !== 0 && (requested < MIN_CAP || requested > cap)) ||
      (requested === 0 ? cashoutSlot !== 0n : cashoutSlot === 0n) ||
      settled > 1 || (settled === 0 && payout !== 0n) ||
      (play && (delegate?.equals(PublicKey.default) || rentPayer?.equals(PublicKey.default) ||
        (settled === 0 ? settledSlot !== 0n : settledSlot === 0n))) ||
      (v4 && (placedSlot === 0n || !referrer || referrer.equals(owner) ||
        referrer.equals(PublicKey.default) || !escrow || escrow.equals(PublicKey.default) ||
        !epoch || epoch.equals(PublicKey.default) || referralReserve === 0n))) {
    fail(`${kind} wager fields are inconsistent`);
  }
  return { round, owner, nonce, stake, cap, requested, cashoutSlot, payout,
    settled: settled === 1, referrer, placedSlot };
}

/** One finalized getMultipleAccounts snapshot for all supplied round/nonce PDAs.
 * Missing candidates and absent index coverage are explicit, never "no bets". */
export async function readMixedPositionSnapshot(
  connection: SnapshotConnection, program: PublicKey, owner: PublicKey,
  expectedGenesisHash: string, candidates: readonly MigrationRoundCandidates[],
  minContextSlot?: number,
): Promise<MixedPositionSnapshot> {
  if (!expectedGenesisHash || program.equals(PublicKey.default) || owner.equals(PublicKey.default) ||
      (minContextSlot !== undefined && (!Number.isSafeInteger(minContextSlot) || minContextSlot < 0))) {
    fail("program, owner, genesis, or minimum context is invalid");
  }
  const planned = targets(program, owner, candidates);
  if (await connection.getGenesisHash() !== expectedGenesisHash) fail("RPC genesis differs");
  const response = await connection.getMultipleAccountsInfoAndContext(planned.targets.map((item) => item.address),
    { commitment: "finalized", ...(minContextSlot === undefined ? {} : { minContextSlot }) });
  if (!Number.isSafeInteger(response.context.slot) || response.context.slot < 0 ||
      (minContextSlot !== undefined && response.context.slot < minContextSlot) ||
      response.value.length !== planned.targets.length) fail("finalized account snapshot is stale or incomplete");
  const rounds = new Map<string, ReturnType<typeof validatedRound>>();
  for (let index = 0; index < planned.targets.length; index += 1) {
    const target = planned.targets[index];
    if (target.kind !== "round") continue;
    const info = response.value[index];
    const data = accountData(info, program, "Round", 191, target.bump);
    rounds.set(target.address.toBase58(), validatedRound(data, target, program));
  }
  const positions: MixedPosition[] = [];
  const missingCandidates: Array<{ kind: MixedPositionKind; address: string; roundId: string }> = [];
  for (let index = 0; index < planned.targets.length; index += 1) {
    const target = planned.targets[index];
    if (target.kind === "round") continue;
    const info = response.value[index];
    if (!info) {
      missingCandidates.push({ kind: target.kind, address: target.address.toBase58(),
        roundId: target.roundId.toString() });
      continue;
    }
    const accountName = target.kind === "wallet-v2" ? "Bet" : target.kind === "play-v2" ? "PlayBet" :
      target.kind === "wallet-v4" ? "BetV4" : "PlayBetV4";
    const size = target.kind === "wallet-v2" ? 122 : target.kind === "play-v2" ? 186 :
      target.kind === "wallet-v4" ? 234 : 298;
    const data = accountData(info, program, accountName, size, target.bump);
    const bet = decodeBet(data, target.kind);
    const round = rounds.get(target.round.toBase58());
    if (!round || !bet.round.equals(target.round) || !bet.owner.equals(owner) ||
        bet.nonce !== target.nonce ||
        (bet.requested > 0 && (bet.cashoutSlot <= round.start || bet.cashoutSlot > round.end)) ||
        (bet.placedSlot !== null && (bet.placedSlot >= round.start || bet.placedSlot > BigInt(response.context.slot))) ||
        (bet.settled && (target.kind === "play-v2" || target.kind === "play-v4") &&
          at64(data, target.kind === "play-v4" ? 288 : 176) > BigInt(response.context.slot)) ||
        (bet.settled && round.state === 0)) fail(`${target.kind} owner, round, nonce, or slot differs`);
    const roundState = round.state === 0 ? "open" : round.state === 1 ? "revealed" : "cancelled";
    let status: MixedPositionStatus;
    if (bet.settled) {
      const verified = verifySettledPayout({ settled: true, roundState: round.state,
        crashBps: round.state === 1 ? round.crashBps : null,
        stakeLamports: bet.stake.toString(), requestedBps: bet.requested,
        payoutLamports: bet.payout.toString() });
      status = verified?.result === "win" ? "settled-win" : verified?.result === "loss" ? "settled-loss" :
        verified?.result === "refund" ? "settled-refund" : "payout-mismatch";
    } else if (round.state === 2) status = "refund-pending";
    else if (round.state === 1) status = "settlement-pending";
    else status = bet.requested > 0 ? "cashout-recorded" : "awaiting-flight-or-cashout";
    positions.push({ kind: target.kind, address: target.address.toBase58(),
      roundAddress: target.round.toBase58(), roundId: target.roundId.toString(),
      owner: owner.toBase58(), nonce: bet.nonce?.toString() ?? null,
      referrer: bet.referrer?.toBase58() ?? null, stakeLamports: bet.stake.toString(),
      maxCashoutBps: bet.cap, requestedBps: bet.requested,
      payoutLamports: bet.payout.toString(), settled: bet.settled,
      roundState, status });
  }
  if (await connection.getGenesisHash() !== expectedGenesisHash) fail("RPC genesis changed during snapshot");
  return { kind: "source-only-candidate-position-snapshot", contextSlot: response.context.slot,
    genesisHash: expectedGenesisHash, programId: program.toBase58(), owner: owner.toBase58(),
    positions, missingCandidates, unindexedWalletNamespaces: planned.unindexed,
    completeness: "candidate-only-needs-audited-index", mayHaveUndiscoveredPositions: true };
}
