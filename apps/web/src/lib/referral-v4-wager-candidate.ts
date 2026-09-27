import { multiplierAtSlot } from "@crash/fairness";
import {
  PublicKey, SystemProgram, TransactionInstruction, type Connection,
} from "@solana/web3.js";
import { readFinalizedV4RoutePreflight, type V4RouteReview, type V4RouteSnapshot } from "./referral-v4-route-preflight.ts";
import { playAccountPda, playSessionPda } from "./play-session.ts";
import { roundPda, u64le, vaultPda } from "./solana-program.ts";

/** Source-only construction. This module neither signs nor submits, and cannot issue VerifiedWagerRoutes. */
type CandidateConnection = Pick<Connection,
  "getGenesisHash" | "getMultipleAccountsInfoAndContext" | "getMinimumBalanceForRentExemption" | "getSlot">;
type Account = Awaited<ReturnType<Connection["getMultipleAccountsInfoAndContext"]>>["value"][number];

export type V4RoundWitness = Readonly<{
  id: bigint;
  startSlot: bigint;
  endSlot: bigint;
  seedCommitmentHex: string;
}>;
type Common = Readonly<{
  connection: CandidateConnection;
  review: V4RouteReview;
  owner: PublicKey;
  round: V4RoundWitness;
  stake: bigint;
  maxCashoutBps: number;
  /** Leave time for signing, relay, and inclusion. Defaults to three slots. */
  minRemainingSlots?: bigint;
}>;
export type V4WalletWagerInput = Common & Readonly<{ funding: "wallet"; nonce: bigint }>;
export type V4PlayWagerInput = Common & Readonly<{
  funding: "play-balance";
  delegate: PublicKey;
  sponsor: PublicKey;
}>;
export type V4WagerInput = V4WalletWagerInput | V4PlayWagerInput;
export type V4WagerCandidate = Readonly<{
  kind: "source-only-v4-wager-candidate";
  funding: V4WagerInput["funding"];
  instruction: TransactionInstruction;
  positionAddress: PublicKey;
  route: V4RouteSnapshot;
  observedSlot: bigint;
  /** Excludes this slot; the caller must recheck immediately before signing. */
  validBeforeSlot: bigint;
  /** Wallet path only; excludes any transaction fee. */
  walletPrincipalAndRentLamports?: bigint;
}>;

const U64_MAX = (1n << 64n) - 1n;
const LOADER = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
const utf8 = new TextEncoder();
const hex64 = /^[0-9a-f]{64}$/i;
const fail = (reason: string): never => { throw new Error(`V4 wager candidate: ${reason}`); };
const same = (a: PublicKey, b: PublicKey): boolean => a.equals(b);
const read64 = (data: Uint8Array, at: number): bigint =>
  new DataView(data.buffer, data.byteOffset + at, 8).getBigUint64(0, true);
const read128 = (data: Uint8Array, at: number): bigint => read64(data, at) + (read64(data, at + 8) << 64n);
const read32 = (data: Uint8Array, at: number): number =>
  new DataView(data.buffer, data.byteOffset + at, 4).getUint32(0, true);
const read16 = (data: Uint8Array, at: number): number =>
  new DataView(data.buffer, data.byteOffset + at, 2).getUint16(0, true);
const key = (data: Uint8Array, at: number): PublicKey => new PublicKey(data.slice(at, at + 32));
const pda = (program: PublicKey, seed: string, ...parts: Uint8Array[]): [PublicKey, number] =>
  PublicKey.findProgramAddressSync([utf8.encode(seed), ...parts], program);
