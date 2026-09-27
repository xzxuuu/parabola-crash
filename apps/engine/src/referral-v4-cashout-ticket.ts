import { createHash } from "node:crypto";
import { Transaction } from "@solana/web3.js";
import { assertFreshCertifiedV4CashoutQuote,
  type V4CashoutQuote } from "./referral-v4-cashout-quote.ts";

/** A background-prepared, single-use delegate-signed request. This is not a
 * sponsor signature or fee reservation. Only a trusted engine slot/height
 * reader may supply the click-time values, followed by the exclusive worker. */
export class V4CashoutTicketError extends Error {}
const fail = (reason: string): never => {
  throw new V4CashoutTicketError(`V4 cashout ticket: ${reason}`);
};
const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
export type ClaimedV4CashoutTicket = Readonly<{
  quote: V4CashoutQuote; delegateSignedBytes: Buffer;
}>;
const claimed = new WeakMap<ClaimedV4CashoutTicket, string>();
export function assertClaimedV4CashoutTicket(value: ClaimedV4CashoutTicket): void {
  if (!value || !(value.delegateSignedBytes instanceof Uint8Array) ||
      claimed.get(value) !== digest(value.delegateSignedBytes)) {
    fail("ticket claim was not produced intact by this process");
  }
  assertFreshCertifiedV4CashoutQuote(value.quote);
}
const curve = (elapsed: bigint) => {
  const raw = 10_000n + 100n * elapsed + 3n * elapsed * elapsed;
  return raw > 1_000_000n ? 1_000_000n : raw;
};

function assertWindow(quote: V4CashoutQuote, currentSlot: bigint,
  currentBlockHeight: bigint): void {
  if (typeof currentSlot !== "bigint" ||
      typeof currentBlockHeight !== "bigint" ||
      currentSlot < quote.observedSlot ||
      currentBlockHeight < quote.observedBlockHeight ||
      currentSlot <= quote.roundStartSlot ||
      currentSlot + quote.minimumRemainingSlots > quote.roundEndSlot ||
      currentSlot + quote.minimumRemainingSlots > quote.sessionExpiresAtSlot ||
      curve(currentSlot + quote.minimumRemainingSlots - quote.roundStartSlot) >
        BigInt(quote.maxCashoutBps) ||
      currentBlockHeight + quote.minimumRemainingBlockHeights >=
        quote.lastValidBlockHeight) {
    fail("ticket is stale or beyond the on-chain cashout window");
  }
}

/** Recheck a consumed claim after a slow click-time RPC read and before a
 * sponsor fee is reserved. This does not issue a second claim or new bytes. */
export function assertClaimedV4CashoutTicketWindow(
  claim: ClaimedV4CashoutTicket, currentSlot: bigint,
  currentBlockHeight: bigint): void {
  assertClaimedV4CashoutTicket(claim);
  assertWindow(claim.quote, currentSlot, currentBlockHeight);
}

export class SourceOnlyV4CashoutTicket {
  private readonly quote: V4CashoutQuote;
  private readonly delegateSignedBytes: Buffer;
  private readonly signedDigest: string;
  private spent = false;

  constructor(quote: V4CashoutQuote, delegateSignedBytes: Uint8Array) {
    assertFreshCertifiedV4CashoutQuote(quote);
    if (!(delegateSignedBytes instanceof Uint8Array) ||
        delegateSignedBytes.length === 0 || delegateSignedBytes.length > 1_232) {
      fail("delegate transaction bytes are invalid");
    }
    let tx: Transaction;
    try { tx = Transaction.from(Buffer.from(delegateSignedBytes)); }
    catch { throw new V4CashoutTicketError("V4 cashout ticket: delegate transaction is malformed"); }
    if (!tx.serialize({ requireAllSignatures: false, verifySignatures: false })
      .equals(Buffer.from(delegateSignedBytes)) ||
        !tx.serializeMessage().equals(quote.inspected.message) ||
        tx.recentBlockhash !== quote.inspected.recentBlockhash ||
        tx.signatures.length !== 2 || tx.signatures[0]?.signature !== null ||
        !tx.signatures[1]?.signature || !tx.verifySignatures(false)) {
      fail("delegate signature or message differs from the verified quote");
    }
    this.quote = quote;
    this.delegateSignedBytes = Buffer.from(delegateSignedBytes);
    this.signedDigest = digest(this.delegateSignedBytes);
  }

  get identity(): Readonly<{ round: string; playBet: string;
      owner: string; delegate: string; signedTransactionSha256: string }> {
    return Object.freeze({ round: this.quote.inspected.round,
      playBet: this.quote.inspected.playBet, owner: this.quote.inspected.owner,
      delegate: this.quote.inspected.delegate,
      signedTransactionSha256: this.signedDigest });
  }

  /** Claim a prepared request once. If it cannot pass a fresh trusted slot and
   * height check, discard and prepare a new ticket; never change this message. */
  claim(currentSlot: bigint, currentBlockHeight: bigint): ClaimedV4CashoutTicket {
    if (this.spent) fail("ticket was already claimed");
    this.spent = true;
    assertFreshCertifiedV4CashoutQuote(this.quote);
    if (digest(this.delegateSignedBytes) !== this.signedDigest) {
      fail("prepared transaction bytes changed");
    }
    assertWindow(this.quote, currentSlot, currentBlockHeight);
    const result = Object.freeze({ quote: this.quote,
      delegateSignedBytes: Buffer.from(this.delegateSignedBytes) });
    claimed.set(result, digest(result.delegateSignedBytes));
    return result;
  }
}
