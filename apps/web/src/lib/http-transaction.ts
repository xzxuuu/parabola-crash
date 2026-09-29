import { utils } from "@coral-xyz/anchor";
import type { AnchorWallet } from "@solana/wallet-adapter-react";
import type { Connection, PublicKey, SignatureStatus, Transaction } from "@solana/web3.js";
import { isRateLimitError, retryRateLimited } from "./rpc-resilience.ts";

const CONFIRM_TIMEOUT_MS = 75_000;
const STATUS_POLL_MS = 3_000;
type WalletSendOptions = {
  sleep?: (ms: number) => Promise<void>;
  /** Reject a stale wallet/network scope before prompting and before the
   * first send. Once bytes may have been sent, exact-signature recovery wins. */
  assertCurrentContext?: () => void;
};

/** The wallet signed bytes, but the RPC could not establish whether they landed. */
export class UnknownSignedTransactionError extends Error {
  readonly signature: string;
  readonly lastValidBlockHeight: number;

  constructor(signature: string, lastValidBlockHeight: number, reason: string) {
    super(`Signed transaction ${signature} has unknown submission status: ${reason}. Check its on-chain status before retrying.`);
    this.name = "UnknownSignedTransactionError";
    this.signature = signature;
    this.lastValidBlockHeight = lastValidBlockHeight;
  }
}

function statusResult(status: SignatureStatus | null, signature: string): "confirmed" | "pending" {
  if (!status) return "pending";
  if (status.err) throw new Error(`Transaction ${signature} failed on-chain: ${JSON.stringify(status.err)}`);
  return status.confirmationStatus === "confirmed" || status.confirmationStatus === "finalized" ? "confirmed" : "pending";
}

/** HTTP-only confirmation: connection.confirmTransaction uses a WebSocket subscription. */
export async function confirmSignatureHttp(
  connection: Pick<Connection, "getSignatureStatuses" | "getBlockHeight">,
  signature: string,
  lastValidBlockHeight: number,
  options: { timeoutMs?: number; pollMs?: number; sleep?: (ms: number) => Promise<void>; now?: () => number } = {},
): Promise<void> {
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const deadline = now() + (options.timeoutMs ?? CONFIRM_TIMEOUT_MS);
  let polls = 0;
  let expired = false;
  while (now() < deadline) {
    try {
      const response = await connection.getSignatureStatuses([signature]);
      if (statusResult(response.value[0], signature) === "confirmed") return;
    } catch (error) {
      if (!isRateLimitError(error)) throw new Error(`Transaction ${signature} confirmation check failed: ${String(error)}`);
    }
    polls += 1;
    if (polls % 3 === 0) {
      try {
        expired = await connection.getBlockHeight("confirmed") > lastValidBlockHeight;
      } catch (error) {
        if (!isRateLimitError(error)) throw new Error(`Transaction ${signature} block-height check failed: ${String(error)}`);
      }
      if (expired) break;
    }
    await sleep(Math.min(options.pollMs ?? STATUS_POLL_MS, Math.max(0, deadline - now())));
  }
  // One archival lookup avoids calling a landed transaction failed when a public RPC lags.
  try {
    const finalStatus = await connection.getSignatureStatuses([signature], { searchTransactionHistory: true });
    if (statusResult(finalStatus.value[0], signature) === "confirmed") return;
  } catch (error) {
    if (!isRateLimitError(error)) throw new Error(`Transaction ${signature} final status check failed: ${String(error)}`);
  }
  throw new Error(`Transaction ${signature} was submitted but confirmation is unknown${expired ? " after blockhash expiry" : ""}. Check the signature in an explorer before retrying.`);
}

