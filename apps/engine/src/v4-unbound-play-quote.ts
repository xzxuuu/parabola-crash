import { createHash } from "node:crypto";
import { Message, PublicKey, SystemProgram,
  type AccountInfo, type Connection } from "@solana/web3.js";
import { DEVNET_GENESIS_HASH, DEVNET_PROGRAM_ID } from "./cluster.ts";
import { assertIndependentReferralRpc } from "./referral-campaign-chain.ts";
import { pairedFinalizedFloor, V4DualRpcQuoteError, type FinalizedFloor }
  from "./referral-v4-dual-rpc-quote.ts";
import type { V4SponsorPlacementPins }
  from "./referral-v4-sponsor-gateway.ts";
import { inspectV4UnboundPlacement,
  type InspectedV4UnboundPlacement,
  type V4UnboundPlacementExpected }
  from "./v4-unbound-play-placement.ts";

type Rpc = Pick<Connection, "rpcEndpoint" | "getGenesisHash" |
  "getMultipleAccountsInfoAndContext" | "getMinimumBalanceForRentExemption" |
  "getLatestBlockhashAndContext" | "isBlockhashValid" |
  "getFeeForMessage" | "getSlot" | "getBlockHeight" | "getBlocks" | "getBlock">;
type Account = AccountInfo<Buffer> | null;
export type V4UnboundQuoteReview = Readonly<{
  roundStartSlot: bigint; roundEndSlot: bigint;
  seedCommitment: Uint8Array;
  minimumRemainingSlots?: bigint;
  minimumRemainingBlockHeights?: bigint;
}>;
export type VerifiedV4UnboundQuote = Readonly<{
  inspected: InspectedV4UnboundPlacement;
  messageSha256: string;
  observedSlot: bigint; observedBlockHeight: bigint;
  lastValidBlockHeight: bigint;
  finalizedFloor: FinalizedFloor;
  quotedNetworkFeeLamports: bigint;
  playBetRentLamports: bigint;
  observedSponsorBalanceLamports: bigint;
}>;

const LOADER = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
const U64 = (1n << 64n) - 1n;
const certified = new WeakSet<VerifiedV4UnboundQuote>();
const sha256 = (data: Uint8Array) =>
  createHash("sha256").update(data).digest("hex");
const fail = (reason: string): never => {
  throw new Error(`V4 unbound dual-RPC quote: ${reason}`);
};
async function evidence<T>(stage: string, pending: Promise<T>): Promise<T> {
  try { return await pending; }
  catch { return fail(`provider evidence is unavailable at ${stage}`); }
}
const pda = (program: PublicKey, seed: string, ...parts: Uint8Array[]) =>
  PublicKey.findProgramAddressSync([Buffer.from(seed), ...parts], program);
const u64 = (data: Uint8Array, at: number) =>
  Buffer.from(data).readBigUInt64LE(at);
const key = (data: Uint8Array, at: number) =>
  new PublicKey(data.slice(at, at + 32));
function amount(value: number, name: string): bigint {
  if (!Number.isSafeInteger(value) || value < 0) fail(`${name} is invalid`);
  return BigInt(value);
}
function sameAccount(a: Account, b: Account): boolean {
  if (!a || !b) return a === null && b === null;
  return a.lamports === b.lamports && a.executable === b.executable &&
    a.owner.equals(b.owner) && Buffer.from(a.data).equals(Buffer.from(b.data));
}
function checked(info: Account, program: PublicKey, name: string,
  length: number, bump: number): Buffer {
  const disc = createHash("sha256").update(`account:${name}`)
    .digest().subarray(0, 8);
  if (!info || info.executable || !info.owner.equals(program) ||
      info.data.length !== length || info.data[length - 1] !== bump ||
      !Buffer.from(info.data).subarray(0, 8).equals(disc)) {
    fail(`${name} account differs from the reviewed ABI`);
  }
  return Buffer.from(info!.data);
}
function checkProgram(executable: Account, data: Account,
  dataAddress: PublicKey, hash: string, atSlot: bigint) {
  if (!executable || !executable.executable ||
      !executable.owner.equals(LOADER) || executable.data.length !== 36 ||
      Buffer.from(executable.data).readUInt32LE(0) !== 2 ||
      !key(executable.data, 4).equals(dataAddress) ||
      !data || data.executable || !data.owner.equals(LOADER) ||
      data.data.length <= 45 || Buffer.from(data.data).readUInt32LE(0) !== 3 ||
      u64(data.data, 4) > atSlot || sha256(data.data) !== hash) {
    fail("full deployed ProgramData differs from the V4 pin");
  }
}
function maxCurve(elapsed: bigint): bigint {
  const value = 10_000n + 100n * elapsed + 3n * elapsed * elapsed;
  return value > 1_000_000n ? 1_000_000n : value;
}