const min = (...values: bigint[]): bigint => values.reduce((a, b) => a < b ? a : b);
function u64(value: bigint, label: string): void {
  if (typeof value !== "bigint" || value < 0n || value > U64_MAX) fail(`${label} is outside u64`);
}
function safeLamports(value: number, label: string): bigint {
  if (!Number.isSafeInteger(value) || value < 0) fail(`${label} is not a safe lamport amount`);
  return BigInt(value);
}
async function digest(name: string, kind: "account" | "global"): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", utf8.encode(`${kind}:${name}`))).slice(0, 8);
}
async function sha256(bytes: Uint8Array): Promise<string> {
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", Uint8Array.from(bytes))),
    (byte) => byte.toString(16).padStart(2, "0")).join("");
}
async function account(info: Account, program: PublicKey, name: string, size: number, bump: number): Promise<Uint8Array> {
  const expected = await digest(name, "account");
  if (!info || info.executable || !same(info.owner, program) || info.data.length !== size ||
      info.data[size - 1] !== bump) {
    return fail(`${name} account differs from its canonical PDA or ABI`);
  }
  const data = info.data;
  if (expected.some((byte, index) => data[index] !== byte)) {
    fail(`${name} account differs from its canonical PDA or ABI`);
  }
  return data;
}
function meta(pubkey: PublicKey, isWritable = false, isSigner = false) {
  return { pubkey, isWritable, isSigner };
}

/**
 * Re-run the finalized deployment/route proof, then check placement against
 * one newer processed account snapshot and a final processed slot. The result
 * is intentionally only a transaction instruction candidate, not route
 * activation or permission for the live game to submit it.
 */
