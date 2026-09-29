import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";
import { PublicKey, Transaction } from "@solana/web3.js";
import { base58 } from "./referral-v4-sponsor-absence.ts";
import type { V4CashoutReview } from "./referral-v4-cashout-quote.ts";
import type { V4SponsorPlacementPins } from "./referral-v4-sponsor-gateway.ts";
import type { V4SponsorLedger } from "./referral-v4-sponsor-ledger.ts";
import type { V4SponsorSerialWorker }
  from "./referral-v4-sponsor-serial-worker.ts";
import { SourceOnlyV4CashoutClickAuth,
  type V4CashoutClickChallenge, type V4CashoutClickScope }
  from "./referral-v4-cashout-click-auth.ts";
import { SourceOnlyV4CashoutTicket }
  from "./referral-v4-cashout-ticket.ts";

/** Source-only gateway boundary. Trusted server configuration supplies the
 * pins and review policy. Browser input is limited to an already journaled
 * placement key, round id, delegate-signed transaction, and click proof. */
type TicketWorker = Pick<V4SponsorSerialWorker,
  "prepareCashoutTicket" | "cashout"> & {
    reconcilePlacement?: (key: string) => Promise<{ kind: string }>;
  };
type PlacementRow = { owner: string; round: string;
  route_kind: "referral" | "unbound";
  play_bet_address: string; status: string };
type Entry = { ticket: SourceOnlyV4CashoutTicket;
  scope: V4CashoutClickScope; prepared: V4PreparedCashout;
  expiresAtMono: number };
export type V4PreparedCashout = V4CashoutClickChallenge & Readonly<{
  round: string; playBet: string; owner: string; delegate: string;
  signedTransactionSha256: string;
}>;
export type V4CashoutAttemptStatus = Readonly<
  | { kind: "none" | "processing" }
  | { kind: "reserved_unsigned" | "signed" | "finalized_success" |
      "finalized_failure" | "proven_absent";
      cashoutKey: string; signature: string | null }
>;
export type V4CashoutCapabilities = Readonly<{
  version: 4; enabled: boolean; programId: string; genesisHash: string;
  sponsor: string; programDataSha256: string; idlSha256: string;
}>;
type OfferStage = "admission" | "placement receipt" | "candidate" |
  "cached ticket" | "pending quote" | "quote" | "ticket issue";
export type V4CashoutOfferTiming = Readonly<{
  event: "v4_cashout_ticket_offer_timing"; stage: OfferStage;
  outcome: "ready" | "cached" | "shared" | "unavailable";
  elapsedMs: number; receiptMs: number; quoteMs: number;
}>;
type OfferProgress = { stage: OfferStage;
  outcome: Exclude<V4CashoutOfferTiming["outcome"], "unavailable">;
  receiptMs: number; quoteMs: number };
const elapsed = (startedAt: number) => Math.max(0,
  Math.round(performance.now() - startedAt));

const MAX_ENTRIES = 4_096;
const MAX_INFLIGHT_QUOTES = 32;
const ENTRY_TTL_MS = 20_000;

export class SourceOnlyV4CashoutTicketPool {
  private readonly ledger: V4SponsorLedger;
  private readonly worker: TicketWorker;
  /** One previous ticket survives refresh delivery, so a click in flight can
   * still use the challenge the browser has actually received. */
  private readonly entries = new Map<string, Map<string, Entry>>();
  private readonly generations = new Map<string, number>();
  private readonly pending = new Map<string, { digest: string; roundId: bigint;
    job: Promise<V4PreparedCashout> }>();
  private readonly auth = new SourceOnlyV4CashoutClickAuth();
  private inflightQuotes = 0;
  private readonly inflightClicks = new Set<string>();
  private readonly pins: V4SponsorPlacementPins;
  private readonly review: V4CashoutReview;
  private readonly observeOfferTiming?: (timing: V4CashoutOfferTiming) => void;

