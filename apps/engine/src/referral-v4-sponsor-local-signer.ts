import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { dirname, isAbsolute } from "node:path";
import { performance } from "node:perf_hooks";
import { Keypair, Message, PublicKey, Transaction } from "@solana/web3.js";
import type { V4SponsorCloseAdmission, V4SponsorLedger,
  V4SponsorSigningContext }
  from "./referral-v4-sponsor-ledger.ts";
import { sponsorSignableV4Cashout, type PreparedV4CashoutFee }
  from "./referral-v4-cashout-lifecycle.ts";
import { sponsorSignableV4TransactionV1,
  type PreparedV4SponsorPlacementV1 }
  from "./referral-v4-sponsor-lifecycle.ts";
import { sponsorSignableV4UnboundTransactionV1,
  type PreparedV4UnboundPlacementV1 }
  from "./v4-unbound-play-lifecycle.ts";
import type { V4SponsorWorkerLock }
  from "./referral-v4-sponsor-worker-lock.ts";

const freshCashouts = new WeakMap<Buffer, {
  ledger: V4SponsorLedger; worker: V4SponsorWorkerLock;
  cashoutKey: string; operation: object; signedAt: number;
}>();

/** A one-use, process-local proof that these journaled bytes were just signed
 * in this same exclusive worker action. Restart and retry cannot obtain it. */
export function consumeFreshSignedV4Cashout(ledger: V4SponsorLedger,
  worker: V4SponsorWorkerLock, cashoutKey: string, bytes: Buffer): void {
  const operation = worker.operationIdentity(ledger.journalPath!);
  const fresh = freshCashouts.get(bytes);
  freshCashouts.delete(bytes);
  if (!fresh || fresh.ledger !== ledger || fresh.worker !== worker ||
      fresh.cashoutKey !== cashoutKey || fresh.operation !== operation ||
      performance.now() < fresh.signedAt ||
      performance.now() - fresh.signedAt > 2_000) {
    throw new Error("V4 cashout first send requires freshly journaled bytes");
  }
}

const hash = (value: Uint8Array) => createHash("sha256").update(value).digest("hex");
const CLOSE_DISC = createHash("sha256")
  .update("global:close_referral_play_bet_v4").digest().subarray(0, 8);

function withLocalSponsorKey<T>(ledger: V4SponsorLedger,
  worker: V4SponsorWorkerLock, keyPath: string,
  action: (keypair: Keypair) => T): T {
  if (!ledger.journalPath || !isAbsolute(keyPath)) {
    throw new Error("V4 local signer requires a persistent journal and absolute key path");
  }
  worker.assertExclusive(ledger.journalPath);
  const parent = lstatSync(dirname(keyPath));
  const file = lstatSync(keyPath);
  if (!parent.isDirectory() || parent.isSymbolicLink() ||
      (parent.mode & 0o077) !== 0 || !file.isFile() ||
      file.isSymbolicLink() || file.nlink !== 1 ||
      (file.mode & 0o077) !== 0) {
    throw new Error("V4 local signer key must be an owner-only regular file");
  }
  const encoded = readFileSync(keyPath);
  let keypair: Keypair;
  let secret: Uint8Array | null = null;
  try {
    const numbers = JSON.parse(encoded.toString("utf8")) as unknown;
    if (!Array.isArray(numbers) || numbers.length !== 64 ||
        numbers.some((byte) => !Number.isInteger(byte) || byte < 0 || byte > 255)) {
      throw Error("invalid key bytes");
    }
    secret = Uint8Array.from(numbers);
    numbers.fill(0);
    keypair = Keypair.fromSecretKey(secret);
  } catch {
    secret?.fill(0);
    throw new Error("V4 local signer key is unavailable or malformed");
  } finally { encoded.fill(0); }
  try {
    if (keypair.publicKey.toBase58() !== ledger.identity.sponsor) {
      throw new Error("V4 local signer key differs from journal sponsor");
    }
    return action(keypair);
  } finally {
    // Best effort in a JS process; do not treat this as hardware custody.
    keypair.secretKey.fill(0);
    secret?.fill(0);
  }
}

/** Check custody at startup while the same persistent worker lock is held.
 * Signing actions still reopen and recheck the file immediately before use. */
