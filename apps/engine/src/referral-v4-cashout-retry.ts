import { createHash } from "node:crypto";
import { Connection, PublicKey, Transaction } from "@solana/web3.js";
import { reconcileV4SponsorCashout, type V4CashoutReceiptRpc }
  from "./referral-v4-cashout-proof.ts";
import { base58 } from "./referral-v4-sponsor-absence.ts";
import type { V4SponsorLedger } from "./referral-v4-sponsor-ledger.ts";
import { consumeFreshSignedV4Cashout }
  from "./referral-v4-sponsor-local-signer.ts";
import { assertFreshV4CashoutClickBalance,
  type CertifiedV4CashoutClickBalance }
  from "./referral-v4-cashout-lifecycle.ts";
import type { V4SponsorSendTransport } from "./referral-v4-sponsor-sender.ts";
import { requireV4SponsorExclusive, type V4SponsorWorkerLock }
  from "./referral-v4-sponsor-worker-lock.ts";

/** Source-only exact-byte retry. Never prepares a replacement message. */
export type V4CashoutRetryRpc = V4CashoutReceiptRpc & Pick<Connection,
  "getAccountInfoAndContext" | "isBlockhashValid" | "getSlot">;
export type V4CashoutRetryResult = Readonly<
  | { kind: "finalized_success" | "finalized_failure"; cashoutKey: string }
  | { kind: "exact_retry"; cashoutKey: string; signatureHex: string;
      signedTransaction: Buffer }
>;
export type V4CashoutSendResult = Readonly<
  | { kind: "submitted" | "submission_unknown"; cashoutKey: string;
      signature: string }
  | { kind: "finalized_success" | "finalized_failure"; cashoutKey: string }
>;
export class V4CashoutRetryError extends Error {}
const LOADER = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
function fail(ledger: V4SponsorLedger): never {
  ledger.halt("V4 cashout exact retry evidence is incomplete; reconcile");
  throw new V4CashoutRetryError("V4 cashout retry: exact saved-byte retry unavailable");
}

