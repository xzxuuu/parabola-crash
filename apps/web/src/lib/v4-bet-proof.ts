import { PublicKey, type AccountInfo, type Connection }
  from "@solana/web3.js";
import { multiplierAtSlot } from "@crash/fairness";
import { inspectV4PlayPositionSnapshot,
  type V4PlayPositionRead } from "./v4-play-position.ts";
import { inspectV4UnboundPositionSnapshot,
  type V4UnboundPositionRead } from "./v4-unbound-position.ts";

type ProofRpc = Pick<Connection, "getAccountInfoAndContext" |
  "getMultipleAccountsInfoAndContext" | "getGenesisHash">;
type PresentReferral = Extract<V4PlayPositionRead, { kind: "present" }>;
type PresentUnbound = Extract<V4UnboundPositionRead, { kind: "present" }>;
type PresentWallet = Readonly<{
  kind: "present"; roundId: bigint; round: PublicKey;
  address: PublicKey; nonce: bigint;
  startSlot: bigint; endSlot: bigint; stake: bigint;
  maxCashoutBps: number; requestedBps: number;
  cashoutSlot: bigint; payout: bigint;
  roundState: "open" | "revealed" | "cancelled";
  outcome: "open" | "cashout-recorded" | "awaiting-settlement" |
    "won" | "lost" | "refunded";
}>;
export type V4BetProofRead = Readonly<{
  route: "referral"; position: PresentReferral;
  bet: AccountInfo<Buffer>; round: AccountInfo<Buffer>;
  contextSlot: number; genesisHash: string;
}> | Readonly<{
  route: "unbound"; position: PresentUnbound;
  bet: AccountInfo<Buffer>; round: AccountInfo<Buffer>;
  contextSlot: number; genesisHash: string;
}> | Readonly<{
  route: "wallet-referral"; position: PresentWallet;
  bet: AccountInfo<Buffer>; round: AccountInfo<Buffer>;
  contextSlot: number; genesisHash: string;
}>;

const u64 = (data: Uint8Array, offset: number): bigint =>
  Buffer.from(data).readBigUInt64LE(offset);
const u32 = (data: Uint8Array, offset: number): number =>
  Buffer.from(data).readUInt32LE(offset);
const key = (data: Uint8Array, offset: number): PublicKey =>
  new PublicKey(data.slice(offset, offset + 32));

async function inspectWalletBet(input: {
  programId: PublicKey; owner: PublicKey; address: PublicKey;
  roundId: bigint; roundAddress: PublicKey; round: AccountInfo<Buffer>;
  bet: AccountInfo<Buffer>; observedSlot: number;
}): Promise<PresentWallet> {
  const { programId, owner, address, roundId, roundAddress, round, bet,
    observedSlot } = input;
  // The Play inspector also validates the shared Round ABI without requiring
  // a PlayBetV4 account to exist.
  await inspectV4PlayPositionSnapshot({ programId, owner, roundId,
    roundAccount: round, playBetAccount: null, observedSlot,
    commitment: "finalized" });
  const data = bet.data;
  const nonce = u64(data, 168);
  const nonceBytes = Buffer.alloc(8);
  nonceBytes.writeBigUInt64LE(nonce);
  const [expected, bump] = PublicKey.findProgramAddressSync([
    Buffer.from("bet_v4"), roundAddress.toBytes(), owner.toBytes(),
    nonceBytes,
  ], programId);
  const disc = Buffer.from(await crypto.subtle.digest("SHA-256",
    new TextEncoder().encode("account:BetV4"))).subarray(0, 8);
  const stake = u64(data, 176);
  const maxCashoutBps = u32(data, 184);
  const requestedBps = u32(data, 196);
  const cashoutSlot = u64(data, 200);
  const placedSlot = u64(data, 208);
  const payout = u64(data, 216);
  const startSlot = u64(round.data, 48);
  const endSlot = u64(round.data, 56);
  const state = round.data[189];
  const crashBps = u32(round.data, 160);
  const settled = data[232];
  if (!expected.equals(address) || data[233] !== bump ||
      !data.subarray(0, 8).equals(disc) ||
      !key(data, 8).equals(roundAddress) ||
      !key(data, 40).equals(owner) ||
      [key(data, 72), key(data, 104), key(data, 136)].some((item) =>
        item.equals(PublicKey.default)) ||
      key(data, 72).equals(owner) ||
      stake < 10_000_000n || stake > 10_000_000_000n ||
      maxCashoutBps < 10_103 || maxCashoutBps > 1_000_000 ||
      u64(data, 188) !== stake * BigInt(maxCashoutBps) / 10_000n ||
      placedSlot === 0n || placedSlot >= startSlot ||
      placedSlot > BigInt(observedSlot) ||
      (requestedBps !== 0 &&
        (requestedBps < 10_103 || requestedBps > maxCashoutBps)) ||
      (requestedBps === 0 ? cashoutSlot !== 0n :
        cashoutSlot <= startSlot || cashoutSlot > endSlot ||
        cashoutSlot > BigInt(observedSlot) ||
        requestedBps !== multiplierAtSlot(String(startSlot),
          String(cashoutSlot), String(endSlot))) ||
      u64(data, 224) === 0n || settled > 1 ||
      (settled === 0 && payout !== 0n) ||
      (settled === 1 && state === 0)) {
    throw new Error("V4 wallet BetV4 differs from the reviewed account ABI.");
  }
  if (settled === 1) {
    const expectedPayout = state === 2
      ? requestedBps > 0 ? stake * BigInt(requestedBps) / 10_000n : stake
      : requestedBps > 0 && requestedBps <= crashBps
        ? stake * BigInt(requestedBps) / 10_000n : 0n;
    if (payout !== expectedPayout) {
      throw new Error("V4 wallet payout differs from the settlement rule.");
    }
  }
  const roundState = state === 0 ? "open" :
    state === 1 ? "revealed" : "cancelled";
  const outcome = settled === 1
    ? state === 2 ? "refunded" : payout > 0n ? "won" : "lost"
    : state !== 0 ? "awaiting-settlement"
      : requestedBps > 0 ? "cashout-recorded" : "open";
  return { kind: "present", roundId, round: roundAddress,
    address, nonce, startSlot, endSlot, stake, maxCashoutBps,
    requestedBps, cashoutSlot, payout, roundState, outcome };
}

