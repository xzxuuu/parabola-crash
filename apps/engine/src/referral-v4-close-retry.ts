import { createHash } from "node:crypto";
import { Connection, PublicKey, Transaction } from "@solana/web3.js";
import { V4SponsorLedger } from "./referral-v4-sponsor-ledger.ts";
import { reconcileV4SponsorClose, type V4CloseReceiptResult, type V4CloseRpc }
  from "./referral-v4-close-proof.ts";
import { base58 } from "./referral-v4-sponsor-absence.ts";
import type { V4SponsorSendTransport } from "./referral-v4-sponsor-sender.ts";
import { requireV4SponsorExclusive, type V4SponsorWorkerLock }
  from "./referral-v4-sponsor-worker-lock.ts";

/** Source-only receipt-first review. This returns saved close bytes but has no
 * signer, transport, or live V2 route. One exclusive worker must coordinate
 * retries with absence scans before any production sender uses this result. */
export type V4CloseRetryRpc = V4CloseRpc & Pick<Connection,
  "getAccountInfoAndContext" | "isBlockhashValid">;
export type V4CloseRetryResult =
  | Readonly<{ kind: "finalized_success" | "finalized_failure";
      result: V4CloseReceiptResult }>
  | Readonly<{ kind: "exact_retry"; closeKey: string;
      signatureHex: string; signedTransaction: Buffer }>;
export type V4CloseSendResult = Readonly<
  | { kind: "submitted" | "submission_unknown"; closeKey: string;
      signature: string }
  | { kind: "finalized_success" | "finalized_failure"; closeKey: string }
>;

export class V4CloseRetryError extends Error {}
const LOADER = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
const hash = (value: Uint8Array) => createHash("sha256").update(value).digest("hex");
const decimal = (value: string): bigint => {
  if (!/^(0|[1-9][0-9]*)$/.test(value)) throw Error("invalid journal integer");
  return BigInt(value);
};
function scanHalt(ledger: V4SponsorLedger): boolean {
  const reason = ledger.haltReason();
  return !!reason && (reason.startsWith("V4 sponsor absence proof in progress") ||
    reason.startsWith("V4 sponsor close absence proof in progress") ||
    reason.startsWith("V4 sponsor cashout absence proof in progress"));
}
function fail(ledger: V4SponsorLedger): never {
  const reason = ledger.haltReason();
  if (reason === null || reason ===
      "unfinalized placement, close, or cashout intent after restart; reconcile on chain") {
    ledger.halt("V4 close retry evidence is incomplete; manual reconciliation required");
  }
  throw new V4CloseRetryError("V4 close retry: exact saved-byte retry unavailable");
}

/** A missing finalized receipt is not a clearance to create new bytes. The
 * only retry is the existing signed transaction, and only while its original
 * blockhash and both views of the deployed program remain valid. */
