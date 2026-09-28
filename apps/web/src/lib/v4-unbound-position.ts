import { multiplierAtSlot } from "@crash/fairness";
import { PublicKey, type AccountInfo, type Connection }
  from "@solana/web3.js";

type PositionRpc = Pick<Connection, "getGenesisHash" |
  "getMultipleAccountsInfoAndContext">;
type Account = AccountInfo<Buffer> | null;
type Commitment = "processed" | "finalized";
const U64_MAX = 0xffff_ffff_ffff_ffffn;
const pda = (program: PublicKey, seed: string, ...parts: Uint8Array[]) =>
  PublicKey.findProgramAddressSync([Buffer.from(seed), ...parts], program);
const u64 = (data: Uint8Array, offset: number) =>
  Buffer.from(data).readBigUInt64LE(offset);
const u32 = (data: Uint8Array, offset: number) =>
  Buffer.from(data).readUInt32LE(offset);
const key = (data: Uint8Array, offset: number) =>
  new PublicKey(data.slice(offset, offset + 32));
async function checked(info: Account, program: PublicKey, name: string,
  bytes: number, bump: number): Promise<Uint8Array> {
  const disc = Buffer.from(await crypto.subtle.digest("SHA-256",
    new TextEncoder().encode(`account:${name}`))).subarray(0, 8);
  if (!info || info.executable || !info.owner.equals(program) ||
      info.data.length !== bytes || info.data[bytes - 1] !== bump ||
      !Buffer.from(info.data).subarray(0, 8).equals(disc)) {
    throw new Error(`V4 unbound ${name} differs from the reviewed account ABI.`);
  }
  return info.data;
}

export type V4UnboundPositionRead = Readonly<{
  kind: "missing"; commitment: Commitment; observedSlot: number;
  roundId: bigint; round: PublicKey; address: PublicKey;
}> | Readonly<{
  kind: "present"; commitment: Commitment; observedSlot: number;
  roundId: bigint; round: PublicKey; address: PublicKey;
  delegate: PublicKey; sponsor: PublicKey;
  startSlot: bigint; endSlot: bigint; stake: bigint;
  maxCashoutBps: number; requestedBps: number;
  cashoutSlot: bigint; payout: bigint; settledSlot: bigint;
  roundState: "open" | "revealed" | "cancelled";
  outcome: "open" | "cashout-recorded" | "awaiting-settlement" |
    "won" | "lost" | "refunded";
}>;

/** A missing legacy PlayBet may have been rent-closed after settlement.
 * Journal and archival evidence remain necessary to resolve that case. */
export async function readV4UnboundPosition(input: {
  connection: PositionRpc; programId: PublicKey; owner: PublicKey;
  roundId: bigint; expectedGenesisHash: string;
  commitment?: Commitment;
}): Promise<V4UnboundPositionRead> {
  const { connection, programId, owner, roundId } = input;
  const commitment = input.commitment ?? "finalized";
  if (typeof roundId !== "bigint" || roundId < 0n || roundId > U64_MAX ||
      programId.equals(PublicKey.default) ||
      owner.equals(PublicKey.default) ||
      !input.expectedGenesisHash ||
      (commitment !== "processed" && commitment !== "finalized")) {
    throw new Error("V4 unbound position identity is invalid.");
  }
  const seed = Buffer.alloc(8);
  seed.writeBigUInt64LE(roundId);
  const [round, roundBump] = pda(programId, "round", seed);
  const [address, betBump] = pda(programId, "play_bet",
    round.toBytes(), owner.toBytes());
  const [genesis, snapshot] = await Promise.all([
    connection.getGenesisHash(),
    connection.getMultipleAccountsInfoAndContext([round, address],
      commitment),
  ]);
  if (genesis !== input.expectedGenesisHash ||
      !Number.isSafeInteger(snapshot.context.slot) ||
      snapshot.context.slot < 0 || snapshot.value.length !== 2) {
    throw new Error("V4 unbound position RPC snapshot is invalid.");
  }
  return inspectV4UnboundPositionSnapshot({ programId, owner, roundId,
    roundAccount: snapshot.value[0], playBetAccount: snapshot.value[1],
    observedSlot: snapshot.context.slot, commitment });
}