/** The first finalized bet read discovers its immutable Round PDA. Both
 * account bytes used for proof then come from one later finalized bank. */
export async function readV4BetProof(input: {
  connection: ProofRpc;
  programId: PublicKey;
  address: PublicKey;
}): Promise<V4BetProofRead> {
  const { connection, programId, address } = input;
  if (programId.equals(PublicKey.default) ||
      address.equals(PublicKey.default)) {
    throw new Error("V4 bet proof identity is invalid.");
  }
  const [first, genesisHash] = await Promise.all([
    connection.getAccountInfoAndContext(address, "finalized"),
    connection.getGenesisHash(),
  ]);
  const initial = first.value;
  if (!Number.isSafeInteger(first.context.slot) || first.context.slot < 0 ||
      !initial || initial.executable || !initial.owner.equals(programId) ||
      ![186, 234, 298].includes(initial.data.length) ||
      !genesisHash) {
    throw new Error("V4 bet account or finalized context is invalid.");
  }
  const route = initial.data.length === 298 ? "referral" :
    initial.data.length === 234 ? "wallet-referral" : "unbound";
  const roundAddress = new PublicKey(initial.data.subarray(8, 40));
  const owner = new PublicKey(initial.data.subarray(40, 72));
  if (roundAddress.equals(PublicKey.default) ||
      owner.equals(PublicKey.default)) {
    throw new Error("V4 PlayBet round or owner is invalid.");
  }
  const snapshot = await connection.getMultipleAccountsInfoAndContext([
    roundAddress, address,
  ], { commitment: "finalized", minContextSlot: first.context.slot });
  const slot = snapshot.context.slot;
  const [round, bet] = snapshot.value;
  if (!Number.isSafeInteger(slot) || slot < first.context.slot ||
      snapshot.value.length !== 2 || !round || !bet ||
      round.data.length !== 191 || bet.data.length !== initial.data.length ||
      !round.owner.equals(programId) || !bet.owner.equals(programId) ||
      round.executable || bet.executable ||
      !new PublicKey(bet.data.subarray(8, 40)).equals(roundAddress) ||
      !new PublicKey(bet.data.subarray(40, 72)).equals(owner)) {
    throw new Error("V4 bet and Round did not resolve in one finalized bank.");
  }
  const roundId = round.data.readBigUInt64LE(40);
  const common = { programId, owner, roundId,
    roundAccount: round, playBetAccount: bet,
    observedSlot: slot, commitment: "finalized" as const };
  if (route === "wallet-referral") {
    const position = await inspectWalletBet({ programId, owner, address,
      roundId, roundAddress, round, bet, observedSlot: slot });
    return Object.freeze({ route, position, bet, round,
      contextSlot: slot, genesisHash });
  }
  if (route === "referral") {
    const position = await inspectV4PlayPositionSnapshot(common);
    if (position.kind !== "present" ||
        !position.address.equals(address) ||
        !position.round.equals(roundAddress)) {
      throw new Error("V4 referral bet address differs from its canonical PDA.");
    }
    return Object.freeze({ route, position, bet, round,
      contextSlot: slot, genesisHash });
  }
  const position = await inspectV4UnboundPositionSnapshot(common);
  if (position.kind !== "present" ||
      !position.address.equals(address) ||
      !position.round.equals(roundAddress)) {
    throw new Error("V4 standard bet address differs from its canonical PDA.");
  }
  return Object.freeze({ route, position, bet, round,
    contextSlot: slot, genesisHash });
}