async function produce(raw: Uint8Array, pins: V4SponsorPlacementPins,
  expected: V4UnboundPlacementExpected, review: V4UnboundQuoteReview,
  providers: readonly [Rpc, Rpc]): Promise<VerifiedV4UnboundQuote> {
  if (!Array.isArray(providers) || providers.length !== 2 ||
      !providers[0] || !providers[1] || providers[0] === providers[1]) {
    fail("two distinct providers are required");
  }
  assertIndependentReferralRpc(providers[0].rpcEndpoint,
    providers[1].rpcEndpoint, "devnet");
  if (new URL(providers[0].rpcEndpoint).protocol !== "https:" ||
      new URL(providers[1].rpcEndpoint).protocol !== "https:" ||
      pins.genesisHash !== DEVNET_GENESIS_HASH ||
      pins.programId.toBase58() !== DEVNET_PROGRAM_ID) {
    fail("independent HTTPS Devnet providers and V4 pins are required");
  }
  const lead = review.minimumRemainingSlots ?? 3n;
  const heightLead = review.minimumRemainingBlockHeights ?? 20n;
  if (!(review.seedCommitment instanceof Uint8Array) ||
      review.seedCommitment.length !== 32 ||
      review.seedCommitment.every((byte) => byte === 0) ||
      typeof review.roundStartSlot !== "bigint" ||
      typeof review.roundEndSlot !== "bigint" ||
      review.roundStartSlot <= 0n || review.roundEndSlot > U64 ||
      review.roundEndSlot <= review.roundStartSlot ||
      typeof lead !== "bigint" || lead < 3n ||
      typeof heightLead !== "bigint" || heightLead < 20n) {
    fail("round witness or freshness policy is invalid");
  }
  const inspected = inspectV4UnboundPlacement(raw, pins, expected);
  // No caller-owned byte buffer is referenced across an RPC await.
  const message = Buffer.from(inspected.message);
  const messageSha256 = sha256(message);
  const seedCommitment = Buffer.from(review.seedCommitment);
  const roundStart = review.roundStartSlot;
  const roundEnd = review.roundEndSlot;
  const roundId = expected.roundId;
  const maxCashoutBps = inspected.maxCashoutBps;
  const program = new PublicKey(inspected.programId);
  const owner = new PublicKey(inspected.owner);
  const delegate = new PublicKey(inspected.delegate);
  const sponsor = new PublicKey(inspected.sponsor);
  const genesis = await evidence("genesis", Promise.all(providers.map((rpc) =>
    rpc.getGenesisHash())));
  if (genesis.some((value) => value !== DEVNET_GENESIS_HASH)) {
    fail("provider genesis differs from Devnet");
  }
  const [programData] = PublicKey.findProgramAddressSync(
    [program.toBytes()], LOADER);
  const finalized = await evidence("finalized deployment", Promise.all(providers.map((rpc) =>
    rpc.getMultipleAccountsInfoAndContext([program, programData],
      "finalized"))));
  const finalSlots = finalized.map((value) =>
    amount(value.context.slot, "finalized context"));
  finalized.forEach((value, index) => {
    if (value.value.length !== 2) fail("finalized deployment batch is incomplete");
    checkProgram(value.value[0] ?? null, value.value[1] ?? null,
      programData, inspected.programDataSha256, finalSlots[index]!);
  });
  if (!sameAccount(finalized[0].value[0] ?? null, finalized[1].value[0] ?? null) ||
      !sameAccount(finalized[0].value[1] ?? null, finalized[1].value[1] ?? null)) {
    fail("finalized deployment providers disagree");
  }
  const roundSeed = Buffer.alloc(8);
  roundSeed.writeBigUInt64LE(roundId);
  const [vaultAddress, vaultBump] = pda(program, "vault");
  const [roundAddress, roundBump] = pda(program, "round", roundSeed);
  const [playAddress, playBump] = pda(program, "play", owner.toBytes());
  const [sessionAddress, sessionBump] = pda(program, "play_session", owner.toBytes());
  const [playBetAddress] = pda(program, "play_bet",
    roundAddress.toBytes(), owner.toBytes());
  const [bindingAddress] = pda(program, "referral_binding", owner.toBytes());
  // The full binary was verified above at finalized on both providers.
  // Re-fetching its 1.3 MB account with the changing wager accounts makes
  // the processed snapshot too slow to admit a live round. Keep the loader
  // pointer in the fast batch and compare it to the finalized pin.
  const keys = [program, vaultAddress, roundAddress,
    playAddress, sessionAddress, playBetAddress, bindingAddress, sponsor];
  const minFinal = finalSlots[0]! > finalSlots[1]!
    ? finalSlots[0]! : finalSlots[1]!;
  let snapshots: Awaited<ReturnType<Rpc["getMultipleAccountsInfoAndContext"]>>[] = [];
  let coherent = false;
  let snapshotFloor = Number(minFinal);
  // Independent processed nodes can be a slot apart while an operator opens
  // a round. Retry a small, exact account batch; never merge differing banks.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    snapshots = await evidence("processed accounts", Promise.all(providers.map((rpc) =>
      rpc.getMultipleAccountsInfoAndContext(keys, {
        commitment: "processed", minContextSlot: snapshotFloor }))));
    const slots = snapshots.map((value) =>
      amount(value.context.slot, "processed context"));
    coherent = snapshots.every((value) => value.value.length === keys.length) &&
      slots.every((value) => value >= minFinal) &&
      (slots[0]! > slots[1]! ? slots[0]! - slots[1]! : slots[1]! - slots[0]!) <= 2n &&
      keys.every((_, index) => sameAccount(
        snapshots[0]!.value[index] ?? null, snapshots[1]!.value[index] ?? null));
    if (coherent) break;
    snapshotFloor = Number(slots[0]! > slots[1]! ? slots[0] : slots[1]);
  }
  const snapshotsSlots = snapshots.map((value) =>
    amount(value.context.slot, "processed context"));
  if (!coherent) {
    fail("processed provider snapshots disagree or are stale");
  }
  snapshots.forEach((value) => {
    if (!sameAccount(value.value[0] ?? null, finalized[0].value[0] ?? null)) {
      fail("processed Program loader pointer differs from finalized pin");
    }
  });
  const [, vaultInfo, roundInfo, playInfo, sessionInfo,
    betInfo, bindingInfo, sponsorInfo] = snapshots[0].value;
  const vault = checked(vaultInfo ?? null, program, "Vault", 198,
    vaultBump);
  const round = checked(roundInfo ?? null, program, "Round", 191,
    roundBump);
  const play = checked(playInfo ?? null, program, "PlayAccount", 81,
    playBump);
  const session = checked(sessionInfo ?? null, program, "PlaySession", 106,
    sessionBump);
  if (betInfo || bindingInfo) {
    fail("PlayBet exists or the wallet already has a referral binding");
  }
  const rentValues = await evidence("rent", Promise.all(providers.flatMap((rpc) => [
    rpc.getMinimumBalanceForRentExemption(198, "processed"),
    rpc.getMinimumBalanceForRentExemption(186, "processed"),
  ])));
  const rentVault = amount(rentValues[0]!, "vault rent");
  const rentBet = amount(rentValues[1]!, "PlayBet rent");
  if (rentVault !== amount(rentValues[2]!, "vault rent") ||
      rentBet !== amount(rentValues[3]!, "PlayBet rent") ||
      rentVault === 0n || rentBet === 0n) {
    fail("rent providers disagree");
  }
  const accountSlot = snapshotsSlots[0]! > snapshotsSlots[1]!
    ? snapshotsSlots[0]! : snapshotsSlots[1]!;
  if (!key(round, 8).equals(vaultAddress) ||
      u64(round, 40) !== roundId ||
      u64(round, 48) !== roundStart || u64(round, 56) !== roundEnd ||
      !round.subarray(64, 96).equals(seedCommitment) ||
      round[189] !== 0 || u64(round, 180) >= 4_096n ||
      vault[194] !== 1 || vault[195] !== 0 ||
      u64(vault, 144) !== roundId ||
      accountSlot >= roundStart ||
      BigInt(maxCashoutBps) > maxCurve(roundEnd - roundStart)) {
    fail("round is not open or exceeds the curve");
  }
  const payout = inspected.stake * BigInt(inspected.maxCashoutBps) / 10_000n;
  const unsettled = u64(vault, 160) + inspected.stake;
  const reserved = u64(vault, 168) + payout;
  const nav = amount(vaultInfo!.lamports, "vault balance") -
    rentVault - u64(vault, 160) - u64(vault, 184) - u64(vault, 176);
  if (nav < 0n || unsettled > U64 || reserved > U64 ||
      u64(round, 164) + inspected.stake > U64 ||
      u64(round, 172) + payout > U64 || reserved < unsettled ||
      reserved > u64(vault, 176) ||
      reserved - unsettled > nav * 9_000n / 10_000n) {
    fail("vault risk or bond cannot cover the wager");
  }
  if (!key(play, 8).equals(owner) || u64(play, 40) < inspected.stake ||
      !key(session, 8).equals(owner) ||
      !key(session, 40).equals(delegate) || session[104] !== 1 ||
      u64(session, 72) < roundEnd ||
      u64(session, 80) < inspected.stake ||
      u64(session, 96) + inspected.stake > u64(session, 88)) {
    fail("Play Balance or session cannot authorize the wager");
  }
  const fees = await evidence("message fee", Promise.all(providers.map((rpc) =>
    rpc.getFeeForMessage(Message.from(message), "processed"))));
  const feeSlots = fees.map((value) => amount(value.context.slot,
    "fee context"));
  if (fees.some((value, index) => value.value === null ||
      feeSlots[index]! < snapshotsSlots[index]!) ||
      fees[0].value !== fees[1].value) {
    fail("exact-message fee providers disagree");
  }
  const fee = amount(fees[0].value!, "network fee");
  if (fee === 0n || fee > inspected.maximumFeeLamports) {
    fail("network fee exceeds the inspected cap");
  }
  const blockhashes = await evidence("latest blockhash", Promise.all(providers.map((rpc) =>
    rpc.getLatestBlockhashAndContext({ commitment: "processed",
      minContextSlot: Number(minFinal) }))));
  const blockSlots = blockhashes.map((value) =>
    amount(value.context.slot, "blockhash context"));
  if (blockhashes.some((value, index) =>
      blockSlots[index]! < snapshotsSlots[index]! ||
      !Number.isSafeInteger(value.value.lastValidBlockHeight) ||
      value.value.lastValidBlockHeight <= 0)) {
    fail("latest blockhash context is stale or invalid");
  }
  const validity = await evidence("signed blockhash validity", Promise.all(providers.map((rpc) =>
    rpc.isBlockhashValid(inspected.recentBlockhash, {
      commitment: "processed", minContextSlot: Number(minFinal) }))));
  const validitySlots = validity.map((value) =>
    amount(value.context.slot, "blockhash validity context"));
  if (validity.some((value, index) => !value.value ||
      validitySlots[index]! < snapshotsSlots[index]!)) {
    fail("blockhash validity providers disagree");
  }
  const [slotA, slotB, heightA, heightB] = await evidence("processed tip", Promise.all([
    providers[0].getSlot("processed"), providers[1].getSlot("processed"),
    providers[0].getBlockHeight("processed"),
    providers[1].getBlockHeight("processed"),
  ]));
  const currentSlots = [amount(slotA, "current slot"),
    amount(slotB, "current slot")];
  const currentHeights = [amount(heightA, "current block height"),
    amount(heightB, "current block height")];
  if (currentSlots.some((value, index) =>
      value < snapshotsSlots[index]! || value < feeSlots[index]! ||
      value < blockSlots[index]! || value < validitySlots[index]!) ||
      (currentSlots[0]! > currentSlots[1]!
        ? currentSlots[0]! - currentSlots[1]!
        : currentSlots[1]! - currentSlots[0]!) > 2n ||
      (currentHeights[0]! > currentHeights[1]!
        ? currentHeights[0]! - currentHeights[1]!
        : currentHeights[1]! - currentHeights[0]!) > 2n) {
    fail("provider tip is stale or disagrees");
  }
  const observedSlot = currentSlots[0]! > currentSlots[1]!
    ? currentSlots[0]! : currentSlots[1]!;
  const observedBlockHeight = currentHeights[0]! > currentHeights[1]!
    ? currentHeights[0]! : currentHeights[1]!;
  // Independent processed RPCs need not have the same *latest* hash. Both
  // verified the signed hash as valid above. Their newer hashes provide a
  // conservative expiry upper bound for the journal's absence proof: using
  // the greater height delays recovery, never permits an early retry.
  const lastValidBlockHeight = amount(Math.max(
    blockhashes[0].value.lastValidBlockHeight,
    blockhashes[1].value.lastValidBlockHeight), "last valid block height");
  if (observedSlot + lead >= roundStart ||
      observedSlot > u64(session, 72) ||
      observedBlockHeight + heightLead >= lastValidBlockHeight) {
    fail("wager or blockhash is too near its cutoff");
  }
  let finalizedFloor: FinalizedFloor | null = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      finalizedFloor = await pairedFinalizedFloor(providers,
        observedSlot, observedBlockHeight, minFinal);
      break;
    } catch (error) {
      if (attempt === 2) fail(error instanceof V4DualRpcQuoteError &&
          error.message.length < 180
        ? `finalized floor: ${error.message}`
        : "provider evidence is unavailable at finalized floor");
      await new Promise((resolve) => setTimeout(resolve, 250 * (attempt + 1)));
    }
  }
  // The finalized header proof can consume the remaining placement or
  // blockhash margin. Recheck fresh tips before certifying a signable quote;
  // rejection here leaves no reservation or sponsor signature to reconcile.
  const [finalSlotA, finalSlotB, finalHeightA, finalHeightB] =
    await evidence("post-floor processed tip", Promise.all([
      providers[0].getSlot("processed"), providers[1].getSlot("processed"),
      providers[0].getBlockHeight("processed"),
      providers[1].getBlockHeight("processed"),
    ]));
  const finalSlotsNow = [amount(finalSlotA, "post-floor slot"),
    amount(finalSlotB, "post-floor slot")];
  const finalHeights = [amount(finalHeightA, "post-floor block height"),
    amount(finalHeightB, "post-floor block height")];
  if (finalSlotsNow.some((value, index) => value < currentSlots[index]!) ||
      finalHeights.some((value, index) => value < currentHeights[index]!) ||
      (finalSlotsNow[0]! > finalSlotsNow[1]!
        ? finalSlotsNow[0]! - finalSlotsNow[1]!
        : finalSlotsNow[1]! - finalSlotsNow[0]!) > 2n ||
      (finalHeights[0]! > finalHeights[1]!
        ? finalHeights[0]! - finalHeights[1]!
        : finalHeights[1]! - finalHeights[0]!) > 2n) {
    fail("post-floor provider tip is stale or disagrees");
  }
  const finalSlot = finalSlotsNow[0]! > finalSlotsNow[1]!
    ? finalSlotsNow[0]! : finalSlotsNow[1]!;
  const finalHeight = finalHeights[0]! > finalHeights[1]!
    ? finalHeights[0]! : finalHeights[1]!;
  if (finalSlot + lead >= roundStart || finalSlot > u64(session, 72) ||
      finalHeight + heightLead >= lastValidBlockHeight) {
    fail("wager or blockhash cutoff advanced during the finalized floor proof");
  }
  const finalValidity = await evidence("post-floor signed blockhash validity",
    Promise.all(providers.map((rpc) =>
      rpc.isBlockhashValid(inspected.recentBlockhash, {
        commitment: "processed", minContextSlot: Number(finalSlot),
      }))));
  const finalValiditySlots = finalValidity.map((value) =>
    amount(value.context.slot, "post-floor blockhash validity context"));
  if (finalValidity.some((value, index) => !value.value ||
      finalValiditySlots[index]! < finalSlot)) {
    fail("signed blockhash expired or validity is stale during the finalized floor proof");
  }
  // A valid hash response can itself arrive from a later bank. Its context
  // must still leave the required wagering lead before any reservation.
  const verifiedSlot = finalValiditySlots[0]! > finalValiditySlots[1]!
    ? finalValiditySlots[0]! : finalValiditySlots[1]!;
  if (verifiedSlot + lead >= roundStart || verifiedSlot > u64(session, 72)) {
    fail("post-floor validity reached the wager cutoff");
  }
  if (!sponsorInfo || sponsorInfo.executable ||
      !sponsorInfo.owner.equals(SystemProgram.programId) ||
      sponsorInfo.data.length !== 0) {
    fail("sponsor is not a System wallet");
  }
  const sponsorBalance = amount(sponsorInfo!.lamports, "sponsor balance");
  if (sponsorBalance < rentBet + fee) {
    fail("sponsor cannot cover rent and network fee");
  }
  const result: VerifiedV4UnboundQuote = Object.freeze({
    inspected: Object.freeze({ ...inspected, message }), messageSha256,
    observedSlot: verifiedSlot, observedBlockHeight: finalHeight, lastValidBlockHeight,
    finalizedFloor: finalizedFloor!, quotedNetworkFeeLamports: fee,
    playBetRentLamports: rentBet,
    observedSponsorBalanceLamports: sponsorBalance,
  });
  certified.add(result);
  return result;
}

/** RPC errors can contain private endpoint credentials; only safe admission
 * failures cross this boundary. The quote has no signing or send capability. */
export async function quoteV4UnboundPlacement(raw: Uint8Array,
  pins: V4SponsorPlacementPins, expected: V4UnboundPlacementExpected,
  review: V4UnboundQuoteReview,
  providers: readonly [Rpc, Rpc]): Promise<VerifiedV4UnboundQuote> {
  try { return await produce(raw, pins, expected, review, providers); }
  catch (error) {
    if (error instanceof Error &&
        error.message.startsWith("V4 unbound dual-RPC quote:")) throw error;
    return fail("provider evidence is unavailable");
  }
}

/** Future journal admission must reject a structurally forged or mutated
 * quote; the verified result is scoped to this process and exact message. */
export function assertVerifiedV4UnboundQuote(
  quote: VerifiedV4UnboundQuote): void {
  if (!certified.has(quote) ||
      sha256(quote.inspected.message) !== quote.messageSha256) {
    fail("quote did not come from reviewed dual-provider evidence");
  }
}