export async function prepareReferralV4WagerCandidate(input: V4WagerInput): Promise<V4WagerCandidate> {
  const { connection, review, owner, round, stake, maxCashoutBps } = input;
  const lead = input.minRemainingSlots ?? 3n;
  u64(round.id, "round id"); u64(round.startSlot, "round start"); u64(round.endSlot, "round end");
  u64(stake, "stake"); u64(lead, "remaining slot guard");
  if (lead < 3n) fail("at least three remaining slots are required");
  if (stake < 10_000_000n || stake > 10_000_000_000n || !Number.isSafeInteger(maxCashoutBps) ||
      maxCashoutBps < 10_103 || maxCashoutBps > 1_000_000 ||
      round.endSlot <= round.startSlot || !hex64.test(round.seedCommitmentHex)) {
    fail("round witness, stake, commitment, or cashout cap is invalid");
  }
  if (input.funding === "wallet") u64(input.nonce, "wallet nonce");
  else if (same(input.delegate, owner) || same(input.sponsor, owner) ||
      same(input.delegate, input.sponsor) || same(input.delegate, PublicKey.default) ||
      same(input.sponsor, PublicKey.default)) fail("delegate or sponsor identity is invalid");
  const reachable = multiplierAtSlot(round.startSlot, round.endSlot, round.endSlot);
  if (maxCashoutBps > reachable) fail("cashout cap exceeds this round's curve");

  const route = await readFinalizedV4RoutePreflight(connection, review, owner, stake);
  const program = review.programId;
  if (route.programId !== program.toBase58() ||
      route.programDataSha256 !== review.reviewedProgramDataSha256.toLowerCase() ||
      route.idlSha256 !== review.reviewedIdlSha256.toLowerCase()) fail("reviewed deployment changed");
  const vaultAddress = vaultPda(program);
  const roundAddress = roundPda(program, round.id);
  const routerAddress = new PublicKey(route.router);
  const escrowAddress = new PublicKey(route.escrow);
  const epochAddress = new PublicKey(route.epoch);
  const bindingAddress = new PublicKey(route.binding);
  const referrerAddress = new PublicKey(route.referrer);
  const ownerVolumeAddress = new PublicKey(route.ownerVolume);
  const positionAddress = input.funding === "wallet"
    ? pda(program, "bet_v4", roundAddress.toBytes(), owner.toBytes(), u64le(input.nonce))[0]
    : pda(program, "play_bet_v4", roundAddress.toBytes(), owner.toBytes())[0];
  if (same(referrerAddress, positionAddress) || same(referrerAddress, roundAddress)) {
    fail("referrer conflicts with a game account");
  }
  const playAddress = input.funding === "play-balance" ? playAccountPda(program, owner) : null;
  const sessionAddress = input.funding === "play-balance" ? playSessionPda(program, owner) : null;
  const programDataAddress = PublicKey.findProgramAddressSync([program.toBytes()], LOADER)[0];
  const keys = [program, programDataAddress, vaultAddress, roundAddress, routerAddress, escrowAddress, epochAddress,
    bindingAddress, referrerAddress, ownerVolumeAddress, positionAddress,
    ...(playAddress && sessionAddress ? [playAddress, sessionAddress] : [owner])];
  const result = await connection.getMultipleAccountsInfoAndContext(keys,
    { commitment: "processed", minContextSlot: route.finalizedSlot });
  const slot = result.context.slot;
  if (!Number.isSafeInteger(slot) || slot < route.finalizedSlot) fail("processed account context regressed");
  const [programInfo, programDataInfo, vaultInfo, roundInfo, routerInfo, escrowInfo, epochInfo, bindingInfo,
    referrerInfo, ownerVolumeInfo, positionInfo, payerOrPlayInfo, sessionInfo] = result.value;
  if (!programInfo || !programInfo.executable || !same(programInfo.owner, LOADER) ||
      programInfo.data.length !== 36 || read32(programInfo.data, 0) !== 2 ||
      !same(key(programInfo.data, 4), programDataAddress) ||
      !programDataInfo || programDataInfo.executable || !same(programDataInfo.owner, LOADER) ||
      programDataInfo.data.length <= 45 || read32(programDataInfo.data, 0) !== 3 ||
      read64(programDataInfo.data, 4) === 0n || read64(programDataInfo.data, 4) > BigInt(slot) ||
      await sha256(programDataInfo.data) !== route.programDataSha256) {
    fail("processed ProgramData no longer matches the reviewed deployment");
  }
  const vault = await account(vaultInfo, program, "Vault", 198, pda(program, "vault")[1]);
  const roundData = await account(roundInfo, program, "Round", 191,
    pda(program, "round", u64le(round.id))[1]);
  const router = await account(routerInfo, program, "ReferralRouterV4", 73,
    pda(program, "referral_router_v4", vaultAddress.toBytes())[1]);
  const escrow = await account(escrowInfo, program, "ReferralEscrowV4", 318,
    pda(program, "referral_escrow_v4", review.campaignIdHash)[1]);
  const epochIndex = BigInt(route.epochIndex);
  const epoch = await account(epochInfo, program, "ReferralEpochV4", 204,
    pda(program, "referral_epoch_v4", escrowAddress.toBytes(), u64le(epochIndex))[1]);
  const binding = await account(bindingInfo, program, "ReferralBinding", 81,
    pda(program, "referral_binding", owner.toBytes())[1]);
  const rent0 = safeLamports(await connection.getMinimumBalanceForRentExemption(0, "processed"), "recipient rent");
  if (!same(key(router, 8), vaultAddress) || !same(key(router, 40), escrowAddress) ||
      !same(key(escrow, 8), vaultAddress) || escrow[316] !== 1 ||
      !review.campaignIdHash.every((byte, index) => escrow[104 + index] === byte) ||
      !review.policyHash.every((byte, index) => escrow[136 + index] === byte) ||
      !same(key(epoch, 8), escrowAddress) || read64(epoch, 40) !== epochIndex || epoch[202] !== 0 ||
      !same(key(binding, 8), owner) || !same(key(binding, 40), referrerAddress) ||
      read64(binding, 72) >= BigInt(slot) ||
      !referrerInfo || !same(referrerInfo.owner, SystemProgram.programId) ||
      referrerInfo.executable || referrerInfo.data.length !== 0 ||
      safeLamports(referrerInfo.lamports, "referrer balance") < rent0) {
    fail("referral route changed or recipient is ineligible");
  }
  const startsAt = read64(escrow, 168);
  const epochLength = read64(escrow, 176);
  const epochEnd = read64(epoch, 48);
  const totalFunded = read64(escrow, 228);
  const available = read64(escrow, 236);
  const obligations = available + read64(escrow, 244) + read64(escrow, 252) + read64(escrow, 260);
  const rentEscrow = safeLamports(await connection.getMinimumBalanceForRentExemption(318, "processed"), "escrow rent");
  if (read64(escrow, 300) === 0n || read64(escrow, 300) > BigInt(slot) || read64(escrow, 308) !== 0n ||
      totalFunded === 0n || totalFunded > read64(escrow, 196) ||
      obligations + read64(escrow, 268) + read64(escrow, 276) !== totalFunded ||
      safeLamports(escrowInfo!.lamports, "escrow balance") < rentEscrow + obligations ||
      epochLength === 0n || BigInt(slot) < startsAt ||
      (BigInt(slot) - startsAt) / epochLength !== epochIndex ||
      epochEnd !== startsAt + (epochIndex + 1n) * epochLength - 1n) {
    fail("referral escrow lost solvency or its epoch rolled over");
  }
  const maxOwners = read64(escrow, 220);
  if (ownerVolumeInfo) {
    const volume = await account(ownerVolumeInfo, program, "OwnerEpochVolumeV4", 202,
      pda(program, "referral_owner_epoch_v4", escrowAddress.toBytes(), u64le(epochIndex), owner.toBytes())[1]);
    if (!same(key(volume, 8), escrowAddress) || !same(key(volume, 40), epochAddress) ||
        !same(key(volume, 72), owner) || !same(key(volume, 104), referrerAddress) || volume[200] !== 0 ||
        read64(epoch, 96) === 0n || read128(volume, 136) + read128(volume, 152) + stake > U64_MAX) {
      fail("owner referral volume changed or reached its limit");
    }
  } else if (read64(epoch, 96) >= maxOwners) fail("referral owner cohort is full");
  const volumeBps = read16(escrow, 184);
  const maxAward = read64(escrow, 188);
  const gross = read128(epoch, 129);
  const reserve = (stake * BigInt(volumeBps) + 9_999n) / 10_000n;
  const lock = min(gross + reserve, maxAward) - min(gross, maxAward);
  if (volumeBps === 0 || volumeBps > 10_000 || maxAward === 0n ||
      maxAward > read64(escrow, 196) || read64(epoch, 145) !== min(gross, maxAward) ||
      read64(epoch, 96) > maxOwners || gross + reserve > (1n << 128n) - 1n ||
      read64(escrow, 236) < lock || read128(epoch, 64) + read128(epoch, 80) + stake > U64_MAX) {
    fail("referral placement budget or volume headroom changed");
  }
  if (!same(key(roundData, 8), vaultAddress) || read64(roundData, 40) !== round.id ||
      read64(roundData, 48) !== round.startSlot || read64(roundData, 56) !== round.endSlot ||
      !Buffer.from(roundData.slice(64, 96)).equals(Buffer.from(round.seedCommitmentHex, "hex")) ||
      roundData[189] !== 0 || vault[194] !== 1 || vault[195] !== 0 ||
      read64(vault, 144) !== round.id || read64(roundData, 180) >= 4_096n || positionInfo) {
    fail("round, vault, or position changed before placement");
  }
  const payout = stake * BigInt(maxCashoutBps) / 10_000n;
  const unsettled = read64(vault, 160) + stake;
  const reserved = read64(vault, 168) + payout;
  const rentVault = safeLamports(await connection.getMinimumBalanceForRentExemption(198, "processed"), "vault rent");
  const vaultLamports = safeLamports(vaultInfo!.lamports, "vault balance");
  const nav = vaultLamports - rentVault - read64(vault, 160) - read64(vault, 184) - read64(vault, 176);
  if (nav < 0n || unsettled > U64_MAX || reserved > U64_MAX ||
      read64(roundData, 164) + stake > U64_MAX || read64(roundData, 172) + payout > U64_MAX ||
      reserved < unsettled || reserved > read64(vault, 176) ||
      reserved - unsettled > nav * 9_000n / 10_000n) {
    fail("vault cannot reserve this maximum payout");
  }
  const observed = await connection.getSlot("processed");
  if (!Number.isSafeInteger(observed) || observed < slot || observed < route.finalizedSlot) {
    fail("processed slot is inconsistent with account snapshot");
  }
  const observedSlot = BigInt(observed);
  const validBeforeSlot = min(round.startSlot, epochEnd + 1n);
  if (observedSlot + lead >= validBeforeSlot) fail("betting or referral epoch cutoff is too close");
  if (read64(binding, 72) >= observedSlot || await connection.getGenesisHash() !== review.genesisHash) {
    fail("referral binding or RPC network changed before signing");
  }

  let walletPrincipalAndRentLamports: bigint | undefined;
  let data: Buffer;
  let metas: ReturnType<typeof meta>[];
  if (input.funding === "wallet") {
    const rentBet = safeLamports(await connection.getMinimumBalanceForRentExemption(234, "processed"), "bet rent");
    const rentOwner = ownerVolumeInfo ? 0n : safeLamports(
      await connection.getMinimumBalanceForRentExemption(202, "processed"), "owner volume rent");
    walletPrincipalAndRentLamports = stake + rentBet + rentOwner;
    if (!payerOrPlayInfo || !same(payerOrPlayInfo.owner, SystemProgram.programId) ||
        payerOrPlayInfo.executable || payerOrPlayInfo.data.length !== 0 ||
        safeLamports(payerOrPlayInfo.lamports, "player balance") < walletPrincipalAndRentLamports) {
      fail("wallet has insufficient principal and account rent");
    }
    data = Buffer.alloc(28);
    Buffer.from(await digest("place_referral_bet_v4", "global")).copy(data);
    data.writeBigUInt64LE(input.nonce, 8);
    data.writeBigUInt64LE(stake, 16);
    data.writeUInt32LE(maxCashoutBps, 24);
    metas = [meta(vaultAddress, true), meta(roundAddress, true), meta(routerAddress),
      meta(escrowAddress, true), meta(epochAddress, true), meta(bindingAddress), meta(referrerAddress),
      meta(ownerVolumeAddress, true), meta(positionAddress, true), meta(owner, true, true),
      meta(SystemProgram.programId)];
  } else {
    const play = await account(payerOrPlayInfo, program, "PlayAccount", 81,
      pda(program, "play", owner.toBytes())[1]);
    const session = await account(sessionInfo, program, "PlaySession", 106,
      pda(program, "play_session", owner.toBytes())[1]);
    if (!same(key(play, 8), owner) || read64(play, 40) < stake ||
        !same(key(session, 8), owner) || !same(key(session, 40), input.delegate) ||
        session[104] !== 1 || read64(session, 72) < round.endSlot ||
        read64(session, 72) < observedSlot + lead || read64(session, 80) < stake ||
        read64(session, 96) + stake > read64(session, 88)) {
      fail("Play Balance or delegated session cannot authorize this bet");
    }
    data = Buffer.alloc(20);
    Buffer.from(await digest("place_referral_play_bet_v4", "global")).copy(data);
    data.writeBigUInt64LE(stake, 8);
    data.writeUInt32LE(maxCashoutBps, 16);
    metas = [meta(vaultAddress, true), meta(roundAddress, true), meta(playAddress!, true),
      meta(sessionAddress!, true), meta(routerAddress), meta(escrowAddress, true),
      meta(epochAddress, true), meta(bindingAddress), meta(referrerAddress),
      meta(ownerVolumeAddress, true), meta(positionAddress, true), meta(input.delegate, false, true),
      meta(input.sponsor, true, true), meta(SystemProgram.programId)];
  }
  return { kind: "source-only-v4-wager-candidate", funding: input.funding,
    instruction: new TransactionInstruction({ programId: program, keys: metas, data }),
    positionAddress, route, observedSlot, validBeforeSlot, walletPrincipalAndRentLamports };
}