export async function reviewExactV4CashoutRetry(ledger: V4SponsorLedger,
  cashoutKey: string, primary: V4CashoutRetryRpc,
  audit: V4CashoutRetryRpc, network: "devnet" | "localnet",
  nowMs = Date.now(), worker?: V4SponsorWorkerLock): Promise<V4CashoutRetryResult> {
  requireV4SponsorExclusive(ledger, worker);
  const receipt = await reconcileV4SponsorCashout(ledger, cashoutKey,
    primary, audit, network, nowMs, worker);
  if (receipt.kind !== "pending") {
    return Object.freeze({ kind: receipt.kind, cashoutKey });
  }
  if (ledger.haltReason()?.includes("absence proof in progress")) return fail(ledger);
  try {
    const row = ledger.db.prepare(`SELECT status,signed_transaction,signed_sha256,
      signature_hex,message_sha256,last_valid_block_height,observed_slot
      FROM v4_sponsor_cashout_intents WHERE cashout_key=?`).get(cashoutKey) as {
        status: string; signed_transaction: Uint8Array | null;
        signed_sha256: string | null; signature_hex: string | null;
        message_sha256: string; last_valid_block_height: string;
        observed_slot: string;
      } | undefined;
    if (!row || row.status !== "signed" || !row.signed_transaction ||
        !/^[0-9a-f]{128}$/.test(row.signature_hex ?? "") ||
        !/^[0-9a-f]{64}$/.test(row.message_sha256)) return fail(ledger);
    const bytes = Buffer.from(row.signed_transaction);
    const tx = Transaction.from(bytes);
    if (!tx.serialize().equals(bytes) || !tx.verifySignatures() ||
        tx.signatures.length !== 2 ||
        tx.signatures[0]?.publicKey.toBase58() !== ledger.identity.sponsor ||
        tx.signatures[0]?.signature?.toString("hex") !== row.signature_hex ||
        hash(bytes) !== row.signed_sha256 ||
        hash(tx.serializeMessage()) !== row.message_sha256 || !tx.recentBlockhash) {
      return fail(ledger);
    }
    const rpcs = [primary, audit] as const;
    const [heights, slots] = await Promise.all([
      Promise.all(rpcs.map((rpc) => rpc.getBlockHeight("processed"))),
      Promise.all(rpcs.map((rpc) => rpc.getSlot("processed"))),
    ]);
    if ([...heights, ...slots].some((value) =>
          !Number.isSafeInteger(value) || value < 0) ||
        Math.abs(heights[0]! - heights[1]!) > 2 ||
        Math.abs(slots[0]! - slots[1]!) > 2 ||
        heights.some((value) => BigInt(value) > BigInt(row.last_valid_block_height)) ||
        slots.some((value) => BigInt(value) < BigInt(row.observed_slot))) return fail(ledger);
    const minimumSlot = Math.max(...slots);
    // A parallel validity read can finish at an earlier bank than the tip.
    // Read after both trusted tips and require their floor explicitly, without
    // weakening the stale-context rejection or changing the saved blockhash.
    const valid = await Promise.all(rpcs.map((rpc) => rpc.isBlockhashValid(
      tx.recentBlockhash!, { commitment: "processed", minContextSlot: minimumSlot })));
    if (valid.some((value) => !value.value ||
          !Number.isSafeInteger(value.context.slot) ||
          value.context.slot < minimumSlot)) return fail(ledger);
    const program = new PublicKey(ledger.identity.programId);
    const [programData] = PublicKey.findProgramAddressSync([program.toBuffer()], LOADER);
    for (const commitment of ["finalized", "processed"] as const) {
      const config = commitment === "processed"
        ? { commitment, minContextSlot: minimumSlot } : commitment;
      const views = await Promise.all(rpcs.map(async (rpc) => {
        const [code, data] = await Promise.all([
          rpc.getAccountInfoAndContext(program, config),
          rpc.getAccountInfoAndContext(programData, config),
        ]);
        return { code, data };
      }));
      for (const view of views) {
        const code = view.code.value;
        const data = view.data.value;
        if (!Number.isSafeInteger(view.code.context.slot) ||
            !Number.isSafeInteger(view.data.context.slot) ||
            (commitment === "processed" &&
              (view.code.context.slot < minimumSlot ||
               view.data.context.slot < minimumSlot)) ||
            !code?.executable || !code.owner.equals(LOADER) ||
            code.data.length !== 36 || code.data.readUInt32LE(0) !== 2 ||
            !code.data.subarray(4, 36).equals(programData.toBuffer()) ||
            !data || data.executable || !data.owner.equals(LOADER) ||
            data.data.length <= 45 || data.data.readUInt32LE(0) !== 3 ||
            data.data.readBigUInt64LE(4) === 0n ||
            data.data.readBigUInt64LE(4) > BigInt(view.data.context.slot) ||
            hash(data.data) !== ledger.identity.programDataSha256) return fail(ledger);
      }
      if (!views[0]!.code.value!.data.equals(views[1]!.code.value!.data) ||
          !views[0]!.data.value!.data.equals(views[1]!.data.value!.data)) return fail(ledger);
    }
    const admission = ledger.exactCashoutRetry(cashoutKey, tx.serializeMessage(), {
      nowMs, observedBlockHeight: BigInt(Math.max(...heights)),
    });
    if (admission.status !== "signed" ||
        !admission.signedTransaction?.equals(bytes) ||
        admission.signatureHex !== row.signature_hex) return fail(ledger);
    return Object.freeze({ kind: "exact_retry", cashoutKey,
      signatureHex: row.signature_hex!, signedTransaction: Buffer.from(bytes) });
  } catch (error) {
    if (error instanceof V4CashoutRetryError) throw error;
    return fail(ledger);
  }
}

