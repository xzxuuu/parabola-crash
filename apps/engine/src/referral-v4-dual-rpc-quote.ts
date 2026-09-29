import { createHash } from "node:crypto";
import { Message, PublicKey, SystemProgram, type AccountInfo, type Connection } from "@solana/web3.js";
import { DEVNET_GENESIS_HASH, DEVNET_PROGRAM_ID } from "./cluster.ts";
import { assertIndependentReferralRpc } from "./referral-campaign-chain.ts";
import { inspectV4SponsorPlacement, reserveInspectedV4SponsorPlacement,
  type InspectedV4SponsorPlacement, type V4SponsorPlacementExpected,
  type V4SponsorPlacementPins, type V4SponsorPlacementQuote } from "./referral-v4-sponsor-gateway.ts";
import { V4SponsorLedger, type V4SponsorAdmission } from "./referral-v4-sponsor-ledger.ts";

/** A read-only candidate quote. This has no signer, send, or live V2 import.
 * RPC results are still snapshots: on-chain constraints remain authoritative. */
type ReadRpc = Pick<Connection, "rpcEndpoint" | "getGenesisHash" | "getMultipleAccountsInfoAndContext" |
  "getMinimumBalanceForRentExemption" | "getLatestBlockhashAndContext" |
  "isBlockhashValid" | "getFeeForMessage" | "getSlot" | "getBlockHeight" |
  "getBlocks" | "getBlock">;
type RawAccount = AccountInfo<Buffer> | null;
export type V4QuoteReview = Readonly<{
  policyHash: Uint8Array;
  roundStartSlot: bigint;
  roundEndSlot: bigint;
  seedCommitment: Uint8Array;
  /** At least three slots; signing and inclusion require more headroom in production. */
  minimumRemainingSlots?: bigint;
  /** At least 20 block heights before blockhash expiry. */
  minimumRemainingBlockHeights?: bigint;
}>;
export type VerifiedV4PlacementQuote = Readonly<{
  inspected: InspectedV4SponsorPlacement;
  quote: V4SponsorPlacementQuote;
}>;
const certified = new WeakSet<VerifiedV4PlacementQuote>();
const LOADER = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
const U64 = (1n << 64n) - 1n;
const U128 = (1n << 128n) - 1n;
const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
export class V4DualRpcQuoteError extends Error {}
const fail = (reason: string): never => { throw new V4DualRpcQuoteError(`V4 dual-RPC quote: ${reason}`); };
const pda = (program: PublicKey, seed: string, ...parts: Uint8Array[]) =>
  PublicKey.findProgramAddressSync([Buffer.from(seed), ...parts], program);
const read64 = (bytes: Uint8Array, at: number) => Buffer.from(bytes).readBigUInt64LE(at);
const read128 = (bytes: Uint8Array, at: number) => read64(bytes, at) + (read64(bytes, at + 8) << 64n);
const read16 = (bytes: Uint8Array, at: number) => Buffer.from(bytes).readUInt16LE(at);
const read32 = (bytes: Uint8Array, at: number) => Buffer.from(bytes).readUInt32LE(at);
const key = (bytes: Uint8Array, at: number) => new PublicKey(bytes.slice(at, at + 32));
const same = (a: PublicKey, b: PublicKey) => a.equals(b);
const u64 = (value: bigint, name: string) => {
  if (typeof value !== "bigint" || value < 0n || value > U64) fail(`${name} is not u64`);
  const bytes = Buffer.alloc(8); bytes.writeBigUInt64LE(value); return bytes;
};
const min = (a: bigint, b: bigint) => a < b ? a : b;
const lamports = (value: number, name: string): bigint => {
  if (!Number.isSafeInteger(value) || value < 0) fail(`${name} is not a safe lamport value`);
  return BigInt(value);
};
const slot = (value: number, name: string): bigint => {
  if (!Number.isSafeInteger(value) || value < 0) fail(`${name} is not a safe slot`);
  return BigInt(value);
};
const canonicalBlockhash = (value: unknown): boolean => {
  if (typeof value !== "string") return false;
  try { return new PublicKey(value).toBase58() === value; }
  catch { return false; }
};
export type FinalizedFloor = Pick<V4SponsorPlacementQuote,
  "finalizedFloorSlot" | "finalizedFloorBlockHeight" | "finalizedFloorBlockhash">;