/** Inspect two accounts obtained from the same processed or finalized bank. */
export async function inspectV4UnboundPositionSnapshot(input: {
  programId: PublicKey; owner: PublicKey; roundId: bigint;
  roundAccount: Account; playBetAccount: Account;
  observedSlot: number; commitment: Commitment;
}): Promise<V4UnboundPositionRead> {
  const { programId, owner, roundId, observedSlot, commitment } = input;
  if (typeof roundId !== "bigint" || roundId < 0n || roundId > U64_MAX ||
      !Number.isSafeInteger(observedSlot) || observedSlot < 0 ||
      (commitment !== "processed" && commitment !== "finalized")) {
    throw new Error("V4 unbound position account snapshot is invalid.");
  }
  const seed = Buffer.alloc(8);
  seed.writeBigUInt64LE(roundId);
  const [round, roundBump] = pda(programId, "round", seed);
  const [address, betBump] = pda(programId, "play_bet",
    round.toBytes(), owner.toBytes());
  const r = await checked(input.roundAccount, programId, "Round",
    191, roundBump);
  const vault = pda(programId, "vault")[0];
  const startSlot = u64(r, 48);
  const endSlot = u64(r, 56);
  const state = r[189];
  const crashBps = u32(r, 160);
  if (!key(r, 8).equals(vault) || u64(r, 40) !== roundId ||
      startSlot === 0n || endSlot <= startSlot || state > 2 ||
      state === 1 && (crashBps < 10_000 || crashBps > 1_000_000)) {
    throw new Error("V4 unbound Round fields differ from the candidate ABI.");
  }
  const common = { commitment, observedSlot,
    roundId, round, address };
  if (!input.playBetAccount) return { kind: "missing", ...common };
  const b = await checked(input.playBetAccount, programId, "PlayBet", 186,
    betBump);
  const delegate = key(b, 72);
  const sponsor = key(b, 104);
  const stake = u64(b, 136);
  const maxCashoutBps = u32(b, 144);
  const requestedBps = u32(b, 156);
  const cashoutSlot = u64(b, 160);
  const payout = u64(b, 168);
  const settledSlot = u64(b, 176);
  const settled = b[184];
  if (!key(b, 8).equals(round) || !key(b, 40).equals(owner) ||
      delegate.equals(PublicKey.default) ||
      sponsor.equals(PublicKey.default) ||
      delegate.equals(owner) || sponsor.equals(owner) ||
      delegate.equals(sponsor) ||
      stake < 10_000_000n || stake > 10_000_000_000n ||
      maxCashoutBps < 10_103 || maxCashoutBps > 1_000_000 ||
      u64(b, 148) !== stake * BigInt(maxCashoutBps) / 10_000n ||
      (requestedBps !== 0 &&
        (requestedBps < 10_103 || requestedBps > maxCashoutBps)) ||
      (requestedBps === 0 ? cashoutSlot !== 0n :
        cashoutSlot <= startSlot || cashoutSlot > endSlot ||
        cashoutSlot > BigInt(observedSlot) ||
        requestedBps !== multiplierAtSlot(String(startSlot),
          String(cashoutSlot), String(endSlot))) ||
      settled > 1 ||
      settled === 0 && (payout !== 0n || settledSlot !== 0n) ||
      settled === 1 && (settledSlot === 0n ||
        settledSlot > BigInt(observedSlot) || state === 0)) {
    throw new Error("V4 unbound PlayBet fields differ from the candidate ABI.");
  }
  if (settled === 1) {
    const expectedPayout = state === 2
      ? requestedBps > 0 ? stake * BigInt(requestedBps) / 10_000n : stake
      : requestedBps > 0 && requestedBps <= crashBps
        ? stake * BigInt(requestedBps) / 10_000n : 0n;
    if (payout !== expectedPayout) {
      throw new Error("V4 unbound payout differs from the settlement rule.");
    }
  }
  const roundState = state === 0 ? "open" : state === 1 ? "revealed" : "cancelled";
  const outcome = settled === 1
    ? state === 2 ? "refunded" : payout > 0n ? "won" : "lost"
    : state !== 0 ? "awaiting-settlement"
      : requestedBps > 0 ? "cashout-recorded" : "open";
  return { kind: "present", ...common, delegate, sponsor,
    startSlot, endSlot, stake, maxCashoutBps, requestedBps,
    cashoutSlot, payout, settledSlot, roundState, outcome };
}
