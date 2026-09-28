import { createHash } from "node:crypto";
import { PublicKey, Transaction } from "@solana/web3.js";
import { quoteV4UnboundPlacement,
  assertVerifiedV4UnboundQuote,
  type V4UnboundQuoteReview, type VerifiedV4UnboundQuote }
  from "./v4-unbound-play-quote.ts";
import type { V4UnboundPlacementExpected }
  from "./v4-unbound-play-placement.ts";
import type { V4SponsorPlacementPins }
  from "./referral-v4-sponsor-gateway.ts";
import { V4SponsorLedger, V4_UNBOUND_CAMPAIGN,
  v4SponsorIntentKey } from "./referral-v4-sponsor-ledger.ts";
import { reserveVerifiedV4UnboundPlacement }
  from "./v4-unbound-play-admission.ts";
import type { V4SponsorLifecycleRpcs }
  from "./referral-v4-sponsor-lifecycle.ts";

export type PreparedV4UnboundPlacementV1 = Readonly<{
  version: 1; intentKey: string; messageSha256: string;
}>;
export type PersistedV4UnboundPlacementV1 = Readonly<{
  version: 1; intentKey: string; messageSha256: string; signatureHex: string;
}>;
type State = {
  ledger: V4SponsorLedger; raw: Buffer; message: Buffer;
  first: VerifiedV4UnboundQuote; reviewedAtMs: number; persisted: boolean;
};
const prepared = new WeakMap<PreparedV4UnboundPlacementV1, State>();
const hash = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");
const fail = (reason: string): never => {
  throw new Error(`V4 unbound lifecycle: ${reason}`);
};

function snapshot(raw: Uint8Array, pins: V4SponsorPlacementPins,
  expected: V4UnboundPlacementExpected,
  review: V4UnboundQuoteReview) {
  return {
    raw: Buffer.from(raw),
    pins: { ...pins, programId: new PublicKey(pins.programId.toBuffer()),
      idlBytes: Buffer.from(pins.idlBytes) },
    expected: { ...expected,
      sponsor: new PublicKey(expected.sponsor.toBuffer()),
      owner: new PublicKey(expected.owner.toBuffer()),
      delegate: new PublicKey(expected.delegate.toBuffer()) },
    review: { ...review, seedCommitment: Buffer.from(review.seedCommitment) },
  };
}

/** Source-only. The in-process handle is minted only after a certified quote
 * atomically reserves the exact message in the shared sponsor journal. */
export async function prepareV4UnboundPlacementV1(ledger: V4SponsorLedger,
  raw: Uint8Array, pins: V4SponsorPlacementPins,
  expected: V4UnboundPlacementExpected, review: V4UnboundQuoteReview,
  rpcs: V4SponsorLifecycleRpcs, nowMs = Date.now()):
  Promise<PreparedV4UnboundPlacementV1> {
  let copied: ReturnType<typeof snapshot>;
  try { copied = snapshot(raw, pins, expected, review); }
  catch { return fail("candidate inputs are malformed"); }
  const providers = [rpcs[0], rpcs[1]] as V4SponsorLifecycleRpcs;
  const first = await quoteV4UnboundPlacement(copied.raw, copied.pins,
    copied.expected, copied.review, providers);
  const key = v4SponsorIntentKey(V4_UNBOUND_CAMPAIGN,
    first.inspected.round, first.inspected.owner, "unbound");
  if (ledger.db.prepare("SELECT 1 FROM v4_sponsor_intents WHERE intent_key = ?")
    .get(key)) fail("this owner and round already have an unbound sponsor intent");
  const admitted = reserveVerifiedV4UnboundPlacement(ledger, first, nowMs);
  if (admitted.key !== key || admitted.status !== "reserved_unsigned" ||
      admitted.messageSha256 !== first.messageSha256) {
    ledger.halt("V4 unbound admission differs from reviewed candidate");
    fail("journal admission differs from exact reviewed message");
  }
  const handle = Object.freeze({ version: 1 as const, intentKey: key,
    messageSha256: admitted.messageSha256 });
  prepared.set(handle, { ledger, raw: copied.raw,
    message: Buffer.from(first.inspected.message),
    first, reviewedAtMs: Date.now(), persisted: false });
  return handle;
}

export function sponsorSignableV4UnboundTransactionV1(
  handle: PreparedV4UnboundPlacementV1): Buffer {
  const state = prepared.get(handle);
  if (!state || state.persisted || state.ledger.haltReason() !== null) {
    return fail("placement capability is unavailable for signing");
  }
  return Buffer.from(state.raw);
}

/** Persist exact signed bytes before any further network read. The first quote
 * was dual-provider and the worker signs immediately after it; the sender
 * independently rechecks receipt, code, and blockhash before broadcasting.
 * A failed sender read thus leaves a recoverable signed journal entry. */
export async function persistSignedV4UnboundPlacementV1(
  handle: PreparedV4UnboundPlacementV1, signedBytes: Uint8Array,
  nowMs = Date.now()): Promise<PersistedV4UnboundPlacementV1> {
  const state = prepared.get(handle);
  if (!state || state.persisted || state.ledger.haltReason() !== null) {
    return fail("placement capability is unavailable for persistence");
  }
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
      fail("signed transaction changed inspected bytes or signatures");
    }
    assertVerifiedV4UnboundQuote(state.first);
    if (Date.now() < state.reviewedAtMs ||
        Date.now() - state.reviewedAtMs > 5_000) {
      fail("certified quote expired before local signature persistence");
    }
    ledger.db.exec("BEGIN IMMEDIATE");
    let signatureHex: string;
    try {
      const commitment = ledger.pendingWalletCommitmentLamports();
      if (state.first.observedSponsorBalanceLamports <
          commitment + ledger.limits.minimumWalletReserveLamports) {
        fail("certified sponsor balance cannot cover pending commitments and reserve");
      }
      const admitted = ledger.recordSigned(handle.intentKey, copy, {
        observedBlockHeight: state.first.observedBlockHeight, nowMs,
      });
      const verifiedSignatureHex = admitted.signatureHex;
      if (!verifiedSignatureHex) return fail("persisted sponsor signature is missing");
      if (admitted.status !== "signed" ||
          admitted.messageSha256 !== handle.messageSha256 ||
          !admitted.signedTransaction?.equals(copy)) {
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
  } catch (error) {
    if (error instanceof Error && error.message.length < 200 &&
        (error.message.startsWith("V4 unbound dual-RPC quote:") ||
         error.message.startsWith("V4 unbound lifecycle:"))) {
      process.stderr.write(`${error.message}\n`);
    }
    ledger.halt("V4 unbound signed candidate was not safely persisted; reconcile");
    return fail("signed candidate could not be safely persisted; journal halted");
  }
}