type FloorRpc = Pick<Connection, "getSlot" | "getBlocks" | "getBlock">;
const FINALIZED_FLOOR_LOOKBACK = 32;
const FINALIZED_FLOOR_STABILITY_LAG = 8;
/** A finalized context slot may be skipped. Check the produced block list and
 * the exact finalized header with both providers before using it as a floor. */
export async function pairedFinalizedFloor(providers: readonly [FloorRpc, FloorRpc],
  observedSlot: bigint, observedBlockHeight: bigint,
  minimumFinalizedContextSlot: bigint,
  requireBeforeObserved = true): Promise<FinalizedFloor> {
  const tips = await Promise.all(providers.map((rpc) => rpc.getSlot("finalized")));
  const [tipA, tipB] = tips.map((value) => Number(slot(value, "finalized tip")));
  if (Math.abs(tipA! - tipB!) > 2 ||
      BigInt(Math.min(tipA!, tipB!)) < minimumFinalizedContextSlot) {
    fail("finalized RPC tips disagree or precede program context");
  }
  // The provider tips may advance while the full quote is in flight. A floor
  // after the already-recorded processed observation cannot anchor its
  // absence proof, even if it is now finalized. Search no later than the
  // observed slot immediately before that fixed quote observation.
  const tip = Math.min(tipA!, tipB!, requireBeforeObserved
    ? Number(observedSlot - 1n) : Number.POSITIVE_INFINITY);
  if (!Number.isSafeInteger(tip) || tip < Number(minimumFinalizedContextSlot)) {
    fail("finalized floor cannot precede the observed processed tip");
  }
  // A finalized tip may be visible before its block header is. Use that tip
  // when both providers can prove it; fall back eight slots only when a
  // header is unavailable. Disagreement in available evidence still fails.
  let selected = -1;
  let a: Awaited<ReturnType<FloorRpc["getBlock"]>> = null;
  let b: Awaited<ReturnType<FloorRpc["getBlock"]>> = null;
  for (const end of [tip, tip - FINALIZED_FLOOR_STABILITY_LAG]) {
    if (end < Number(minimumFinalizedContextSlot)) break;
    const start = Math.max(0, end - FINALIZED_FLOOR_LOOKBACK + 1);
    const produced = await Promise.all(providers.map((rpc) =>
      rpc.getBlocks(start, end, "finalized")));
    if (!Array.isArray(produced[0]) || !Array.isArray(produced[1]) ||
        JSON.stringify(produced[0]) !== JSON.stringify(produced[1]) ||
        produced[0].length === 0 || produced[0].some((value, index) =>
          !Number.isSafeInteger(value) || value < start || value > end ||
          (index > 0 && value <= produced[0]![index - 1]!))) {
      fail("finalized produced-block lists disagree or are incomplete");
    }
    selected = produced[0].at(-1)!;
    if (BigInt(selected) < minimumFinalizedContextSlot) {
      fail("finalized produced block precedes reviewed program context");
    }
    [a, b] = await Promise.all(providers.map((rpc) => rpc.getBlock(selected, {
      commitment: "finalized", transactionDetails: "none", rewards: false,
      maxSupportedTransactionVersion: 0,
    })));
    if (a && b) break;
  }
  // The versioned web3.js response type omits blockHeight even though the
  // getBlock RPC header supplies it. Treat omission as missing evidence.
  const heightA: unknown = a && (a as unknown as { blockHeight?: unknown }).blockHeight;
  const heightB: unknown = b && (b as unknown as { blockHeight?: unknown }).blockHeight;
  if (!a || !b || typeof heightA !== "number" || !Number.isSafeInteger(heightA) ||
      heightA < 0 || heightA !== heightB ||
      a.blockhash !== b.blockhash || a.parentSlot !== b.parentSlot ||
      a.previousBlockhash !== b.previousBlockhash ||
      !Number.isSafeInteger(a.parentSlot) || a.parentSlot >= selected ||
      !canonicalBlockhash(a.blockhash) ||
      !canonicalBlockhash(a.previousBlockhash)) {
    fail("finalized block header is missing or RPCs disagree");
  }
  const floor = Object.freeze({ finalizedFloorSlot: BigInt(selected),
    finalizedFloorBlockHeight: BigInt(heightA as number),
    finalizedFloorBlockhash: a!.blockhash });
  if (requireBeforeObserved &&
      (floor.finalizedFloorSlot >= observedSlot ||
       floor.finalizedFloorBlockHeight >= observedBlockHeight)) {
    fail("finalized floor is not before the observed processed tip");
  }
  return floor;
}
function checked(info: RawAccount, program: PublicKey, name: string, size: number, bump: number): Buffer {
  const disc = createHash("sha256").update(`account:${name}`).digest().subarray(0, 8);
  if (!info || info.executable || !same(info.owner, program) || info.data.length !== size ||
      !Buffer.from(info.data).subarray(0, 8).equals(disc) || info.data[size - 1] !== bump) {
    fail(`${name} account identity or ABI differs`);
  }
  return Buffer.from(info!.data);
}
function sameAccount(a: RawAccount, b: RawAccount): boolean {
  if (a === null || b === null) return a === null && b === null;
  return a.lamports === b.lamports && a.executable === b.executable &&
    same(a.owner, b.owner) && Buffer.from(a.data).equals(Buffer.from(b.data));
}
function reviewProgram(program: RawAccount, data: RawAccount, dataPda: PublicKey,
  pin: string, observedSlot: bigint): void {
  if (!program || !program.executable || !same(program.owner, LOADER) ||
      program.data.length !== 36 || read32(program.data, 0) !== 2 ||
      !same(key(program.data, 4), dataPda) || !data || data.executable ||
      !same(data.owner, LOADER) || data.data.length <= 45 ||
      read32(data.data, 0) !== 3 || read64(data.data, 4) === 0n ||
      read64(data.data, 4) > observedSlot || hash(data.data) !== pin) {
    fail("full ProgramData or upgradeable-loader link differs from pin");
  }
}
async function pairedRent(rpcs: readonly [ReadRpc, ReadRpc], size: number): Promise<bigint> {
  const values = await Promise.all(rpcs.map((rpc) =>
    rpc.getMinimumBalanceForRentExemption(size, "processed")));
  const [a, b] = values.map((value) => lamports(value, `${size}-byte rent`));
  if (a !== b || a === undefined || a <= 0n) fail(`${size}-byte rent RPCs disagree`);
  return a;
}