  constructor(ledger: V4SponsorLedger, worker: TicketWorker,
    pins: V4SponsorPlacementPins, review: V4CashoutReview,
    observeOfferTiming?: (timing: V4CashoutOfferTiming) => void) {
    if (!ledger.journalPath ||
        ledger.identity.programId !== pins.programId.toBase58() ||
        ledger.identity.genesisHash !== pins.genesisHash ||
        ledger.identity.programDataSha256 !== pins.programDataSha256) {
      throw new Error("V4 cashout pool differs from the persistent sponsor journal");
    }
    this.ledger = ledger;
    this.worker = worker;
    this.pins = Object.freeze({ ...pins,
      programId: new PublicKey(pins.programId),
      idlBytes: Uint8Array.from(pins.idlBytes) });
    this.review = Object.freeze({ ...review });
    this.observeOfferTiming = observeOfferTiming;
  }

  capabilities(): V4CashoutCapabilities {
    return Object.freeze({ version: 4, enabled: true,
      programId: this.pins.programId.toBase58(),
      genesisHash: this.pins.genesisHash,
      sponsor: this.ledger.identity.sponsor,
      programDataSha256: this.pins.programDataSha256,
      idlSha256: this.pins.idlSha256 });
  }

  private placement(key: string): PlacementRow {
    if (typeof key !== "string" || key.length === 0 || key.length > 512) {
      throw new Error("V4 cashout placement key is invalid");
    }
    const row = this.ledger.db.prepare(`SELECT owner,round,play_bet_address,
      route_kind,status
      FROM v4_sponsor_intents WHERE intent_key=?`).get(key) as
      PlacementRow | undefined;
    if (!row || row.status !== "finalized_success" ||
        (row.route_kind !== "referral" && row.route_kind !== "unbound")) {
      throw new Error("V4 cashout requires a finalized sponsored placement");
    }
    const pending = this.ledger.db.prepare(`SELECT 1 FROM
      v4_sponsor_cashout_intents WHERE placement_key=?
      AND status IN ('reserved_unsigned','signed') LIMIT 1`).get(key);
    if (pending) throw new Error("V4 cashout already has an unresolved attempt");
    return row;
  }

  private async placementAfterReceipt(key: string): Promise<PlacementRow> {
    const pending = this.ledger.db.prepare(`SELECT status FROM
      v4_sponsor_intents WHERE intent_key=?`).get(key) as
      { status: string } | undefined;
    if (pending?.status === "signed") {
      if (!this.worker.reconcilePlacement) {
        throw new Error("V4 cashout placement receipt is unavailable");
      }
      const result = await this.worker.reconcilePlacement(key);
      if (result.kind !== "finalized_success") {
        throw new Error("V4 cashout requires a finalized sponsored placement");
      }
    }
    return this.placement(key);
  }

  private prune(): void {
    const now = performance.now();
    for (const [key, tickets] of this.entries) {
      for (const [nonce, entry] of tickets) {
        if (now >= entry.expiresAtMono) {
          tickets.delete(nonce);
          this.auth.revokeNonce(nonce);
        }
      }
      if (tickets.size === 0) this.remove(key, false);
    }
  }

  private remove(key: string, invalidatePending = true): void {
    this.entries.delete(key);
    this.auth.revoke(key);
    if (invalidatePending || !this.pending.has(key)) this.generations.delete(key);
  }

  async offer(placementKey: string, roundId: bigint,
    delegateSignedTransaction: Uint8Array): Promise<V4PreparedCashout> {
    const startedAt = performance.now();
    const progress: OfferProgress = { stage: "admission", outcome: "ready",
      receiptMs: 0, quoteMs: 0 };
    let outcome: V4CashoutOfferTiming["outcome"] = "unavailable";
    try {
      const result = await this.produceOffer(placementKey, roundId,
        delegateSignedTransaction, progress);
      outcome = progress.outcome;
      return result;
    } finally {
      const timing = Object.freeze({ event: "v4_cashout_ticket_offer_timing" as const,
        ...progress, outcome, elapsedMs: elapsed(startedAt) });
      // Fixed stages and durations reveal a stalled receipt gate without
      // including placement identity, transaction bytes, or provider URLs.
      try { this.observeOfferTiming?.(timing); } catch { /* Logging is observational. */ }
    }
  }