export async function sendPersistedV4Cashout(ledger: V4SponsorLedger,
  cashoutKey: string, primary: V4CashoutRetryRpc,
  audit: V4CashoutRetryRpc, network: "devnet" | "localnet",
  transport: V4SponsorSendTransport, nowMs = Date.now(),
  worker?: V4SponsorWorkerLock): Promise<V4CashoutSendResult> {
  requireV4SponsorExclusive(ledger, worker);
  const reviewed = await reviewExactV4CashoutRetry(ledger, cashoutKey,
    primary, audit, network, nowMs, worker);
  if (reviewed.kind !== "exact_retry") {
    return Object.freeze({ kind: reviewed.kind, cashoutKey });
  }
  const bytes = Buffer.from(reviewed.signedTransaction);
  const signature = Transaction.from(bytes).signature;
  if (!signature || signature.length !== 64 ||
      signature.toString("hex") !== reviewed.signatureHex) return fail(ledger);
  const expected = base58(signature);
  try { requireV4SponsorExclusive(ledger, worker); }
  catch {
    ledger.halt("V4 sponsor worker ownership lost before cashout broadcast; reconcile");
    throw new V4CashoutRetryError("V4 cashout retry: worker ownership lost");
  }
  try {
    const returned = await transport.sendRawTransaction(bytes,
      { skipPreflight: false, maxRetries: 0 });
    if (returned !== expected) {
      ledger.halt("V4 cashout sender returned a different signature; reconcile");
      throw new V4CashoutRetryError("V4 cashout retry: transport signature mismatch");
    }
    return Object.freeze({ kind: "submitted", cashoutKey, signature: expected });
  } catch (error) {
    if (ledger.haltReason()?.startsWith("V4 cashout sender returned")) throw error;
    return Object.freeze({ kind: "submission_unknown", cashoutKey, signature: expected });
  }
}

/** First broadcast only. The signer issues a one-use in-process capability
 * after durable persistence. Any later broadcast must use receipt-first retry. */
export async function sendFreshlySignedV4Cashout(ledger: V4SponsorLedger,
  cashoutKey: string, bytes: Buffer,
  clickBalance: CertifiedV4CashoutClickBalance,
  observedBlockHeight: bigint,
  transport: V4SponsorSendTransport, nowMs = Date.now(),
  worker?: V4SponsorWorkerLock): Promise<V4CashoutSendResult> {
  requireV4SponsorExclusive(ledger, worker);
  if (!worker) throw new V4CashoutRetryError("V4 cashout first send requires a worker");
  assertFreshV4CashoutClickBalance(ledger, clickBalance, worker);
  consumeFreshSignedV4Cashout(ledger, worker, cashoutKey, bytes);
  let signature: Buffer;
  try {
    const tx = Transaction.from(bytes);
    signature = tx.signature!;
    const admission = ledger.exactCashoutRetry(cashoutKey,
      tx.serializeMessage(), { nowMs, observedBlockHeight });
    if (!tx.serialize().equals(bytes) || !tx.verifySignatures() ||
        tx.signatures.length !== 2 ||
        tx.signatures[0]?.publicKey.toBase58() !== ledger.identity.sponsor ||
        !signature || signature.length !== 64 ||
        admission.status !== "signed" ||
        !admission.signedTransaction?.equals(bytes) ||
        admission.signatureHex !== signature.toString("hex")) return fail(ledger);
  } catch (error) {
    if (error instanceof V4CashoutRetryError) throw error;
    return fail(ledger);
  }
  const expected = base58(signature);
  try { requireV4SponsorExclusive(ledger, worker); }
  catch {
    ledger.halt("V4 sponsor worker ownership lost before cashout broadcast; reconcile");
    throw new V4CashoutRetryError("V4 cashout first send: worker ownership lost");
  }
  try {
    const returned = await transport.sendRawTransaction(bytes,
      { skipPreflight: false, maxRetries: 0 });
    if (returned !== expected) {
      ledger.halt("V4 cashout sender returned a different signature; reconcile");
      throw new V4CashoutRetryError("V4 cashout first send: transport signature mismatch");
    }
    return Object.freeze({ kind: "submitted", cashoutKey, signature: expected });
  } catch (error) {
    if (ledger.haltReason()?.startsWith("V4 cashout sender returned")) throw error;
    return Object.freeze({ kind: "submission_unknown", cashoutKey, signature: expected });
  }
}