/** Reads both RPCs independently. Account state from each RPC must agree
 * byte-for-byte; state-dependent reads within each RPC use one account batch.
 * A two-slot skew is allowed because RPC does not offer read-at-exact-slot. */
async function produceV4SponsorPlacementQuote(raw: Uint8Array,
  pins: V4SponsorPlacementPins, requested: V4SponsorPlacementExpected,
  review: V4QuoteReview, rpcs: readonly [ReadRpc, ReadRpc]): Promise<VerifiedV4PlacementQuote> {
  if (!Array.isArray(rpcs) || rpcs.length !== 2 || !rpcs[0] || !rpcs[1] ||
      rpcs[0] === rpcs[1]) {
    fail("two distinct configured RPC providers are required");
  }
  assertIndependentReferralRpc(rpcs[0].rpcEndpoint, rpcs[1].rpcEndpoint, "devnet");
  if (new URL(rpcs[0].rpcEndpoint).protocol !== "https:") {
    fail("both Devnet RPC providers must use HTTPS");
  }
  const providers = [rpcs[0], rpcs[1]] as const;
  if (pins.genesisHash !== DEVNET_GENESIS_HASH ||
      pins.programId.toBase58() !== DEVNET_PROGRAM_ID ||
      !(review.policyHash instanceof Uint8Array) || review.policyHash.length !== 32 ||
      review.policyHash.every((byte) => byte === 0) ||
      !(review.seedCommitment instanceof Uint8Array) || review.seedCommitment.length !== 32 ||
      review.seedCommitment.every((byte) => byte === 0) ||
      review.roundStartSlot <= 0n || review.roundEndSlot <= review.roundStartSlot ||
      review.roundEndSlot > U64) fail("review pins, policy, or round witness are invalid");
  const lead = review.minimumRemainingSlots ?? 3n;
  const heightLead = review.minimumRemainingBlockHeights ?? 20n;
  if (typeof lead !== "bigint" || typeof heightLead !== "bigint" ||
      lead < 3n || heightLead < 20n) fail("freshness policy is too weak");
  const inspected = inspectV4SponsorPlacement(raw, pins, requested);
  // Freeze every caller-supplied wager and identity field before the first RPC await.
  const expected = Object.freeze({
    owner: new PublicKey(inspected.owner), referrer: new PublicKey(inspected.referrer),
    delegate: new PublicKey(inspected.delegate), sponsor: new PublicKey(inspected.sponsor),
    roundId: requested.roundId, epochIndex: inspected.epochIndex,
    campaignIdHash: Buffer.from(requested.campaignIdHash),
    stake: inspected.stake, maxCashoutBps: inspected.maxCashoutBps,
  });
  const programDataHash = inspected.programDataSha256;
  const idlHash = inspected.idlSha256;
  const policyHash = Buffer.from(review.policyHash);
  const seedCommitment = Buffer.from(review.seedCommitment);
  const campaignHash = Buffer.from(expected.campaignIdHash);
  const roundStartSlot = review.roundStartSlot;
  const roundEndSlot = review.roundEndSlot;
  const program = new PublicKey(inspected.programId);
  const genesis = await Promise.all(providers.map((rpc) => rpc.getGenesisHash()));
  if (genesis.some((value) => value !== DEVNET_GENESIS_HASH)) fail("RPC genesis differs from canonical Devnet");
  const [programDataAddress] = PublicKey.findProgramAddressSync([program.toBuffer()], LOADER);
  const finalized = await Promise.all(providers.map((rpc) => rpc.getMultipleAccountsInfoAndContext(
    [program, programDataAddress], "finalized")));
  const finalSlots = finalized.map((response) => slot(response.context.slot, "finalized context"));
  finalized.forEach((response, index) => {
    if (response.value.length !== 2) fail("finalized program batch is incomplete");
    reviewProgram(response.value[0] ?? null, response.value[1] ?? null,
      programDataAddress, programDataHash, finalSlots[index]!);
  });
  if (!sameAccount(finalized[0].value[0] ?? null, finalized[1].value[0] ?? null) ||
      !sameAccount(finalized[0].value[1] ?? null, finalized[1].value[1] ?? null)) {
    fail("finalized deployment RPCs disagree");
  }
  const vaultAddress = pda(program, "vault")[0];
  const roundAddress = new PublicKey(inspected.round);
  const playAddress = pda(program, "play", expected.owner.toBuffer())[0];
  const sessionAddress = pda(program, "play_session", expected.owner.toBuffer())[0];
  const routerAddress = pda(program, "referral_router_v4", vaultAddress.toBuffer())[0];
  const escrowAddress = new PublicKey(inspected.escrow);
  const epochAddress = new PublicKey(inspected.epoch);
  const bindingAddress = pda(program, "referral_binding", expected.owner.toBuffer())[0];
  const ownerVolumeAddress = new PublicKey(inspected.ownerVolume);
  const playBetAddress = new PublicKey(inspected.playBet);
  const keys = [program, programDataAddress, vaultAddress, roundAddress, playAddress,
    sessionAddress, routerAddress, escrowAddress, epochAddress, bindingAddress,
    expected.referrer, ownerVolumeAddress, playBetAddress, expected.sponsor];
  const minimumFinal = Number(finalSlots[0]! > finalSlots[1]! ? finalSlots[0] : finalSlots[1]);
  const snapshots = await Promise.all(providers.map((rpc) => rpc.getMultipleAccountsInfoAndContext(
    keys, { commitment: "processed", minContextSlot: minimumFinal })));
  const slots = snapshots.map((response) => slot(response.context.slot, "processed context"));
  if (slots.some((value) => value < BigInt(minimumFinal)) ||
      (slots[0]! > slots[1]! ? slots[0]! - slots[1]! : slots[1]! - slots[0]!) > 2n ||
      snapshots.some((response) => response.value.length !== keys.length) ||
      keys.some((_, index) => !sameAccount(snapshots[0].value[index] ?? null,
        snapshots[1].value[index] ?? null))) fail("processed account batches disagree or have stale context");
  const observedAccountSlot = slots[0]! > slots[1]! ? slots[0]! : slots[1]!;
  const [, , vaultInfo, roundInfo, playInfo, sessionInfo,
    routerInfo, escrowInfo, epochInfo, bindingInfo, recipientInfo, volumeInfo,
    betInfo, sponsorInfo] = snapshots[0].value;
  snapshots.forEach((response, index) => reviewProgram(response.value[0] ?? null,
    response.value[1] ?? null, programDataAddress, programDataHash, slots[index]!));
  const vault = checked(vaultInfo ?? null, program, "Vault", 198, pda(program, "vault")[1]);
  const round = checked(roundInfo ?? null, program, "Round", 191,
    pda(program, "round", u64(expected.roundId, "round ID"))[1]);
  const play = checked(playInfo ?? null, program, "PlayAccount", 81,
    pda(program, "play", expected.owner.toBuffer())[1]);
  const session = checked(sessionInfo ?? null, program, "PlaySession", 106,
    pda(program, "play_session", expected.owner.toBuffer())[1]);
  const router = checked(routerInfo ?? null, program, "ReferralRouterV4", 73,
    pda(program, "referral_router_v4", vaultAddress.toBuffer())[1]);
  const escrow = checked(escrowInfo ?? null, program, "ReferralEscrowV4", 318,
    pda(program, "referral_escrow_v4", campaignHash)[1]);
  const epoch = checked(epochInfo ?? null, program, "ReferralEpochV4", 204,
    pda(program, "referral_epoch_v4", escrowAddress.toBuffer(), u64(expected.epochIndex, "epoch index"))[1]);
  const binding = checked(bindingInfo ?? null, program, "ReferralBinding", 81,
    pda(program, "referral_binding", expected.owner.toBuffer())[1]);
  if (betInfo) fail("PlayBetV4 PDA already exists");
  const [rent0, rentVault, rentEscrow, rentOwner, rentBet] = await Promise.all([
    pairedRent(providers, 0), pairedRent(providers, 198),
    pairedRent(providers, 318), pairedRent(providers, 202), pairedRent(providers, 298),
  ]);
  if (!same(key(vault, 8), key(escrow, 40)) ||
      !same(key(vault, 72), key(escrow, 72)) ||
      !same(key(router, 8), vaultAddress) || !same(key(router, 40), escrowAddress) ||
      !same(key(escrow, 8), vaultAddress) ||
      !Buffer.from(escrow.subarray(104, 136)).equals(campaignHash) ||
      !Buffer.from(escrow.subarray(136, 168)).equals(policyHash) ||
      !same(key(epoch, 8), escrowAddress) || read64(epoch, 40) !== expected.epochIndex ||
      !same(key(binding, 8), expected.owner) || !same(key(binding, 40), expected.referrer) ||
      !recipientInfo || recipientInfo.executable ||
      !same(recipientInfo.owner, SystemProgram.programId) || recipientInfo.data.length !== 0 ||
      lamports(recipientInfo.lamports, "referrer balance") < rent0) {
    fail("referral identity, policy, or recipient differs");
  }
  const startsAt = read64(escrow, 168);
  const epochLength = read64(escrow, 176);
  const epochEnd = read64(epoch, 48);
  const available = read64(escrow, 236);
  const maxAward = read64(escrow, 188);
  const gross = read128(epoch, 129);
  const obligations = available + read64(escrow, 244) + read64(escrow, 252) + read64(escrow, 260);
  const totalFunded = read64(escrow, 228);
  const volumeBps = read16(escrow, 184);
  if (escrow[316] !== 1 || read64(escrow, 300) === 0n ||
      read64(escrow, 300) > observedAccountSlot || read64(escrow, 308) !== 0n ||
      startsAt > observedAccountSlot || epochLength === 0n ||
      (observedAccountSlot - startsAt) / epochLength !== expected.epochIndex ||
      epochEnd !== startsAt + (expected.epochIndex + 1n) * epochLength - 1n ||
      epochEnd > U64 || epoch[202] !== 0 || read64(binding, 72) === 0n ||
      read64(binding, 72) >= observedAccountSlot || volumeBps === 0 || volumeBps > 10_000 ||
      maxAward === 0n || maxAward > read64(escrow, 196) ||
      totalFunded === 0n || totalFunded > read64(escrow, 196) ||
      obligations + read64(escrow, 268) + read64(escrow, 276) !== totalFunded ||
      lamports(escrowInfo!.lamports, "escrow balance") < rentEscrow + obligations ||
      read64(epoch, 145) !== min(gross, maxAward)) {
    fail("campaign or epoch is inactive, insolvent, or inconsistent");
  }
  const maxOwners = read64(escrow, 220);
  if (maxOwners === 0n || maxOwners > 1_024n || read64(epoch, 96) > maxOwners) {
    fail("campaign owner limit is invalid");
  }
  if (volumeInfo) {
    const volume = checked(volumeInfo, program, "OwnerEpochVolumeV4", 202,
      pda(program, "referral_owner_epoch_v4", escrowAddress.toBuffer(),
        u64(expected.epochIndex, "epoch index"), expected.owner.toBuffer())[1]);
    if (!same(key(volume, 8), escrowAddress) || !same(key(volume, 40), epochAddress) ||
        !same(key(volume, 72), expected.owner) || !same(key(volume, 104), expected.referrer) ||
        volume[200] !== 0 || read64(epoch, 96) === 0n ||
        read128(volume, 136) + read128(volume, 152) + expected.stake > U64 ||
        read64(volume, 184) === U64) fail("owner epoch volume is ineligible");
  } else if (read64(epoch, 96) >= maxOwners) fail("epoch owner cohort is full");
  const reserve = (expected.stake * BigInt(volumeBps) + 9_999n) / 10_000n;
  const newGross = gross + reserve;
  const lock = min(newGross, maxAward) - min(gross, maxAward);
  if (newGross > U128 || lock > available || read64(escrow, 284) === U64 ||
      read64(epoch, 56) === U64 || read128(epoch, 64) + read128(epoch, 80) + expected.stake > U64 ||
      read64(epoch, 96) + (volumeInfo ? 0n : 1n) > maxOwners) {
    fail("referral budget or volume headroom is insufficient");
  }
  if (!same(key(round, 8), vaultAddress) || read64(round, 40) !== expected.roundId ||
      read64(round, 48) !== roundStartSlot || read64(round, 56) !== roundEndSlot ||
      !round.subarray(64, 96).equals(seedCommitment) ||
      round[189] !== 0 || vault[194] !== 1 || vault[195] !== 0 ||
      read64(vault, 144) !== expected.roundId || read64(round, 180) >= 4_096n ||
      expected.maxCashoutBps > Number(min(1_000_000n,
        10_000n + 100n * (roundEndSlot - roundStartSlot) +
        3n * (roundEndSlot - roundStartSlot) ** 2n))) {
    fail("round is not open or wager cap exceeds its curve");
  }
  const payout = expected.stake * BigInt(expected.maxCashoutBps) / 10_000n;
  const unsettled = read64(vault, 160) + expected.stake;
  const reserved = read64(vault, 168) + payout;
  const nav = lamports(vaultInfo!.lamports, "vault balance") - rentVault -
    read64(vault, 160) - read64(vault, 184) - read64(vault, 176);
  if (nav < 0n || unsettled > U64 || reserved > U64 ||
      read64(round, 164) + expected.stake > U64 ||
      read64(round, 172) + payout > U64 || reserved < unsettled ||
      reserved > read64(vault, 176) ||
      reserved - unsettled > nav * 9_000n / 10_000n) {
    fail("vault risk or operator bond cannot support this wager");
  }
  if (!same(key(play, 8), expected.owner) || read64(play, 40) < expected.stake ||
      !same(key(session, 8), expected.owner) || !same(key(session, 40), expected.delegate) ||
      session[104] !== 1 || read64(session, 72) < roundEndSlot ||
      read64(session, 80) < expected.stake ||
      read64(session, 96) + expected.stake > read64(session, 88)) {
    fail("Play Balance or delegated session is not eligible");
  }
  const message = Message.from(inspected.message);
  const [feeA, feeB] = await Promise.all(providers.map((rpc) => rpc.getFeeForMessage(message, "processed")));
  const feeSlotA = slot(feeA.context.slot, "fee context");
  const feeSlotB = slot(feeB.context.slot, "fee context");
  if (feeSlotA < slots[0]! || feeSlotB < slots[1]! || feeA.value === null ||
      feeB.value === null || feeA.value !== feeB.value) fail("exact-message fee RPCs disagree");
  const fee = lamports(feeA.value!, "network fee");
  if (fee === 0n || fee > inspected.maximumFeeLamports) fail("network fee exceeds inspected cap");
  const [blockA, blockB] = await Promise.all(providers.map((rpc) =>
    rpc.getLatestBlockhashAndContext({ commitment: "processed", minContextSlot: minimumFinal })));
  const blockSlotA = slot(blockA.context.slot, "blockhash context");
  const blockSlotB = slot(blockB.context.slot, "blockhash context");
  if (blockSlotA < slots[0]! || blockSlotB < slots[1]! ||
      blockA.value.blockhash !== inspected.recentBlockhash ||
      blockB.value.blockhash !== inspected.recentBlockhash ||
      blockA.value.lastValidBlockHeight !== blockB.value.lastValidBlockHeight) {
    fail("message blockhash is not both RPCs' current blockhash");
  }
  const validity = await Promise.all(providers.map((rpc) => rpc.isBlockhashValid(
    inspected.recentBlockhash, { commitment: "processed", minContextSlot: minimumFinal })));
  const validitySlots = validity.map((value) => slot(value.context.slot, "blockhash validity context"));
  if (validity.some((value, index) => !value.value ||
      validitySlots[index]! < slots[index]!)) {
    fail("message blockhash validity is not confirmed by both RPCs");
  }
  const [slotA, slotB, heightA, heightB] = await Promise.all([
    providers[0].getSlot("processed"), providers[1].getSlot("processed"),
    providers[0].getBlockHeight("processed"), providers[1].getBlockHeight("processed"),
  ]);
  const currentSlots = [slot(slotA, "current slot"), slot(slotB, "current slot")];
  const currentHeights = [slot(heightA, "current block height"), slot(heightB, "current block height")];
  if (currentSlots[0]! < slots[0]! || currentSlots[1]! < slots[1]! ||
      currentSlots[0]! < feeSlotA || currentSlots[1]! < feeSlotB ||
      currentSlots[0]! < blockSlotA || currentSlots[1]! < blockSlotB ||
      currentSlots[0]! < validitySlots[0]! || currentSlots[1]! < validitySlots[1]! ||
      currentSlots[0]! > currentSlots[1]! + 2n ||
      currentSlots[1]! > currentSlots[0]! + 2n ||
      currentHeights[0]! > currentHeights[1]! + 2n ||
      currentHeights[1]! > currentHeights[0]! + 2n) {
    fail("RPC tip is stale or disagrees");
  }
  const observedSlot = currentSlots[0]! > currentSlots[1]! ? currentSlots[0]! : currentSlots[1]!;
  const observedBlockHeight = currentHeights[0]! > currentHeights[1]! ? currentHeights[0]! : currentHeights[1]!;
  const lastValidBlockHeight = slot(blockA.value.lastValidBlockHeight, "last valid block height");
  if (observedSlot + lead >= min(roundStartSlot, epochEnd + 1n) ||
      observedSlot > read64(session, 72) || read64(binding, 72) >= observedSlot ||
      observedBlockHeight + heightLead >= lastValidBlockHeight) {
    fail("placement or blockhash is too near its cutoff");
  }
  const finalizedFloor = await pairedFinalizedFloor(providers,
    observedSlot, observedBlockHeight,
    finalSlots[0]! > finalSlots[1]! ? finalSlots[0]! : finalSlots[1]!);
  // Finalized floor reads can consume the remaining lead. Fresh processed
  // evidence must still support reservation before any sponsor signature.
  const [finalSlotA, finalSlotB, finalHeightA, finalHeightB] = await Promise.all([
    providers[0].getSlot("processed"), providers[1].getSlot("processed"),
    providers[0].getBlockHeight("processed"), providers[1].getBlockHeight("processed"),
  ]);
  const finalTips = [slot(finalSlotA, "post-floor slot"), slot(finalSlotB, "post-floor slot")];
  const finalHeights = [slot(finalHeightA, "post-floor height"), slot(finalHeightB, "post-floor height")];
  if (finalTips.some((value, index) => value < currentSlots[index]!) ||
      finalHeights.some((value, index) => value < currentHeights[index]!) ||
      finalTips[0]! > finalTips[1]! + 2n || finalTips[1]! > finalTips[0]! + 2n ||
      finalHeights[0]! > finalHeights[1]! + 2n || finalHeights[1]! > finalHeights[0]! + 2n) {
    fail("post-floor RPC tip is stale or disagrees");
  }
  const finalSlot = finalTips[0]! > finalTips[1]! ? finalTips[0]! : finalTips[1]!;
  const finalHeight = finalHeights[0]! > finalHeights[1]! ? finalHeights[0]! : finalHeights[1]!;
  if (finalSlot + lead >= min(roundStartSlot, epochEnd + 1n) ||
      finalSlot > read64(session, 72) || finalHeight + heightLead >= lastValidBlockHeight) {
    fail("placement or blockhash cutoff advanced during the finalized floor proof");
  }
  const finalValidity = await Promise.all(providers.map((rpc) => rpc.isBlockhashValid(
    inspected.recentBlockhash, { commitment: "processed", minContextSlot: Number(finalSlot) })));
  const finalValiditySlots = finalValidity.map((value) =>
    slot(value.context.slot, "post-floor blockhash validity context"));
  if (finalValidity.some((value, index) => !value.value || finalValiditySlots[index]! < finalSlot)) {
    fail("signed blockhash expired or validity is stale during the finalized floor proof");
  }
  const verifiedSlot = finalValiditySlots[0]! > finalValiditySlots[1]!
    ? finalValiditySlots[0]! : finalValiditySlots[1]!;
  if (verifiedSlot + lead >= min(roundStartSlot, epochEnd + 1n) ||
      verifiedSlot > read64(session, 72)) {
    fail("post-floor validity reached the placement cutoff");
  }
  const sponsorBalance = sponsorInfo && !sponsorInfo.executable &&
    same(sponsorInfo.owner, SystemProgram.programId) && sponsorInfo.data.length === 0
    ? lamports(sponsorInfo.lamports, "sponsor balance") : fail("sponsor is not a System wallet");
  const firstOwner = !volumeInfo;
  if (sponsorBalance < rentBet + (firstOwner ? rentOwner : 0n) + fee) {
    fail("sponsor balance cannot pay the exact fee and rents");
  }
  const quote: V4SponsorPlacementQuote = Object.freeze({
    genesisHash: DEVNET_GENESIS_HASH, programDataSha256: programDataHash,
    idlSha256: idlHash, observedBlockhash: inspected.recentBlockhash,
    observedSlot: verifiedSlot, observedBlockHeight: finalHeight,
    lastValidBlockHeight, ...finalizedFloor,
    observedSponsorBalanceLamports: sponsorBalance, quotedNetworkFeeLamports: fee,
    firstOwnerInEpoch: firstOwner, ownerRentLamports: firstOwner ? rentOwner : 0n,
    playBetRentLamports: rentBet, round: inspected.round, escrow: inspected.escrow,
    epoch: inspected.epoch, ownerVolume: inspected.ownerVolume, playBet: inspected.playBet,
    owner: inspected.owner, referrer: inspected.referrer, delegate: inspected.delegate,
  });
  const result = Object.freeze({ inspected, quote });
  certified.add(result);
  return result;
}