/** Sign and broadcast once. Confirmation can continue while another time-sensitive action opens. */
export async function broadcastWalletTransactionHttp(
  connection: Connection,
  wallet: AnchorWallet,
  owner: PublicKey,
  transaction: Transaction,
  options: WalletSendOptions = {},
): Promise<{ signature: string; lastValidBlockHeight: number }> {
  const { blockhash, lastValidBlockHeight } = await retryRateLimited(() => connection.getLatestBlockhash("confirmed"));
  transaction.feePayer = owner;
  transaction.recentBlockhash = blockhash;
  options.assertCurrentContext?.();
  const signed = await wallet.signTransaction(transaction);
  if (!signed.signature) throw new Error("Wallet did not sign the transaction.");
  const signature = utils.bytes.bs58.encode(signed.signature);
  const raw = signed.serialize();
  options.assertCurrentContext?.();
  let acknowledged = false;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const returned = await connection.sendRawTransaction(raw, { skipPreflight: false, preflightCommitment: "confirmed", maxRetries: 2 });
      if (returned !== signature) throw new Error("RPC returned a signature that differs from the wallet-signed transaction.");
      acknowledged = true;
      break;
    } catch (error) {
      // Any send error can arrive after acceptance. Query the exact signature before
      // deciding whether to resend; never ask the wallet for a second signature.
      let observedStatus: SignatureStatus | null = null;
      try {
        const status = await connection.getSignatureStatuses([signature]);
        observedStatus = status.value[0];
      } catch { /* Retry the same signed bytes; never request a second wallet signature. */ }
      if (observedStatus) {
        // A definitive on-chain error must not be converted into an "unknown" send.
        statusResult(observedStatus, signature);
        acknowledged = true;
        break;
      }
      if (!isRateLimitError(error) || attempt === 1) {
        throw new UnknownSignedTransactionError(signature, lastValidBlockHeight, String(error));
      }
      await (options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))))(2_500);
    }
  }
  if (!acknowledged) throw new UnknownSignedTransactionError(signature, lastValidBlockHeight, "RPC did not acknowledge it");
  return { signature, lastValidBlockHeight };
}

/** Existing complete-confirmation path for actions without a short gameplay window. */
export async function sendWalletTransactionHttp(
  connection: Connection,
  wallet: AnchorWallet,
  owner: PublicKey,
  transaction: Transaction,
  options: WalletSendOptions = {},
): Promise<string> {
  const { signature, lastValidBlockHeight } = await broadcastWalletTransactionHttp(connection, wallet, owner, transaction, options);
  await confirmSignatureHttp(connection, signature, lastValidBlockHeight);
  return signature;
}

/** Preserve the exact blockhash and message reviewed by a short-window
 * recovery builder. The wallet may sign it, but may not rewrite the quote. */
export async function sendPreparedWalletTransactionHttp(
  connection: Connection,
  wallet: AnchorWallet,
  owner: PublicKey,
  transaction: Transaction,
  lastValidBlockHeight: number,
  options: Pick<WalletSendOptions, "assertCurrentContext"> = {},
): Promise<string> {
  if (!transaction.feePayer?.equals(owner) ||
      !transaction.recentBlockhash ||
      !Number.isSafeInteger(lastValidBlockHeight) ||
      lastValidBlockHeight <= 0) {
    throw new Error("Prepared wallet transaction identity or lifetime is invalid.");
  }
  const message = transaction.serializeMessage();
  options.assertCurrentContext?.();
  const signed = await wallet.signTransaction(transaction);
  if (!signed.feePayer?.equals(owner) ||
      !signed.recentBlockhash ||
      !Buffer.from(signed.serializeMessage()).equals(Buffer.from(message)) ||
      !signed.signature || !signed.verifySignatures()) {
    throw new Error("Wallet changed or did not sign the reviewed transaction.");
  }
  const signature = utils.bytes.bs58.encode(signed.signature);
  const raw = signed.serialize();
  options.assertCurrentContext?.();
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const returned = await connection.sendRawTransaction(raw, {
        skipPreflight: false, preflightCommitment: "confirmed", maxRetries: 2,
      });
      if (returned !== signature) {
        throw new Error("RPC returned a different transaction signature.");
      }
      await confirmSignatureHttp(connection, signature, lastValidBlockHeight);
      return signature;
    } catch (error) {
      const status = await connection.getSignatureStatuses([signature]).catch(() => null);
      if (status?.value[0]) {
        statusResult(status.value[0], signature);
        await confirmSignatureHttp(connection, signature, lastValidBlockHeight);
        return signature;
      }
      if (!isRateLimitError(error) || attempt === 1) {
        throw new UnknownSignedTransactionError(signature,
          lastValidBlockHeight, String(error));
      }
    }
  }
  throw new UnknownSignedTransactionError(signature,
    lastValidBlockHeight, "RPC did not acknowledge it");
}
