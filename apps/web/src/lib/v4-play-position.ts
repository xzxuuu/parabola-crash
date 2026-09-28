import { PublicKey, type AccountInfo, type Connection } from "@solana/web3.js";
import { multiplierAtSlot } from "@crash/fairness";

type PositionRpc = Pick<Connection, "getGenesisHash" | "getMultipleAccountsInfoAndContext">;
type ChainAccount = AccountInfo<Buffer> | null;
type Commitment = "processed" | "finalized";

export type V4PlayPosition = Readonly<{
  kind: "present";
  commitment: Commitment;
  observedSlot: number;
  roundId: bigint;
  round: PublicKey;
  address: PublicKey;
  delegate: PublicKey;
  sponsor: PublicKey;
  referrer: PublicKey;
  escrow: PublicKey;
  startSlot: bigint;
  endSlot: bigint;
  stake: bigint;
  maxCashoutBps: number;
  requestedBps: number;
  cashoutSlot: bigint;
  payout: bigint;
  settledSlot: bigint;
  roundState: "open" | "revealed" | "cancelled";
  outcome: "open" | "cashout-recorded" | "awaiting-settlement" |
    "won" | "lost" | "refunded";
}>;

export type V4PlayPositionRead = V4PlayPosition | Readonly<{
  kind: "missing";
  commitment: Commitment;
  observedSlot: number;
  roundId: bigint;
  round: PublicKey;
  address: PublicKey;
}>;

const U64_MAX = (1n << 64n) - 1n;
const encoder = new TextEncoder();
const u64 = (data: Uint8Array, at: number): bigint =>
  new DataView(data.buffer, data.byteOffset + at, 8).getBigUint64(0, true);
const u32 = (data: Uint8Array, at: number): number =>
  new DataView(data.buffer, data.byteOffset + at, 4).getUint32(0, true);
const key = (data: Uint8Array, at: number): PublicKey =>
  new PublicKey(data.subarray(at, at + 32));

async function discriminator(name: string): Promise<Uint8Array> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(`account:${name}`));
  return new Uint8Array(digest).subarray(0, 8);
}

async function checked(data: ChainAccount, programId: PublicKey,
  name: string, bytes: number, bump: number): Promise<Uint8Array> {
  if (!data || data.executable || !data.owner.equals(programId) ||
      data.data.length !== bytes || data.data[bytes - 1] !== bump) {
    throw new Error(`V4 ${name} owner, size, or PDA bump differs from the candidate ABI.`);
  }
  const expected = await discriminator(name);
  if (expected.some((byte, index) => data.data[index] !== byte)) {
    throw new Error(`V4 ${name} discriminator differs from the candidate ABI.`);
  }
  return data.data;
}

export function v4PlayPositionAddresses(programId: PublicKey, owner: PublicKey,
  roundId: bigint) {
  if (typeof roundId !== "bigint" || roundId < 0n || roundId > U64_MAX ||
      programId.equals(PublicKey.default) || owner.equals(PublicKey.default)) {
    throw new Error("V4 Play position query identity is invalid.");
  }
  const roundSeed = new Uint8Array(8);
  new DataView(roundSeed.buffer).setBigUint64(0, roundId, true);
  const [round, roundBump] = PublicKey.findProgramAddressSync([
    encoder.encode("round"), roundSeed,
  ], programId);
  const [address, betBump] = PublicKey.findProgramAddressSync([
    encoder.encode("play_bet_v4"), round.toBytes(), owner.toBytes(),
  ], programId);
  return { round, roundBump, address, betBump };
}

/** Read-only recovery from one on-chain account bank. A missing PlayBetV4 can
 * mean no placement or a later rent close; it is never proof of a lost wager.
 * The caller must use its sponsor journal and archive for that distinction. */
export async function readV4PlayPosition(input: {
  connection: PositionRpc;
  programId: PublicKey;
  owner: PublicKey;
  roundId: bigint;
  expectedGenesisHash: string;
  commitment?: Commitment;
}): Promise<V4PlayPositionRead> {
  const { connection, programId, owner, roundId } = input;
  const commitment = input.commitment ?? "finalized";
  if (!input.expectedGenesisHash ||
      (commitment !== "processed" && commitment !== "finalized")) {
    throw new Error("V4 Play position query identity is invalid.");
  }
  const { round, address } = v4PlayPositionAddresses(programId, owner, roundId);
  const [genesisHash, snapshot] = await Promise.all([
    connection.getGenesisHash(),
    connection.getMultipleAccountsInfoAndContext([round, address], commitment),
  ]);
  if (genesisHash !== input.expectedGenesisHash ||
      !Number.isSafeInteger(snapshot.context.slot) ||
      snapshot.context.slot < 0 || snapshot.value.length !== 2) {
    throw new Error("V4 Play position RPC network or account snapshot is invalid.");
  }
  return inspectV4PlayPositionSnapshot({ programId, owner, roundId,
    roundAccount: snapshot.value[0], playBetAccount: snapshot.value[1],
    observedSlot: snapshot.context.slot, commitment });
}