/** Do not surface provider exceptions: a private RPC URL may appear in an
 * upstream transport error. All provider failures simply deny sponsorship. */
export async function quoteV4SponsorPlacement(raw: Uint8Array,
  pins: V4SponsorPlacementPins, expected: V4SponsorPlacementExpected,
  review: V4QuoteReview, rpcs: readonly [ReadRpc, ReadRpc]): Promise<VerifiedV4PlacementQuote> {
  try { return await produceV4SponsorPlacementQuote(raw, pins, expected, review, rpcs); }
  catch (error) {
    if (error instanceof V4DualRpcQuoteError) throw error;
    if (error instanceof Error &&
        /^(?:independent referral RPC URL is invalid|referral audit RPC must use an independent endpoint)$/.test(error.message)) {
      fail("independent endpoint policy failed");
    }
    return fail("RPC evidence is unavailable");
  }
}

/** The future signing path should call this rather than accepting an arbitrary
 * object shaped like V4SponsorPlacementQuote from a browser or another process. */
export function reserveVerifiedV4SponsorPlacement(ledger: V4SponsorLedger,
  verified: VerifiedV4PlacementQuote, nowMs = Date.now()): V4SponsorAdmission {
  if (!certified.has(verified)) fail("quote was not produced by both reviewed RPCs");
  return reserveInspectedV4SponsorPlacement(ledger, verified.inspected, verified.quote, nowMs);
}