export function verifyLocalV4SponsorKey(ledger: V4SponsorLedger,
  worker: V4SponsorWorkerLock, keyPath: string): string {
  return withLocalSponsorKey(ledger, worker, keyPath,
    (keypair) => keypair.publicKey.toBase58());
}

/** Local Devnet signer adapter only. It cannot invent a transaction: the
 * lifecycle must have reserved a prepared placement in this process first.
 * Production custody should replace this file-based key adapter. */
export function signPreparedV4PlacementWithLocalKey(
  ledger: V4SponsorLedger, worker: V4SponsorWorkerLock,
  handle: PreparedV4SponsorPlacementV1, keyPath: string): Buffer {
  return withLocalSponsorKey(ledger, worker, keyPath, (keypair) => {
    const raw = sponsorSignableV4TransactionV1(handle);
    const tx = Transaction.from(raw);
    const originalMessage = tx.serializeMessage();
    const delegate = tx.signatures[1]?.signature;
    if (tx.signatures.length !== 2 ||
        tx.signatures[0]?.publicKey.toBase58() !== ledger.identity.sponsor ||
        tx.signatures[0].signature !== null || !delegate ||
        !tx.verifySignatures(false)) {
      throw new Error("V4 local signer candidate is not delegate-signed");
    }
    let signed = false;
    try {
      tx.partialSign(keypair);
      signed = true;
      const bytes = tx.serialize();
      if (!tx.verifySignatures() ||
          !tx.serializeMessage().equals(originalMessage) ||
          !tx.signatures[1]?.signature?.equals(delegate)) {
        throw new Error("V4 local signer changed a reviewed transaction");
      }
      worker.assertExclusive(ledger.journalPath!);
      return bytes;
    } catch {
      if (signed) ledger.halt("V4 local sponsor signature was not safely returned; reconcile");
      throw new Error("V4 local signer could not safely return signed bytes");
    }
  });
}

/** The unbound candidate uses the same sponsor custody boundary. Its
 * capability can only be minted by a certified two-provider admission. */
export function signPreparedV4UnboundWithLocalKey(
  ledger: V4SponsorLedger, worker: V4SponsorWorkerLock,
  handle: PreparedV4UnboundPlacementV1, keyPath: string): Buffer {
  return withLocalSponsorKey(ledger, worker, keyPath, (keypair) => {
    const raw = sponsorSignableV4UnboundTransactionV1(handle);
    const tx = Transaction.from(raw);
    const originalMessage = tx.serializeMessage();
    const delegate = tx.signatures[1]?.signature;
    if (tx.signatures.length !== 2 ||
        tx.signatures[0]?.publicKey.toBase58() !== ledger.identity.sponsor ||
        tx.signatures[0].signature !== null || !delegate ||
        !tx.verifySignatures(false)) {
      throw new Error("V4 unbound local signer candidate is not delegate-signed");
    }
    let signed = false;
    try {
      tx.partialSign(keypair);
      signed = true;
      const bytes = tx.serialize();
      if (!tx.verifySignatures() ||
          !tx.serializeMessage().equals(originalMessage) ||
          !tx.signatures[1]?.signature?.equals(delegate)) {
        throw new Error("V4 unbound local signer changed a reviewed transaction");
      }
      worker.assertExclusive(ledger.journalPath!);
      return bytes;
    } catch {
      if (signed) ledger.halt("V4 unbound local signature was not safely returned; reconcile");
      throw new Error("V4 unbound local signer could not safely return signed bytes");
    }
  });
}

/** Sign only the exact close message already reserved under this journal.
 * The caller must persist returned bytes before any sender receives them. */