/** Inspect Round and PlayBetV4 bytes read from the same RPC account bank.
 * This also lets a wallet fallback check ProgramData and both game accounts
 * in one batch before constructing its transaction. */
export async function inspectV4PlayPositionSnapshot(input: {
  programId: PublicKey;
  owner: PublicKey;
  roundId: bigint;
  roundAccount: ChainAccount;
  playBetAccount: ChainAccount;
  observedSlot: number;
  commitment: Commitment;
}): Promise<V4PlayPositionRead> {
  const { programId, owner, roundId, observedSlot, commitment } = input;
  if (!Number.isSafeInteger(observedSlot) || observedSlot < 0 ||
      (commitment !== "processed" && commitment !== "finalized")) {
    throw new Error("V4 Play position account snapshot is invalid.");
  }
  const { round, roundBump, address, betBump } =
    v4PlayPositionAddresses(programId, owner, roundId);
  const r = await checked(input.roundAccount, programId, "Round", 191, roundBump);
  const vault = PublicKey.findProgramAddressSync([encoder.encode("vault")], programId)[0];
  const startSlot = u64(r, 48);
  const endSlot = u64(r, 56);
  const state = r[189];
  const crashBps = u32(r, 160);
  if (!key(r, 8).equals(vault) || u64(r, 40) !== roundId ||
      startSlot === 0n || endSlot <= startSlot || state > 2 ||
      (state === 1 && (crashBps < 10_000 || crashBps > 1_000_000))) {
    throw new Error("V4 Round fields differ from the candidate ABI.");
  }
  if (!input.playBetAccount) {
    return { kind: "missing", commitment, observedSlot, roundId, round, address };
  }
  const b = await checked(input.playBetAccount, programId, "PlayBetV4", 298, betBump);
  const delegate = key(b, 72);
  const sponsor = key(b, 104);
  const referrer = key(b, 136);
  const escrow = key(b, 168);
  const stake = u64(b, 232);
  const maxCashoutBps = u32(b, 240);
  const requestedBps = u32(b, 252);
  const cashoutSlot = u64(b, 256);
  const placedSlot = u64(b, 264);
  const payout = u64(b, 272);
  const settledSlot = u64(b, 288);
  const settled = b[296];
  if (!key(b, 8).equals(round) || !key(b, 40).equals(owner) ||
      [delegate, sponsor, referrer, escrow, key(b, 200)]
        .some((account) => account.equals(PublicKey.default)) ||
      delegate.equals(owner) || sponsor.equals(owner) ||
      sponsor.equals(delegate) || referrer.equals(owner) ||
      stake < 10_000_000n || stake > 10_000_000_000n ||
      maxCashoutBps < 10_103 || maxCashoutBps > 1_000_000 ||
      u64(b, 244) !== stake * BigInt(maxCashoutBps) / 10_000n ||
      (requestedBps !== 0 &&
        (requestedBps < 10_103 || requestedBps > maxCashoutBps)) ||
      (requestedBps === 0 ? cashoutSlot !== 0n :
        cashoutSlot <= startSlot || cashoutSlot > endSlot ||
        cashoutSlot > BigInt(observedSlot) ||
        requestedBps !== multiplierAtSlot(startSlot, cashoutSlot, endSlot)) ||
      placedSlot === 0n || placedSlot >= startSlot ||
      placedSlot > BigInt(observedSlot) || settled > 1 ||
      (settled === 0 && (payout !== 0n || settledSlot !== 0n)) ||
      (settled === 1 && (settledSlot === 0n ||
        settledSlot > BigInt(observedSlot) || state === 0))) {
    throw new Error("V4 PlayBetV4 fields differ from the candidate ABI.");
  }
  if (settled === 1) {
    const expectedPayout = state === 2
      ? requestedBps > 0 ? stake * BigInt(requestedBps) / 10_000n : stake
      : requestedBps > 0 && requestedBps <= crashBps
        ? stake * BigInt(requestedBps) / 10_000n : 0n;
    if (payout !== expectedPayout) {
      throw new Error("V4 PlayBetV4 payout differs from the on-chain settlement rule.");
    }
  }
  const roundState = state === 0 ? "open" : state === 1 ? "revealed" : "cancelled";
  const outcome = settled === 1
    ? state === 2 ? "refunded" : payout > 0n ? "won" : "lost"
    : state !== 0 ? "awaiting-settlement"
      : requestedBps > 0 ? "cashout-recorded" : "open";
  return { kind: "present", commitment, observedSlot, roundId, round, address,
    delegate, sponsor, referrer, escrow, startSlot, endSlot,
    stake, maxCashoutBps, requestedBps,
    cashoutSlot, payout, settledSlot, roundState, outcome };
}
