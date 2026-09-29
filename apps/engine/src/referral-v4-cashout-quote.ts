import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";
import { Message, PublicKey, SystemProgram, type AccountInfo,
  type Connection } from "@solana/web3.js";
import { DEVNET_GENESIS_HASH, DEVNET_PROGRAM_ID } from "./cluster.ts";
import { assertIndependentReferralRpc } from "./referral-campaign-chain.ts";
import { pairedFinalizedFloor } from "./referral-v4-dual-rpc-quote.ts";
import { inspectV4SponsoredCashout, type V4CashoutExpected,
  type InspectedV4Cashout } from "./referral-v4-cashout-inspector.ts";
import type { V4SponsorPlacementPins } from "./referral-v4-sponsor-gateway.ts";
import { decodePlayBetV4, PLAY_BET_V4_ACCOUNT_BYTES }
  from "./referral-v4-settlement.ts";
import { decodePlayBet, decodeRound, PLAY_BET_ACCOUNT_BYTES }
  from "./solana.ts";

/** Source-only dual-RPC eligibility and fee quote. No signing, sending, or
 * live relay integration. Its snapshots cannot guarantee later inclusion. */
type CashoutRpc = Pick<Connection, "rpcEndpoint" | "getGenesisHash" |
  "getMultipleAccountsInfoAndContext" | "getFeeForMessage" |
  "getLatestBlockhashAndContext" | "isBlockhashValid" |
  "getSlot" | "getBlockHeight" | "getBlocks" | "getBlock">;
export type V4CashoutReview = Readonly<{
  minimumRemainingSlots?: bigint;
  minimumRemainingBlockHeights?: bigint;
  minimumSponsorReserveLamports: bigint;
}>;
export type V4CashoutQuote = Readonly<{
  inspected: InspectedV4Cashout;
  observedSlot: bigint; observedBlockHeight: bigint;
  lastValidBlockHeight: bigint;
  finalizedFloorSlot: bigint; finalizedFloorBlockHeight: bigint;
  finalizedFloorBlockhash: string;
  networkFeeLamports: bigint; sponsorBalanceLamports: bigint;
  roundStartSlot: bigint; roundEndSlot: bigint;
  sessionExpiresAtSlot: bigint; maxCashoutBps: number;
  minimumRemainingSlots: bigint; minimumRemainingBlockHeights: bigint;
}>;
type QuoteStage = "input" | "reviewed deployment" | "processed accounts" |
  "fee, blockhash, and tip" | "finalized floor" | "post-floor tip" |
  "post-floor blockhash validity";
export type V4CashoutQuoteTiming = Readonly<{
  event: "v4_cashout_quote_timing";
  outcome: "ready" | "rejected" | "unavailable";
  stage: QuoteStage;
  elapsedMs: number;
  stages: readonly Readonly<{ stage: QuoteStage; elapsedMs: number }>[];
}>;
type QuoteProgress = {
  stage: QuoteStage; startedAt: number; stageStartedAt: number;
  stages: { stage: QuoteStage; elapsedMs: number }[];
};
const milliseconds = (value: number) => Math.max(0, Math.round(value));
function nextStage(progress: QuoteProgress, stage: QuoteStage): void {
  const now = performance.now();
  progress.stages.push({ stage: progress.stage,
    elapsedMs: milliseconds(now - progress.stageStartedAt) });
  progress.stage = stage;
  progress.stageStartedAt = now;
}
function reportTiming(progress: QuoteProgress,
  outcome: V4CashoutQuoteTiming["outcome"],
  observe?: (timing: V4CashoutQuoteTiming) => void): void {
  if (!observe) return;
  const now = performance.now();
  const timing = Object.freeze({ event: "v4_cashout_quote_timing" as const,
    outcome, stage: progress.stage,
    elapsedMs: milliseconds(now - progress.startedAt),
    stages: Object.freeze([...progress.stages, { stage: progress.stage,
      elapsedMs: milliseconds(now - progress.stageStartedAt) }]
      .map((entry) => Object.freeze(entry))) });
  // Operator telemetry cannot make a quote eligible or fail a valid quote.
  // This payload contains only fixed labels and monotonic elapsed times.
  try { observe(timing); } catch { /* Keep admission independent of logging. */ }
}
export class V4CashoutQuoteError extends Error {}
class V4CashoutProviderReadError extends Error {
  readonly stage: string;
  readonly provider: "primary" | "audit";
  readonly providerType: string;
  constructor(stage: string, provider: 0 | 1, cause: unknown) {
    super("V4 cashout provider read unavailable");
    this.stage = stage;
    this.provider = provider === 0 ? "primary" : "audit";
    this.providerType = providerErrorType(cause);
  }
}
function providerErrorType(error: unknown): string {
  try {
    const name = error instanceof Error ? error.name : "";
    if (typeof name !== "string") return "unknown";
    switch (name) {
      case "Error": return "Error";
      case "TypeError": return "TypeError";
      case "AbortError": return "AbortError";
      case "TimeoutError": return "TimeoutError";
      case "FetchError": return "FetchError";
      case "SolanaJSONRPCError": return "SolanaJSONRPCError";
      default: return "unknown";
    }
  } catch { return "unknown"; }
}
async function providerRead<T>(stage: string, provider: 0 | 1,
  action: () => Promise<T>): Promise<T> {
  try { return await action(); }
  catch (error) { throw new V4CashoutProviderReadError(stage, provider, error); }
}
const certified = new WeakMap<V4CashoutQuote, {
  messageSha256: string; certifiedAt: number }>();