  private async produceOffer(placementKey: string, roundId: bigint,
    delegateSignedTransaction: Uint8Array,
    progress: OfferProgress): Promise<V4PreparedCashout> {
    this.prune();
    if (this.ledger.haltReason() !== null ||
        this.inflightClicks.has(placementKey) ||
        (this.entries.size >= MAX_ENTRIES && !this.entries.has(placementKey))) {
      throw new Error("V4 cashout ticket preparation is unavailable");
    }
    progress.stage = "placement receipt";
    const receiptStartedAt = performance.now();
    let row: PlacementRow;
    try { row = await this.placementAfterReceipt(placementKey); }
    finally { progress.receiptMs = elapsed(receiptStartedAt); }
    progress.stage = "candidate";
    if (typeof roundId !== "bigint" || roundId < 0n ||
        roundId > 0xffff_ffff_ffff_ffffn) {
      throw new Error("V4 cashout round id is invalid");
    }
    const id = Buffer.alloc(8); id.writeBigUInt64LE(roundId);
    const [round] = PublicKey.findProgramAddressSync([Buffer.from("round"), id],
      this.pins.programId);
    if (round.toBase58() !== row.round) {
      throw new Error("V4 cashout round differs from the sponsored placement");
    }
    let delegate: PublicKey;
    try {
      const signed = Transaction.from(Buffer.from(delegateSignedTransaction));
      delegate = signed.signatures[1]!.publicKey;
    } catch { throw new Error("V4 cashout delegate-signed transaction is malformed"); }
    const expected = { sponsor: new PublicKey(this.ledger.identity.sponsor),
      owner: new PublicKey(row.owner), delegate, roundId,
      routeKind: row.route_kind };
    const digest = createHash("sha256").update(delegateSignedTransaction).digest("hex");
    const now = performance.now();
    const cached = [...(this.entries.get(placementKey)?.values() ?? [])]
      .find((entry) => entry.scope.signedTransactionSha256 === digest &&
        entry.expiresAtMono - now > 2_000 &&
        entry.prepared.expiresAtMs - Date.now() > 2_000);
    if (cached) {
      progress.stage = "cached ticket";
      progress.outcome = "cached";
      return cached.prepared;
    }
    const pending = this.pending.get(placementKey);
    if (pending?.digest === digest && pending.roundId === roundId) {
      progress.stage = "pending quote";
      progress.outcome = "shared";
      return pending.job;
    }
    if (this.inflightQuotes >= MAX_INFLIGHT_QUOTES) {
      throw new Error("V4 cashout ticket preparation is unavailable");
    }
    const generation = (this.generations.get(placementKey) ?? 0) + 1;
    this.generations.set(placementKey, generation);
    this.inflightQuotes++;
    const job = (async () => {
      try {
        progress.stage = "quote";
        const quoteStartedAt = performance.now();
        let ticket: SourceOnlyV4CashoutTicket;
        try { ticket = await this.worker.prepareCashoutTicket(
          delegateSignedTransaction, this.pins, expected, this.review); }
        finally { progress.quoteMs = elapsed(quoteStartedAt); }
        progress.stage = "ticket issue";
        const identity = ticket.identity;
        if (this.ledger.haltReason() !== null) {
          throw new Error("V4 cashout sponsor journal halted during ticket preparation");
        }
        if (this.generations.get(placementKey) !== generation) {
          throw new Error("V4 cashout ticket was superseded by a newer refresh");
        }
        const current = this.placement(placementKey);
        if (current.owner !== row.owner || current.round !== row.round ||
            current.route_kind !== row.route_kind ||
            current.play_bet_address !== row.play_bet_address ||
            identity.owner !== row.owner || identity.round !== row.round ||
            identity.playBet !== row.play_bet_address ||
            identity.delegate !== delegate.toBase58() ||
            identity.signedTransactionSha256 !== digest) {
          throw new Error("V4 cashout ticket differs from the sponsored placement");
        }
        if (this.entries.size >= MAX_ENTRIES && !this.entries.has(placementKey)) {
          throw new Error("V4 cashout ticket capacity reached");
        }
        const scope = Object.freeze({ placementKey, ...identity });
        const challenge = this.auth.issue(scope);
        const prepared = Object.freeze({ ...challenge, ...identity });
        const tickets = this.entries.get(placementKey) ?? new Map<string, Entry>();
        if (tickets.size >= 2) {
          const oldest = tickets.keys().next().value!;
          tickets.delete(oldest);
          this.auth.revokeNonce(oldest);
        }
        tickets.set(challenge.nonce, { ticket, scope, prepared,
          expiresAtMono: performance.now() + ENTRY_TTL_MS });
        this.entries.set(placementKey, tickets);
        return prepared;
      } finally {
        this.inflightQuotes--;
      }
    })();
    this.pending.set(placementKey, { digest, roundId, job });
    try { return await job; }
    finally {
      if (this.pending.get(placementKey)?.job === job) {
        this.pending.delete(placementKey);
        if (this.generations.get(placementKey) === generation &&
            !this.entries.has(placementKey)) this.generations.delete(placementKey);
      }
    }
  }