export async function reviewExactV4CloseRetryV1(ledger: V4SponsorLedger,
  closeKey: string, primary: V4CloseRetryRpc, audit: V4CloseRetryRpc,
  network: "devnet" | "localnet", nowMs = Date.now()): Promise<V4CloseRetryResult> {
  const rpcs = [primary, audit] as const;
  const receipt = await reconcileV4SponsorClose(ledger, closeKey, primary, audit,
    network, nowMs);
  if (receipt.kind !== "pending") {
    return Object.freeze({ kind: receipt.kind, result: receipt });
  }
  if (scanHalt(ledger)) return fail(ledger);
  try {
    const row = ledger.db.prepare(`SELECT status,signed_transaction,signed_sha256,
      signature_hex,message_sha256,last_valid_block_height,observed_slot
      FROM v4_sponsor_close_intents WHERE close_key=?`).get(closeKey) as {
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
        tx.signatures.length !== 1 ||
        tx.signatures[0]?.publicKey.toBase58() !== ledger.identity.sponsor ||
        tx.signatures[0]?.signature?.toString("hex") !== row.signature_hex ||
        hash(bytes) !== row.signed_sha256 ||
        hash(tx.serializeMessage()) !== row.message_sha256 || !tx.recentBlockhash) {
      return fail(ledger);
    }
    const expiry = decimal(row.last_valid_block_height);
    const observed = decimal(row.observed_slot);
    const [heights, slots, valid] = await Promise.all([
      Promise.all(rpcs.map((rpc) => rpc.getBlockHeight("processed"))),
      Promise.all(rpcs.map((rpc) => rpc.getSlot("processed"))),
      Promise.all(rpcs.map((rpc) => rpc.isBlockhashValid(tx.recentBlockhash!,
        { commitment: "processed" }))),
    ]);
    if ([...heights, ...slots].some((value) =>
          !Number.isSafeInteger(value) || value < 0) ||
        Math.abs(heights[0]! - heights[1]!) > 2 ||
        Math.abs(slots[0]! - slots[1]!) > 2 ||
        heights.some((value) => BigInt(value) > expiry) ||
        slots.some((value) => BigInt(value) < observed) ||
        valid.some((value) => !value.value ||
          !Number.isSafeInteger(value.context.slot) ||
          value.context.slot < Math.max(...slots))) return fail(ledger);
    const program = new PublicKey(ledger.identity.programId);
    const [programData] = PublicKey.findProgramAddressSync([program.toBuffer()], LOADER);
    for (const commitment of ["finalized", "processed"] as const) {
      const config = commitment === "processed"
        ? { commitment, minContextSlot: Math.max(...slots) } : commitment;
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
              (view.code.context.slot < Math.max(...slots) ||
                view.data.context.slot < Math.max(...slots))) ||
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
          !views[0]!.data.value!.data.equals(views[1]!.data.value!.data)) {
        return fail(ledger);
      }
    }
    const admission = ledger.exactCloseRetry(closeKey, tx.serializeMessage(), {
      nowMs, observedBlockHeight: BigInt(Math.max(...heights)),
    });
    if (admission.status !== "signed" ||
        !admission.signedTransaction?.equals(bytes) ||
        admission.signatureHex !== row.signature_hex) return fail(ledger);
    return Object.freeze({ kind: "exact_retry", closeKey,
      signatureHex: row.signature_hex!, signedTransaction: Buffer.from(bytes) });
  } catch (error) {
    if (error instanceof V4CloseRetryError) throw error;
    return fail(ledger);
  }
}

/** Broadcast only the journaled, receipt-first reviewed close. A transport
 * timeout may follow acceptance, so it never frees the fee or PlayBet rent. */
export async function sendPersistedV4SponsorCloseV1(ledger: V4SponsorLedger,
  closeKey: string, primary: V4CloseRetryRpc, audit: V4CloseRetryRpc,
  network: "devnet" | "localnet", transport: V4SponsorSendTransport,
  nowMs = Date.now(), worker?: V4SponsorWorkerLock): Promise<V4CloseSendResult> {
  requireV4SponsorExclusive(ledger, worker);
  const reviewed = await reviewExactV4CloseRetryV1(ledger, closeKey,
    primary, audit, network, nowMs);
  if (reviewed.kind !== "exact_retry") {
    return Object.freeze({ kind: reviewed.kind, closeKey });
  }
  const saved = Buffer.from(reviewed.signedTransaction);
  const signature = Transaction.from(saved).signature;
  if (!signature || signature.length !== 64 ||
      signature.toString("hex") !== reviewed.signatureHex) {
    ledger.halt("V4 close sender journal signature mismatch; manual reconciliation required");
    throw new V4CloseRetryError("V4 close retry: persisted signature mismatch");
  }
  const expected = base58(signature);
  try { requireV4SponsorExclusive(ledger, worker); }
  catch {
    ledger.halt("V4 sponsor worker ownership lost before close broadcast; reconcile");
    throw new V4CloseRetryError("V4 close retry: worker ownership lost before broadcast");
  }
  try {
    const returned = await transport.sendRawTransaction(Buffer.from(saved),
      { skipPreflight: false, maxRetries: 0 });
    if (returned !== expected) {
      ledger.halt("V4 close sender returned a different signature; manual reconciliation required");
      throw new V4CloseRetryError("V4 close retry: transport signature mismatch");
    }
    return Object.freeze({ kind: "submitted", closeKey, signature: expected });
  } catch (error) {
    if (ledger.haltReason()?.startsWith("V4 close sender returned a different signature")) {
      throw error;
    }
    return Object.freeze({ kind: "submission_unknown", closeKey, signature: expected });
  }
}
