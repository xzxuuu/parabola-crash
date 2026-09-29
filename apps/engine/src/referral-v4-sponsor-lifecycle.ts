import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";
import { PublicKey, Transaction } from "@solana/web3.js";
import { DEVNET_GENESIS_HASH } from "./cluster.ts";
import { quoteV4SponsorPlacement, reserveVerifiedV4SponsorPlacement,
  type V4QuoteReview, type VerifiedV4PlacementQuote }
  from "./referral-v4-dual-rpc-quote.ts";
import { type V4SponsorPlacementExpected, type V4SponsorPlacementPins }
  from "./referral-v4-sponsor-gateway.ts";
import { V4SponsorLedger, v4SponsorIntentKey,
  type V4SponsorAdmission } from "./referral-v4-sponsor-ledger.ts";
import { reconcileV4SponsorPlacement, type V4SponsorReceiptResult,
  type V4SponsorReceiptRpc } from "./referral-v4-sponsor-receipt.ts";

export const V4_UNBOUND_RETRY_HALT =
  "V4 unbound saved-byte retry evidence is incomplete; reconcile";

/** Source-only coordination boundary. It never holds a sponsor key, signs,
 * sends, or imports the live V2 relay. The production caller must construct
 * these providers from trusted server configuration, not browser arguments. */
export type V4SponsorLifecycleRpc =
  Parameters<typeof quoteV4SponsorPlacement>[4][number] & V4SponsorReceiptRpc;
export type V4SponsorLifecycleRpcs = readonly [V4SponsorLifecycleRpc, V4SponsorLifecycleRpc];
export type PreparedV4SponsorPlacementV1 = Readonly<{
  version: 1;
  intentKey: string;
  messageSha256: string;
}>;
export type PersistedV4SponsorPlacementV1 = Readonly<{
  version: 1;
  intentKey: string;
  messageSha256: string;
  signatureHex: string;
}>;
export type V4SponsorRetryReviewV1 =
  | Readonly<{ version: 1; kind: "exact_retry"; intentKey: string;
      messageSha256: string; signatureHex: string; signedTransaction: Buffer }>
  | Readonly<{ version: 1; kind: "finalized_success" | "finalized_failure";
      result: V4SponsorReceiptResult }>;

type RetryPhase = "route" | "placement receipt" | "absence guard" |
  "journal bytes" | "processed tips" | "signed blockhash validity" |
  "finalized deployment" | "processed deployment" | "journal admission";
type RetryFailure = "exception" | "route mismatch" | "absence scan active" |
  "journal row invalid" | "saved bytes invalid" | "processed values invalid" |
  "blockhash height expired" | "processed tip regressed" | "provider heights disagree" |
  "provider slots disagree" | "signed blockhash invalid" | "validity context invalid" |
  "validity context stale" | "deployment identity differs" |
  "deployment providers disagree" | "journal signature missing" | "journal bytes changed";
type RetryMethod = "processed slot" | "processed height" | "signed blockhash validity" |
  "Program account" | "ProgramData account";
type RetryReadTiming = Readonly<{ phase: RetryPhase; method: RetryMethod;
  provider: "primary" | "audit"; elapsedMs: number;
  outcome: "ok" | "unavailable"; type?: string }>;
export type V4PlacementRetryTiming = Readonly<{
  event: "v4_placement_retry_timing"; route: "referral" | "unbound";
  outcome: V4SponsorRetryReviewV1["kind"] | "unavailable"; phase: RetryPhase;
  elapsedMs: number; stages: readonly Readonly<{ phase: RetryPhase; elapsedMs: number }>[];
  reads: readonly RetryReadTiming[]; failure?: RetryFailure; type?: string;
}>;
type RetryProgress = { phase: RetryPhase; phaseStartedAt: number;
  stages: { phase: RetryPhase; elapsedMs: number }[];
  reads: RetryReadTiming[]; failure?: RetryFailure; type?: string };
const elapsedMs = (startedAt: number) => Math.max(0,
  Math.round(performance.now() - startedAt));