const fail = (reason: string): never => { throw new V4CashoutQuoteError(`V4 cashout quote: ${reason}`); };
const LOADER = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
// Independent processed account batches can be three slots apart even while
// their bytes match and later tips agree. The later tip/floor checks stay at
// two slots; this tolerance applies only to identical account snapshots.
const MAX_IDENTICAL_ACCOUNT_SKEW_SLOTS = 4n;
const disc = (name: string) => createHash("sha256").update(`account:${name}`)
  .digest().subarray(0, 8);
const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const safe = (value: number, name: string): bigint => {
  if (!Number.isSafeInteger(value) || value < 0) fail(`${name} is not a safe integer`);
  return BigInt(value);
};
const difference = (a: bigint, b: bigint) => a > b ? a - b : b - a;
const sameAccount = (a: AccountInfo<Buffer> | null,
  b: AccountInfo<Buffer> | null): boolean => {
  if (a === null || b === null) return a === b;
  return a.lamports === b.lamports && a.executable === b.executable &&
    a.owner.equals(b.owner) && Buffer.from(a.data).equals(Buffer.from(b.data));
};
function account(info: AccountInfo<Buffer> | null,
  program: PublicKey, name: string, length: number, bump: number): Buffer {
  if (!info || info.executable || !info.owner.equals(program) ||
      info.data.length !== length || !Buffer.from(info.data).subarray(0, 8).equals(disc(name)) ||
      info.data[length - 1] !== bump) fail(`${name} account identity or ABI differs`);
  return Buffer.from(info!.data);
}
function programData(program: AccountInfo<Buffer> | null,
  data: AccountInfo<Buffer> | null, address: PublicKey,
  pin: string, observedSlot: bigint): void {
  if (!program || !program.executable || !program.owner.equals(LOADER) ||
      program.data.length !== 36 || program.data.readUInt32LE(0) !== 2 ||
      !program.data.subarray(4, 36).equals(address.toBuffer()) ||
      !data || data.executable || !data.owner.equals(LOADER) ||
      data.data.length <= 45 || data.data.readUInt32LE(0) !== 3 ||
      data.data.readBigUInt64LE(4) === 0n ||
      data.data.readBigUInt64LE(4) > observedSlot || hash(data.data) !== pin) {
    fail("full ProgramData pin or upgradeable-loader link differs");
  }
}
function curve(elapsed: bigint): bigint {
  const value = 10_000n + 100n * elapsed + 3n * elapsed * elapsed;
  return value > 1_000_000n ? 1_000_000n : value;
}