  async click(placementKey: string, nonce: string,
    delegateSignatureBase64url: string) {
    this.prune();
    const entry = this.entries.get(placementKey)?.get(nonce);
    if (!entry || performance.now() >= entry.expiresAtMono) {
      throw new Error("V4 cashout ticket is unavailable or expired");
    }
    if (this.ledger.haltReason() !== null) {
      throw new Error("V4 cashout sponsor journal is halted");
    }
    this.placement(placementKey);
    this.auth.consume(nonce, delegateSignatureBase64url, entry.scope);
    this.remove(placementKey);
    this.inflightClicks.add(placementKey);
    try { return await this.worker.cashout(placementKey, entry.ticket); }
    finally { this.inflightClicks.delete(placementKey); }
  }

  /** A cashout request being finalized is not a paid win. The PlayBet and
   * round settlement must still be checked on-chain by the client. */
  status(placementKey: string): V4CashoutAttemptStatus {
    if (typeof placementKey !== "string" || placementKey.length === 0 ||
        placementKey.length > 512) {
      throw new Error("V4 cashout placement key is invalid");
    }
    if (this.inflightClicks.has(placementKey)) {
      return Object.freeze({ kind: "processing" });
    }
    const row = this.ledger.db.prepare(`SELECT cashout_key,status,signature_hex
      FROM v4_sponsor_cashout_intents WHERE placement_key=?
      ORDER BY attempt DESC LIMIT 1`).get(placementKey) as
      { cashout_key: string; status: string; signature_hex: string | null } | undefined;
    if (!row) return Object.freeze({ kind: "none" });
    if (!["reserved_unsigned", "signed", "finalized_success",
      "finalized_failure", "proven_absent"].includes(row.status) ||
        (row.signature_hex !== null &&
          !/^[0-9a-f]{128}$/.test(row.signature_hex))) {
      throw new Error("V4 cashout journal status is inconsistent");
    }
    return Object.freeze({ kind: row.status as Exclude<
      V4CashoutAttemptStatus["kind"], "none" | "processing">,
      cashoutKey: row.cashout_key,
      signature: row.signature_hex
        ? base58(Buffer.from(row.signature_hex, "hex")) : null });
  }

  discard(placementKey: string): void { this.remove(placementKey); }
}