function retryPhase(progress: RetryProgress, phase: RetryPhase): void {
  progress.stages.push({ phase: progress.phase, elapsedMs: elapsedMs(progress.phaseStartedAt) });
  progress.phase = phase;
  progress.phaseStartedAt = performance.now();
}
function retryErrorType(error: unknown): string {
  try {
    if (error instanceof V4SponsorLifecycleError) return "V4SponsorLifecycleError";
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
async function retryRead<T>(progress: RetryProgress, method: RetryMethod,
  provider: 0 | 1, action: () => Promise<T>): Promise<T> {
  const startedAt = performance.now();
  const phase = progress.phase;
  try {
    const result = await action();
    progress.reads.push({ phase, method, provider: provider === 0 ? "primary" : "audit",
      elapsedMs: elapsedMs(startedAt), outcome: "ok" });
    return result;
  } catch (error) {
    progress.reads.push({ phase, method, provider: provider === 0 ? "primary" : "audit",
      elapsedMs: elapsedMs(startedAt), outcome: "unavailable", type: retryErrorType(error) });
    throw error;
  }
}
function retryFailure(progress: RetryProgress, reason: RetryFailure, message: string): never {
  progress.failure = reason;
  return fail(message);
}
const logRetryTiming = (timing: V4PlacementRetryTiming) => {
  process.stderr.write(JSON.stringify(timing) + "\n");
};

export class V4SponsorLifecycleError extends Error {}
const fail = (reason: string): never => {
  throw new V4SponsorLifecycleError(`V4 sponsor lifecycle: ${reason}`);
};
const hash = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");
const UPGRADEABLE_LOADER = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
type PreparedState = {
  ledger: V4SponsorLedger;
  unsignedRaw: Buffer;
  message: Buffer;
  pins: V4SponsorPlacementPins;
  expected: V4SponsorPlacementExpected;
  review: V4QuoteReview;
  rpcs: V4SponsorLifecycleRpcs;
  first: VerifiedV4PlacementQuote;
  persisted: boolean;
};
const prepared = new WeakMap<PreparedV4SponsorPlacementV1, PreparedState>();

function snapshotInputs(raw: Uint8Array, pins: V4SponsorPlacementPins,
  expected: V4SponsorPlacementExpected, review: V4QuoteReview) {
  return {
    raw: Buffer.from(raw),
    pins: { ...pins, programId: new PublicKey(pins.programId.toBuffer()),
      idlBytes: Buffer.from(pins.idlBytes) },
    expected: { ...expected,
      sponsor: new PublicKey(expected.sponsor.toBuffer()),
      owner: new PublicKey(expected.owner.toBuffer()),
      referrer: new PublicKey(expected.referrer.toBuffer()),
      delegate: new PublicKey(expected.delegate.toBuffer()),
      campaignIdHash: Buffer.from(expected.campaignIdHash) },
    review: { ...review, policyHash: Buffer.from(review.policyHash),
      seedCommitment: Buffer.from(review.seedCommitment) },
  };
}

function assertSameQuote(first: VerifiedV4PlacementQuote,
  fresh: VerifiedV4PlacementQuote): void {
  if (hash(first.inspected.message) !== hash(fresh.inspected.message)) {
    fail("fresh quote changed the exact inspected message");
  }
  for (const name of ["genesisHash", "programDataSha256", "idlSha256",
    "observedBlockhash", "lastValidBlockHeight", "quotedNetworkFeeLamports",
    "firstOwnerInEpoch", "ownerRentLamports", "playBetRentLamports",
    "round", "escrow", "epoch", "ownerVolume", "playBet", "owner",
    "referrer", "delegate"] as const) {
    if (first.quote[name] !== fresh.quote[name]) {
      fail(`fresh quote changed reserved ${name}`);
    }
  }
  const oldFloor = first.quote;
  const newFloor = fresh.quote;
  if (newFloor.finalizedFloorSlot < oldFloor.finalizedFloorSlot ||
      newFloor.finalizedFloorBlockHeight < oldFloor.finalizedFloorBlockHeight ||
      (newFloor.finalizedFloorSlot === oldFloor.finalizedFloorSlot &&
        (newFloor.finalizedFloorBlockHeight !== oldFloor.finalizedFloorBlockHeight ||
          newFloor.finalizedFloorBlockhash !== oldFloor.finalizedFloorBlockhash)) ||
      (newFloor.finalizedFloorSlot > oldFloor.finalizedFloorSlot &&
        newFloor.finalizedFloorBlockHeight <= oldFloor.finalizedFloorBlockHeight)) {
    fail("fresh finalized floor regressed or changed at the original slot");
  }
}

/** A pending receipt alone does not prove the current code is still pinned.
 * Check both finalized and processed state, with processed minContextSlot set
 * to the retry-height observation, before returning any saved bytes. */
async function verifyRetryProgramPin(ledger: V4SponsorLedger,
  rpcs: V4SponsorLifecycleRpcs, minimumProcessedSlot: number,
  progress: RetryProgress): Promise<void> {
  const program = new PublicKey(ledger.identity.programId);
  const [dataAddress] = PublicKey.findProgramAddressSync(
    [program.toBuffer()], UPGRADEABLE_LOADER);
  for (const commitment of ["finalized", "processed"] as const) {
    retryPhase(progress, commitment === "finalized"
      ? "finalized deployment" : "processed deployment");
    const config = commitment === "processed"
      ? { commitment, minContextSlot: minimumProcessedSlot } : commitment;
    const reads = await Promise.all(rpcs.map(async (rpc, index) => {
      const [executable, data] = await Promise.all([
        retryRead(progress, "Program account", index as 0 | 1,
          () => rpc.getAccountInfoAndContext(program, config)),
        retryRead(progress, "ProgramData account", index as 0 | 1,
          () => rpc.getAccountInfoAndContext(dataAddress, config)),
      ]);
      return { executable, data };
    }));
    for (const { executable, data } of reads) {
      const code = executable.value;
      const bytes = data.value;
      if (!Number.isSafeInteger(executable.context.slot) ||
          !Number.isSafeInteger(data.context.slot) ||
          (commitment === "processed" &&
            (executable.context.slot < minimumProcessedSlot ||
              data.context.slot < minimumProcessedSlot)) ||
          !code || !code.executable || !code.owner.equals(UPGRADEABLE_LOADER) ||
          code.data.length !== 36 || code.data.readUInt32LE(0) !== 2 ||
          !code.data.subarray(4, 36).equals(dataAddress.toBuffer()) ||
          !bytes || bytes.executable || !bytes.owner.equals(UPGRADEABLE_LOADER) ||
          bytes.data.length <= 45 || bytes.data.readUInt32LE(0) !== 3 ||
          bytes.data.readBigUInt64LE(4) === 0n ||
          bytes.data.readBigUInt64LE(4) > BigInt(data.context.slot) ||
          hash(bytes.data) !== ledger.identity.programDataSha256) {
        retryFailure(progress, "deployment identity differs",
          `${commitment} ProgramData differs from reviewed deployment`);
      }
    }
    if (!reads[0]!.executable.value!.data.equals(reads[1]!.executable.value!.data) ||
        !reads[0]!.data.value!.data.equals(reads[1]!.data.value!.data)) {
      retryFailure(progress, "deployment providers disagree",
        `${commitment} RPCs disagree on reviewed deployment`);
    }
  }
}

/** Quote and atomically reserve before any sponsor signing. One successful
 * call yields one in-process capability; duplicate preparation is denied. */
export async function prepareV4SponsorPlacementV1(ledger: V4SponsorLedger,
  raw: Uint8Array, pins: V4SponsorPlacementPins,
  expected: V4SponsorPlacementExpected, review: V4QuoteReview,
  rpcs: V4SponsorLifecycleRpcs, nowMs?: number): Promise<PreparedV4SponsorPlacementV1> {
  let copied: ReturnType<typeof snapshotInputs>;
  try { copied = snapshotInputs(raw, pins, expected, review); }
  catch { return fail("candidate inputs are malformed"); }
  const providers = [rpcs[0], rpcs[1]] as const;
  const first = await quoteV4SponsorPlacement(copied.raw, copied.pins,
    copied.expected, copied.review, providers);
  const key = v4SponsorIntentKey(first.inspected.escrow,
    first.inspected.round, first.inspected.owner);
  if (ledger.db.prepare("SELECT 1 FROM v4_sponsor_intents WHERE intent_key = ?")
    .get(key)) fail("this owner and round already have a sponsor intent");
  const admission = reserveVerifiedV4SponsorPlacement(ledger, first, nowMs ?? Date.now());
  if (admission.key !== key || admission.status !== "reserved_unsigned" ||
      admission.messageSha256 !== hash(first.inspected.message)) {
    ledger.halt("V4 sponsor admission differs from reviewed candidate");
    fail("journal admission differs from exact reviewed message");
  }
  const handle = Object.freeze({ version: 1 as const,
    intentKey: key, messageSha256: admission.messageSha256 });
  prepared.set(handle, { ledger, unsignedRaw: copied.raw,
    message: Buffer.from(first.inspected.message), pins: copied.pins,
    expected: copied.expected, review: copied.review, rpcs: providers, first,
    persisted: false });
  return handle;
}

/** Give a trusted external signer a copy of the already inspected,
 * delegate-signed transaction. This module itself never signs. */
export function sponsorSignableV4TransactionV1(
  handle: PreparedV4SponsorPlacementV1): Buffer {
  const state = prepared.get(handle);
  if (!state) return fail("placement capability is unavailable for signing");
  if (state.persisted || state.ledger.haltReason() !== null)
    return fail("placement capability is unavailable for signing");
  return Buffer.from(state.unsignedRaw);
}

/** The sponsor signer runs outside this module. Re-quote the same message
 * after it returns, verify every signature, check the current aggregate
 * wallet commitment, then durably persist bytes before any future send. */
export async function persistSignedV4SponsorPlacementV1(
  handle: PreparedV4SponsorPlacementV1, signedBytes: Uint8Array,
  nowMs?: number): Promise<PersistedV4SponsorPlacementV1> {
  const state = prepared.get(handle);
  if (!state) return fail("placement capability is unavailable for persistence");
  if (state.persisted || state.ledger.haltReason() !== null)
    return fail("placement capability is unavailable for persistence");
  const ledger = state.ledger;
  try {
    if (!(signedBytes instanceof Uint8Array) || signedBytes.length === 0 ||
        signedBytes.length > 1_232) fail("signed transaction bytes are invalid");
    const copy = Buffer.from(signedBytes);
    const tx = Transaction.from(copy);
    if (!tx.serialize().equals(copy) || !tx.verifySignatures() ||
        tx.signatures.length !== 2 ||
        tx.signatures[0]?.publicKey.toBase58() !== ledger.identity.sponsor ||
        !tx.signatures[0].signature ||
        hash(tx.serializeMessage()) !== handle.messageSha256 ||
        !tx.serializeMessage().equals(state.message)) {
      fail("signed transaction changed the inspected message or signatures");
    }
    const fresh = await quoteV4SponsorPlacement(state.unsignedRaw,
      state.pins, state.expected, state.review, state.rpcs);
    assertSameQuote(state.first, fresh);
    // Another process sharing this journal must not insert a close or placement
    // liability between the aggregate wallet check and signed-byte persistence.
    ledger.db.exec("BEGIN IMMEDIATE");
    let signatureHex: string;
    try {
      const commitment = ledger.pendingWalletCommitmentLamports();
      if (fresh.quote.observedSponsorBalanceLamports <
          commitment + ledger.limits.minimumWalletReserveLamports) {
        fail("fresh sponsor balance cannot cover all pending commitments and reserve");
      }
      const admission = ledger.recordSigned(handle.intentKey, copy, {
        observedBlockHeight: fresh.quote.observedBlockHeight,
        nowMs: nowMs ?? Date.now(),
      });
      const verifiedSignatureHex = admission.signatureHex;
      if (!verifiedSignatureHex) return fail("persisted sponsor signature is missing");
      if (admission.status !== "signed" ||
          admission.messageSha256 !== handle.messageSha256 ||
          !admission.signedTransaction?.equals(copy)) {
        fail("persisted signed transaction differs from inspected bytes");
      }
      signatureHex = verifiedSignatureHex;
      ledger.db.exec("COMMIT");
    } catch (error) {
      ledger.db.exec("ROLLBACK");
      throw error;
    }
    state.persisted = true;
    return Object.freeze({ version: 1 as const, intentKey: handle.intentKey,
      messageSha256: handle.messageSha256, signatureHex });
  } catch {
    // The sponsor may have produced a valid signature in memory. A restart or
    // caller mistake must never turn this into a fresh second attempt.
    ledger.halt("V4 signed candidate was not safely persisted; manual reconciliation required");
    return fail("signed candidate could not be safely persisted; journal halted");
  }
}

/** Receipt reconciliation is the only transition to finalized spending.
 * Absence or pruning never frees the reservation. */
export async function reconcileV4SponsorPlacementV1(ledger: V4SponsorLedger,
  key: string, rpcs: V4SponsorLifecycleRpcs): Promise<V4SponsorReceiptResult> {
  if (ledger.identity.genesisHash !== DEVNET_GENESIS_HASH) {
    fail("this lifecycle version is pinned to canonical Devnet");
  }
  return reconcileV4SponsorPlacement(ledger, key, rpcs[0], rpcs[1], "devnet");
}

/** Receipt-first retry review. Only originally persisted signed bytes can be
 * returned. The caller must never manufacture a fresh blockhash after an
 * uncertain broadcast. This function does not broadcast. */
async function reviewExactV4PlacementRetryV1(ledger: V4SponsorLedger,
  key: string, rpcs: V4SponsorLifecycleRpcs,
  nowMs: number | undefined,
  routeKind: "referral" | "unbound",
  observeTiming: (timing: V4PlacementRetryTiming) => void): Promise<V4SponsorRetryReviewV1> {
  const startedAt = performance.now();
  const progress: RetryProgress = { phase: "route", phaseStartedAt: startedAt,
    stages: [], reads: [] };
  let outcome: V4PlacementRetryTiming["outcome"] = "unavailable";
  let type: string | undefined;
  try {
    const result = await produceExactV4PlacementRetryV1(ledger, key, rpcs,
      nowMs, routeKind, progress);
    outcome = result.kind;
    return result;
  } catch (error) {
    type = progress.type ?? retryErrorType(error);
    progress.failure ??= "exception";
    throw error;
  } finally {
    const timing: V4PlacementRetryTiming = Object.freeze({
      event: "v4_placement_retry_timing", route: routeKind, outcome,
      phase: progress.phase, elapsedMs: elapsedMs(startedAt),
      stages: Object.freeze([...progress.stages, { phase: progress.phase,
        elapsedMs: elapsedMs(progress.phaseStartedAt) }].map((stage) => Object.freeze(stage))),
      reads: Object.freeze(progress.reads.map((read) => Object.freeze({ ...read }))),
      ...(progress.failure ? { failure: progress.failure } : {}),
      ...(type ? { type } : {}),
    });
    // Only fixed labels, allowlisted classes, and elapsed times leave this
    // observer. It cannot authorize a retry or change an admission failure.
    try { observeTiming(timing); } catch { /* Logging is observational. */ }
  }
}

async function produceExactV4PlacementRetryV1(ledger: V4SponsorLedger,
  key: string, rpcs: V4SponsorLifecycleRpcs, nowMs: number | undefined,
  routeKind: "referral" | "unbound", progress: RetryProgress): Promise<V4SponsorRetryReviewV1> {
  const route = ledger.db.prepare(`SELECT route_kind FROM v4_sponsor_intents
    WHERE intent_key = ?`).get(key) as { route_kind: string } | undefined;
  if (!route || route.route_kind !== routeKind) {
    retryFailure(progress, "route mismatch",
      `${routeKind} retry cannot broadcast a different placement route`);
  }
  retryPhase(progress, "placement receipt");
  const result = await reconcileV4SponsorPlacementV1(ledger, key, rpcs);
  if (result.kind !== "pending") return Object.freeze({ version: 1 as const,
    kind: result.kind, result });
  retryPhase(progress, "absence guard");
  if (ledger.haltReason()?.startsWith("V4 sponsor absence proof in progress") ||
      ledger.haltReason()?.startsWith("V4 sponsor close absence proof in progress") ||
      ledger.haltReason()?.startsWith("V4 sponsor cashout absence proof in progress")) {
    retryFailure(progress, "absence scan active", "exact retry is paused during sponsor absence proof");
  }
  try {
    retryPhase(progress, "journal bytes");
    const row = ledger.db.prepare(`SELECT signed_transaction, message_sha256,
      last_valid_block_height, observed_slot FROM v4_sponsor_intents
      WHERE intent_key = ? AND status = 'signed'`).get(key) as {
        signed_transaction: Uint8Array; message_sha256: string;
        last_valid_block_height: string; observed_slot: string;
      } | undefined;
    if (!row) return retryFailure(progress, "journal row invalid", "saved signed journal row is missing or corrupt");
    if (!row.signed_transaction || !/^[0-9a-f]{64}$/.test(row.message_sha256) ||
        !/^(0|[1-9][0-9]*)$/.test(row.last_valid_block_height) ||
        !/^(0|[1-9][0-9]*)$/.test(row.observed_slot))
      return retryFailure(progress, "journal row invalid", "saved signed journal row is missing or corrupt");
    const saved = Buffer.from(row.signed_transaction);
    const tx = Transaction.from(saved);
    const message = Buffer.from(tx.serializeMessage());
    const blockhash = tx.recentBlockhash;
    if (!tx.serialize().equals(saved) || !tx.verifySignatures() ||
        hash(message) !== row.message_sha256 || !blockhash)
      return retryFailure(progress, "saved bytes invalid", "saved signed transaction is not the exact journal message");
    retryPhase(progress, "processed tips");
    const [heights, slots] = await Promise.all([
      Promise.all(rpcs.map((rpc, index) => retryRead(progress, "processed height",
        index as 0 | 1, () => rpc.getBlockHeight("processed")))),
      Promise.all(rpcs.map((rpc, index) => retryRead(progress, "processed slot",
        index as 0 | 1, () => rpc.getSlot("processed")))),
    ]);
    if (heights.some((value) => !Number.isSafeInteger(value) || value < 0) ||
        slots.some((value) => !Number.isSafeInteger(value) || value < 0) ||
        heights.some((value) => BigInt(value) > BigInt(row.last_valid_block_height)) ||
        slots.some((value) => BigInt(value) < BigInt(row.observed_slot)) ||
        Math.abs(heights[0]! - heights[1]!) > 2 ||
        Math.abs(slots[0]! - slots[1]!) > 2) {
      const reason = [...heights, ...slots].some((value) => !Number.isSafeInteger(value) || value < 0)
        ? "processed values invalid" : heights.some((value) => BigInt(value) > BigInt(row.last_valid_block_height))
          ? "blockhash height expired" : slots.some((value) => BigInt(value) < BigInt(row.observed_slot))
            ? "processed tip regressed" : Math.abs(heights[0]! - heights[1]!) > 2
              ? "provider heights disagree" : "provider slots disagree";
      retryFailure(progress, reason, "dual-RPC processed blockhash or height no longer supports exact retry");
    }
    const minimumSlot = Math.max(...slots);
    // Sampling validity in parallel with the tips can return an older bank
    // even when the signed hash is still valid. Require a validity response
    // from at least the observed tip on both independent providers.
    retryPhase(progress, "signed blockhash validity");
    const valid = await Promise.all(rpcs.map((rpc, index) => retryRead(progress,
      "signed blockhash validity", index as 0 | 1, () => rpc.isBlockhashValid(
        blockhash, { commitment: "processed", minContextSlot: minimumSlot }))));
    if (valid.some((value) => !value.value ||
        !Number.isSafeInteger(value.context.slot) ||
        value.context.slot < minimumSlot)) {
      const reason = valid.some((value) => !value.value) ? "signed blockhash invalid"
        : valid.some((value) => !Number.isSafeInteger(value.context.slot))
          ? "validity context invalid" : "validity context stale";
      retryFailure(progress, reason,
        "dual-RPC processed blockhash or height no longer supports exact retry");
    }
    await verifyRetryProgramPin(ledger, rpcs, minimumSlot, progress);
    retryPhase(progress, "journal admission");
    const height = BigInt(Math.max(...heights));
    const admission: V4SponsorAdmission = ledger.exactRetry(key, message, {
      observedBlockHeight: height, nowMs: nowMs ?? Date.now(),
    });
    const signatureHex = admission.signatureHex;
    if (!signatureHex) return retryFailure(progress, "journal signature missing", "saved sponsor signature is missing");
    if (admission.status !== "signed" ||
        admission.messageSha256 !== row.message_sha256 ||
        !admission.signedTransaction?.equals(saved)) {
      retryFailure(progress, "journal bytes changed", "exact retry journal bytes changed");
    }
    return Object.freeze({ version: 1 as const, kind: "exact_retry" as const,
      intentKey: key, messageSha256: row.message_sha256,
      signatureHex,
      signedTransaction: Buffer.from(saved) });
  } catch (error) {
    progress.type ??= retryErrorType(error);
    const reason = ledger.haltReason();
    if (reason === null || reason ===
        "unfinalized placement or close intent after restart; reconcile on chain") {
      ledger.halt(routeKind === "unbound" ? V4_UNBOUND_RETRY_HALT :
        "V4 signed retry evidence is incomplete; manual reconciliation required");
    }
    return fail("exact retry is unavailable; journal remains halted");
  }
}

export function reviewExactV4SponsorRetryV1(ledger: V4SponsorLedger,
  key: string, rpcs: V4SponsorLifecycleRpcs,
  nowMs?: number, observeTiming = logRetryTiming): Promise<V4SponsorRetryReviewV1> {
  return reviewExactV4PlacementRetryV1(ledger, key, rpcs, nowMs, "referral", observeTiming);
}

/** Source-only unbound retry: receipt first, then current code and blockhash.
 * It can return only the originally persisted bytes and signature. */
export function reviewExactV4UnboundRetryV1(ledger: V4SponsorLedger,
  key: string, rpcs: V4SponsorLifecycleRpcs,
  nowMs?: number, observeTiming = logRetryTiming): Promise<V4SponsorRetryReviewV1> {
  return reviewExactV4PlacementRetryV1(ledger, key, rpcs, nowMs, "unbound", observeTiming);
}