export function signReservedV4CloseWithLocalKey(
  ledger: V4SponsorLedger, worker: V4SponsorWorkerLock,
  admission: V4SponsorCloseAdmission, message: Buffer, keyPath: string): Buffer {
  return withLocalSponsorKey(ledger, worker, keyPath, (keypair) => {
    ledger.snapshot();
    if (ledger.haltReason() !== null ||
        admission.status !== "reserved_unsigned" ||
        admission.messageSha256 !== hash(message)) {
      throw new Error("V4 local signer close is not a live reserved message");
    }
    const row = ledger.db.prepare(`SELECT status,message_sha256,placement_key
      FROM v4_sponsor_close_intents WHERE close_key=?`).get(admission.key) as {
        status: string; message_sha256: string; placement_key: string;
      } | undefined;
    const placed = row && ledger.db.prepare(`SELECT play_bet_address FROM v4_sponsor_intents
      WHERE intent_key=? AND status='finalized_success'`).get(row.placement_key) as
        { play_bet_address: string } | undefined;
    if (!row || row.status !== "reserved_unsigned" ||
        row.message_sha256 !== admission.messageSha256 || !placed) {
      throw new Error("V4 local signer close is not a live reserved message");
    }
    let tx: Transaction;
    try { tx = Transaction.populate(Message.from(message)); }
    catch { throw new Error("V4 local signer close message is malformed"); }
    const instruction = tx.instructions[0];
    const sponsor = keypair.publicKey;
    if (!tx.serializeMessage().equals(message) ||
        !tx.feePayer?.equals(sponsor) ||
        tx.compileMessage().header.numRequiredSignatures !== 1 ||
        tx.instructions.length !== 1 || !instruction ||
        !instruction.programId.equals(new PublicKey(ledger.identity.programId)) ||
        !instruction.data.equals(CLOSE_DISC) || instruction.keys.length !== 2 ||
        !instruction.keys[0]?.pubkey.equals(new PublicKey(placed.play_bet_address)) ||
        !instruction.keys[0].isWritable || instruction.keys[0].isSigner ||
        !instruction.keys[1]?.pubkey.equals(sponsor) ||
        !instruction.keys[1].isWritable || !instruction.keys[1].isSigner) {
      throw new Error("V4 local signer close differs from reviewed ABI");
    }
    let signed = false;
    try {
      tx.sign(keypair);
      signed = true;
      const bytes = tx.serialize();
      if (!tx.verifySignatures() || !tx.serializeMessage().equals(message)) {
        throw new Error("V4 local signer changed a reserved close");
      }
      worker.assertExclusive(ledger.journalPath!);
      return bytes;
    } catch {
      if (signed) ledger.halt("V4 local close signature was not safely returned; reconcile");
      throw new Error("V4 local signer could not safely return close bytes");
    }
  });
}

/** Source-only cashout signer. It returns bytes only after journal persistence;
 * a future sender may broadcast only those exact returned bytes. */
export function signClaimedV4CashoutWithLocalKey(
  ledger: V4SponsorLedger, worker: V4SponsorWorkerLock,
  handle: PreparedV4CashoutFee, keyPath: string,
  context: V4SponsorSigningContext): Buffer {
  return withLocalSponsorKey(ledger, worker, keyPath, (keypair) => {
    const raw = sponsorSignableV4Cashout(handle, ledger);
    const tx = Transaction.from(raw);
    const originalMessage = tx.serializeMessage();
    const delegate = tx.signatures[1]?.signature;
    if (tx.signatures.length !== 2 ||
        tx.signatures[0]?.publicKey.toBase58() !== ledger.identity.sponsor ||
        tx.signatures[0].signature !== null || !delegate ||
        !tx.verifySignatures(false)) {
      throw new Error("V4 local signer cashout is not delegate-signed");
    }
    let signed = false;
    try {
      tx.partialSign(keypair);
      signed = true;
      const bytes = tx.serialize();
      if (!tx.verifySignatures() ||
          !tx.serializeMessage().equals(originalMessage) ||
          !tx.signatures[1]?.signature?.equals(delegate)) {
        throw new Error("V4 local signer changed a reserved cashout");
      }
      worker.assertExclusive(ledger.journalPath!);
      const saved = ledger.recordSignedCashout(handle.admission.key, bytes, context);
      if (!saved.signedTransaction?.equals(bytes)) {
        throw new Error("V4 local signer journal returned different cashout bytes");
      }
      freshCashouts.set(bytes, { ledger, worker,
        cashoutKey: handle.admission.key,
        operation: worker.operationIdentity(ledger.journalPath!),
        signedAt: performance.now() });
      return bytes;
    } catch {
      if (signed) ledger.halt("V4 local cashout signature was not safely returned; reconcile");
      throw new Error("V4 local signer could not safely return cashout bytes");
    }
  });
}