async function produce(raw: Uint8Array, pins: V4SponsorPlacementPins,
  requested: V4CashoutExpected, review: V4CashoutReview,
  rpcs: readonly [CashoutRpc, CashoutRpc],
  progress: QuoteProgress): Promise<V4CashoutQuote> {
  if (!Array.isArray(rpcs) || rpcs.length !== 2 || !rpcs[0] || !rpcs[1] ||
      rpcs[0] === rpcs[1]) fail("two distinct RPC providers are required");
  assertIndependentReferralRpc(rpcs[0].rpcEndpoint, rpcs[1].rpcEndpoint, "devnet");
  if (new URL(rpcs[0].rpcEndpoint).protocol !== "https:" ||
      new URL(rpcs[1].rpcEndpoint).protocol !== "https:" ||
      pins.genesisHash !== DEVNET_GENESIS_HASH ||
      pins.programId.toBase58() !== DEVNET_PROGRAM_ID) {
    fail("canonical Devnet pins and independent HTTPS providers are required");
  }
  const lead = review.minimumRemainingSlots ?? 2n;
  const heightLead = review.minimumRemainingBlockHeights ?? 20n;
  const reserve = review.minimumSponsorReserveLamports;
  if (typeof lead !== "bigint" || lead < 1n ||
      typeof heightLead !== "bigint" || heightLead < 20n ||
      typeof reserve !== "bigint" || reserve < 1_000_000n) {
    fail("cashout freshness or sponsor reserve policy is too weak");
  }
  const inspected = inspectV4SponsoredCashout(raw, pins, requested);
  const program = pins.programId;
  const programPin = pins.programDataSha256;
  const owner = new PublicKey(inspected.owner);
  const delegate = new PublicKey(inspected.delegate);
  const sponsor = new PublicKey(requested.sponsor.toBuffer());
  const roundAddress = new PublicKey(inspected.round);
  const betAddress = new PublicKey(inspected.playBet);
  const sessionAddress = new PublicKey(inspected.session);
  const expectedRoundId = requested.roundId;
  const [dataAddress] = PublicKey.findProgramAddressSync([program.toBuffer()], LOADER);
  nextStage(progress, "reviewed deployment");
  const [genesis, finalized] = await Promise.all([
    Promise.all(rpcs.map((rpc, index) => providerRead("genesis", index as 0 | 1,
      () => rpc.getGenesisHash()))),
    Promise.all(rpcs.map((rpc, index) => providerRead("finalized ProgramData",
      index as 0 | 1,
      () => rpc.getMultipleAccountsInfoAndContext([program, dataAddress], "finalized")))),
  ]);
  if (genesis.some((value) => value !== DEVNET_GENESIS_HASH)) {
    fail("RPC genesis differs from canonical Devnet");
  }
  const finalizedSlots = finalized.map((value) => safe(value.context.slot, "finalized context"));
  finalized.forEach((value, index) => {
    if (value.value.length !== 2) fail("finalized ProgramData batch is incomplete");
    programData(value.value[0] ?? null, value.value[1] ?? null,
      dataAddress, programPin, finalizedSlots[index]!);
  });
  if (!sameAccount(finalized[0].value[0] ?? null, finalized[1].value[0] ?? null) ||
      !sameAccount(finalized[0].value[1] ?? null, finalized[1].value[1] ?? null)) {
    fail("finalized deployment RPCs disagree");
  }
  const minContextSlot = Number(finalizedSlots[0]! > finalizedSlots[1]!
    ? finalizedSlots[0] : finalizedSlots[1]);
  const keys = [program, dataAddress, roundAddress, betAddress, sessionAddress, sponsor];
  nextStage(progress, "processed accounts");
  const snapshots = await Promise.all(rpcs.map((rpc, index) =>
    providerRead("processed accounts", index as 0 | 1,
      () => rpc.getMultipleAccountsInfoAndContext(keys, {
        commitment: "processed", minContextSlot,
      }))));
  const snapshotSlots = snapshots.map((value) => safe(value.context.slot, "processed context"));
  if (snapshots.some((value) => value.value.length !== keys.length) ||
      snapshotSlots.some((value) => value < BigInt(minContextSlot)) ||
      difference(snapshotSlots[0]!, snapshotSlots[1]!) > MAX_IDENTICAL_ACCOUNT_SKEW_SLOTS ||
      keys.some((_, index) => !sameAccount(snapshots[0].value[index] ?? null,
        snapshots[1].value[index] ?? null))) {
    fail("processed account batches disagree or are stale");
  }
  snapshots.forEach((value, index) => programData(value.value[0] ?? null,
    value.value[1] ?? null, dataAddress, programPin, snapshotSlots[index]!));
  const [, , roundInfo, betInfo, sessionInfo, sponsorInfo] = snapshots[0].value;
  const roundSeed = Buffer.alloc(8);
  roundSeed.writeBigUInt64LE(expectedRoundId);
  const roundBump = PublicKey.findProgramAddressSync([
    Buffer.from("round"), roundSeed,
  ], program)[1];
  const betBump = PublicKey.findProgramAddressSync([
    Buffer.from(inspected.routeKind === "unbound" ? "play_bet" : "play_bet_v4"),
    roundAddress.toBuffer(), owner.toBuffer(),
  ], program)[1];
  const sessionBump = PublicKey.findProgramAddressSync([
    Buffer.from("play_session"), owner.toBuffer(),
  ], program)[1];
  const round = decodeRound(account(roundInfo ?? null, program, "Round", 191, roundBump));
  const bet = inspected.routeKind === "unbound"
    ? decodePlayBet(account(betInfo ?? null, program,
      "PlayBet", PLAY_BET_ACCOUNT_BYTES, betBump))
    : decodePlayBetV4(account(betInfo ?? null, program,
      "PlayBetV4", PLAY_BET_V4_ACCOUNT_BYTES, betBump));
  const session = account(sessionInfo ?? null, program, "PlaySession", 106, sessionBump);
  if (round.id !== expectedRoundId || round.state !== 0 ||
      round.endSlot <= round.startSlot ||
      !roundAddress.equals(PublicKey.findProgramAddressSync([
        Buffer.from("round"), roundSeed,
      ], program)[0]) ||
      !bet.round.equals(roundAddress) || !bet.player.equals(owner) ||
      !bet.delegate.equals(delegate) ||
      !bet.rentPayer.equals(sponsor) || bet.settled || bet.requestedBps !== 0 ||
      (inspected.routeKind === "referral" &&
        (!("placedSlot" in bet) || bet.placedSlot === 0n)) ||
      !new PublicKey(session.subarray(8, 40)).equals(owner) ||
      !new PublicKey(session.subarray(40, 72)).equals(delegate) ||
      session[104] !== 1) {
    fail("round, PlayBet, or delegated session is not cashout eligible");
  }
  const expiresAt = session.readBigUInt64LE(72);
  if (!sponsorInfo || sponsorInfo.executable ||
      !sponsorInfo.owner.equals(SystemProgram.programId) ||
      sponsorInfo.data.length !== 0) fail("sponsor is not a System wallet");
  const sponsorBalance = safe(sponsorInfo!.lamports, "sponsor balance");
  nextStage(progress, "fee, blockhash, and tip");
  const [fees, latest, validity, tipsAndHeights] = await Promise.all([
    Promise.all(rpcs.map((rpc, index) => providerRead("message fee",
      index as 0 | 1,
      () => rpc.getFeeForMessage(Message.from(inspected.message), "processed")))),
    Promise.all(rpcs.map((rpc, index) => providerRead("latest blockhash",
      index as 0 | 1, () => rpc.getLatestBlockhashAndContext({
        commitment: "processed", minContextSlot,
      })))),
    Promise.all(rpcs.map((rpc, index) => providerRead("blockhash validity",
      index as 0 | 1, () => rpc.isBlockhashValid(
        inspected.recentBlockhash, { commitment: "processed", minContextSlot,
      })))),
    Promise.all([
      providerRead("processed slot", 0, () => rpcs[0].getSlot("processed")),
      providerRead("processed slot", 1, () => rpcs[1].getSlot("processed")),
      providerRead("processed height", 0, () => rpcs[0].getBlockHeight("processed")),
      providerRead("processed height", 1, () => rpcs[1].getBlockHeight("processed")),
    ]),
  ]);
  const feeSlots = fees.map((value) => safe(value.context.slot, "fee context"));
  if (fees.some((value, index) => value.value === null ||
      feeSlots[index]! < snapshotSlots[index]!) ||
      fees[0].value !== fees[1].value) fail("exact-message fee RPCs disagree");
  const fee = safe(fees[0].value!, "network fee");
  if (fee === 0n || fee > inspected.maximumFeeLamports ||
      sponsorBalance < fee + reserve) {
    fail("sponsor fee or wallet reserve is insufficient");
  }
  const blockSlots = latest.map((value) => safe(value.context.slot, "blockhash context"));
  if (latest.some((value, index) => blockSlots[index]! < snapshotSlots[index]!)) {
    fail("latest blockhash contexts are stale");
  }
  const validitySlots = validity.map((value) => safe(value.context.slot, "validity context"));
  if (validity.some((value, index) => !value.value ||
      validitySlots[index]! < snapshotSlots[index]!)) {
    fail("message blockhash validity is not verified by both RPCs");
  }
  const [slotA, slotB, heightA, heightB] = tipsAndHeights;
  const tips = [safe(slotA, "current slot"), safe(slotB, "current slot")];
  const heights = [safe(heightA, "current block height"),
    safe(heightB, "current block height")];
  if (tips.some((value, index) => value < snapshotSlots[index]!) ||
      difference(tips[0]!, tips[1]!) > 2n ||
      difference(heights[0]!, heights[1]!) > 2n) {
    fail("RPC tips are stale or disagree");
  }
  const observedSlot = tips[0]! > tips[1]! ? tips[0]! : tips[1]!;
  const observedBlockHeight = heights[0]! > heights[1]! ? heights[0]! : heights[1]!;
  // A signed hash can remain valid after a provider advances to a newer tip.
  // The newer hashes' expiry heights are only upper bounds for that older
  // signed hash. Exact validity is checked on both providers before the quote
  // and again before spending the sponsor's fee.
  const lastValidBlockHeight = latest.reduce((bound, value) => {
    const height = safe(value.value.lastValidBlockHeight,
      "latest blockhash expiry height");
    return height < bound ? height : bound;
  }, 0xffff_ffff_ffff_ffffn);
  const projected = observedSlot + lead;
  const quoteSlot = projected > round.startSlot
    ? projected : round.startSlot + 1n;
  if (projected > round.endSlot ||
      quoteSlot > expiresAt ||
      curve(quoteSlot - round.startSlot) > BigInt(bet.maxCashoutBps) ||
      observedBlockHeight + heightLead >= lastValidBlockHeight) {
    fail("cashout or blockhash is too near its cutoff");
  }
  nextStage(progress, "finalized floor");
  const floorRpcs = rpcs.map((rpc, index) => ({
    getSlot: (...args: Parameters<CashoutRpc["getSlot"]>) =>
      providerRead("finalized floor slot", index as 0 | 1,
        () => rpc.getSlot(...args)),
    getBlocks: (...args: Parameters<CashoutRpc["getBlocks"]>) =>
      providerRead("finalized floor blocks", index as 0 | 1,
        () => rpc.getBlocks(...args)),
    getBlock: (...args: Parameters<CashoutRpc["getBlock"]>) =>
      providerRead("finalized floor header", index as 0 | 1,
        () => rpc.getBlock(...args)),
  })) as [Pick<CashoutRpc, "getSlot" | "getBlocks" | "getBlock">,
    Pick<CashoutRpc, "getSlot" | "getBlocks" | "getBlock">];
  const floor = await pairedFinalizedFloor(floorRpcs,
    observedSlot, observedBlockHeight,
    finalizedSlots[0]! > finalizedSlots[1]! ? finalizedSlots[0]! : finalizedSlots[1]!);
  // The archive-floor read can consume the final flight slots. Check again
  // before the quote can be used to reserve sponsor fees or sign.
  nextStage(progress, "post-floor tip");
  const [finalSlotA, finalSlotB, finalHeightA, finalHeightB] = await Promise.all([
    providerRead("post-floor slot", 0, () => rpcs[0].getSlot("processed")),
    providerRead("post-floor slot", 1, () => rpcs[1].getSlot("processed")),
    providerRead("post-floor height", 0, () => rpcs[0].getBlockHeight("processed")),
    providerRead("post-floor height", 1, () => rpcs[1].getBlockHeight("processed")),
  ]);
  const finalTips = [safe(finalSlotA, "post-floor slot"),
    safe(finalSlotB, "post-floor slot")];
  const finalHeights = [safe(finalHeightA, "post-floor height"),
    safe(finalHeightB, "post-floor height")];
  if (finalTips.some((value, index) => value < tips[index]! ||
      value < feeSlots[index]! || value < blockSlots[index]! ||
      value < validitySlots[index]!) ||
      finalHeights.some((value, index) => value < heights[index]!) ||
      difference(finalTips[0]!, finalTips[1]!) > 2n ||
      difference(finalHeights[0]!, finalHeights[1]!) > 2n) {
    fail("post-floor RPC tips are stale or disagree");
  }
  const finalSlot = finalTips[0]! > finalTips[1]! ? finalTips[0]! : finalTips[1]!;
  const finalHeight = finalHeights[0]! > finalHeights[1]!
    ? finalHeights[0]! : finalHeights[1]!;
  const finalProjected = finalSlot + lead;
  const finalQuoteSlot = finalProjected > round.startSlot
    ? finalProjected : round.startSlot + 1n;
  if (finalProjected > round.endSlot || finalQuoteSlot > expiresAt ||
      curve(finalQuoteSlot - round.startSlot) > BigInt(bet.maxCashoutBps) ||
      finalHeight + heightLead >= lastValidBlockHeight) {
    fail("cashout cutoff advanced while proving the finalized floor");
  }
  nextStage(progress, "post-floor blockhash validity");
  const finalValidity = await Promise.all(rpcs.map((rpc, index) =>
    providerRead("post-floor validity", index as 0 | 1,
      () => rpc.isBlockhashValid(inspected.recentBlockhash, {
        commitment: "processed", minContextSlot: Number(finalSlot),
      }))));
  const finalValiditySlots = finalValidity.map((value) =>
    safe(value.context.slot, "post-floor validity context"));
  if (finalValidity.some((value, index) => !value.value ||
      finalValiditySlots[index]! < finalSlot)) {
    fail("signed blockhash expired during the finalized floor proof");
  }
  // Hash validity can arrive from a later bank than the preceding tips.
  // Apply the same window to that observed context before issuing a ticket.
  const verifiedSlot = finalValiditySlots[0]! > finalValiditySlots[1]!
    ? finalValiditySlots[0]! : finalValiditySlots[1]!;
  const verifiedProjected = verifiedSlot + lead;
  const verifiedQuoteSlot = verifiedProjected > round.startSlot
    ? verifiedProjected : round.startSlot + 1n;
  if (verifiedProjected > round.endSlot || verifiedQuoteSlot > expiresAt ||
      curve(verifiedQuoteSlot - round.startSlot) > BigInt(bet.maxCashoutBps)) {
    fail("cashout cutoff advanced during signed blockhash validity");
  }
  const immutableInspected = Object.freeze({ ...inspected,
    message: Buffer.from(inspected.message) });
  const result = Object.freeze({ inspected: immutableInspected, observedSlot: verifiedSlot,
    observedBlockHeight: finalHeight,
    lastValidBlockHeight, ...floor, networkFeeLamports: fee,
    sponsorBalanceLamports: sponsorBalance,
    roundStartSlot: round.startSlot, roundEndSlot: round.endSlot,
    sessionExpiresAtSlot: expiresAt, maxCashoutBps: bet.maxCashoutBps,
    minimumRemainingSlots: lead, minimumRemainingBlockHeights: heightLead });
  certified.set(result, { messageSha256: hash(immutableInspected.message),
    certifiedAt: performance.now() });
  return result;
}

/** Provider errors are redacted so private endpoint URLs cannot leak. */
export async function quoteV4PlayCashout(raw: Uint8Array,
  pins: V4SponsorPlacementPins, expected: V4CashoutExpected,
  review: V4CashoutReview,
  rpcs: readonly [CashoutRpc, CashoutRpc],
  observeTiming?: (timing: V4CashoutQuoteTiming) => void): Promise<V4CashoutQuote> {
  const startedAt = performance.now();
  const progress: QuoteProgress = { stage: "input", startedAt,
    stageStartedAt: startedAt, stages: [] };
  try {
    const quote = await produce(raw, pins, expected, review, rpcs, progress);
    reportTiming(progress, "ready", observeTiming);
    return quote;
  }
  catch (error) {
    if (error instanceof V4CashoutQuoteError) {
      reportTiming(progress, "rejected", observeTiming);
      throw error;
    }
    reportTiming(progress, "unavailable", observeTiming);
    // Provider errors can embed private RPC URLs. Keep the public failure
    // generic and log only a controlled stage and error class for operators.
    process.stderr.write(JSON.stringify({ event: "v4_cashout_quote_provider_error",
      stage: error instanceof V4CashoutProviderReadError
        ? error.stage : progress.stage,
      provider: error instanceof V4CashoutProviderReadError
        ? error.provider : "unknown",
      type: error instanceof V4CashoutProviderReadError
        ? error.providerType : providerErrorType(error) }) + "\n");
    return fail("independent provider or candidate inspection is unavailable");
  }
}

/** Require the exact in-process quote and unmodified signed message before a
 * future fee reservation or signer uses the dual-provider review. */
export function assertCertifiedV4CashoutQuote(quote: V4CashoutQuote): void {
  if (!quote || !quote.inspected ||
      !(quote.inspected.message instanceof Uint8Array) ||
      certified.get(quote)?.messageSha256 !== hash(quote.inspected.message)) {
    fail("quote was not produced intact by both reviewed RPCs");
  }
}

/** Ticket validity starts when the paired RPC review completed, even if a
 * caller waits before constructing or claiming the ticket. */
export function assertFreshCertifiedV4CashoutQuote(quote: V4CashoutQuote): void {
  assertCertifiedV4CashoutQuote(quote);
  const age = performance.now() - certified.get(quote)!.certifiedAt;
  if (age < 0 || age > 30_000) fail("certified quote is older than the click window");
}
