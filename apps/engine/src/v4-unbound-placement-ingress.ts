import { createHash } from "node:crypto";
import { PublicKey, Transaction } from "@solana/web3.js";
import { DEVNET_GENESIS_HASH, DEVNET_PROGRAM_ID } from "./cluster.ts";
import { base58 } from "./referral-v4-sponsor-absence.ts";
import { V4PlacementInputError, type V4PlacementRequest,
  type V4PlacementAttemptStatus } from "./referral-v4-placement-ingress.ts";
import type { V4SponsorPlacementPins }
  from "./referral-v4-sponsor-gateway.ts";
import { V4_UNBOUND_CAMPAIGN, v4SponsorIntentKey,
  type V4SponsorLedger, type V4SponsorIntentStatus }
  from "./referral-v4-sponsor-ledger.ts";
import type { V4SponsorSerialWorker }
  from "./referral-v4-sponsor-serial-worker.ts";
import type { V4CashoutCapabilities }
  from "./referral-v4-cashout-ticket-pool.ts";
import type { V4UnboundQuoteReview }
  from "./v4-unbound-play-quote.ts";

/** The browser chooses wager bytes, never the route or campaign. A trusted
 * round read is only a candidate; placeUnbound performs the two-RPC proof. */
export type V4UnboundPlacementWitness = Readonly<Pick<V4UnboundQuoteReview,
  "roundStartSlot" | "roundEndSlot" | "seedCommitment">>;
export type V4UnboundPlacementResolver = (owner: PublicKey,
  roundId: bigint) => Promise<V4UnboundPlacementWitness>;
type Worker = Pick<V4SponsorSerialWorker, "placeUnbound">;
const U64_MAX = 0xffff_ffff_ffff_ffffn;
function decimal(value: unknown, label: string, positive = false): bigint {
  if (typeof value !== "string" || !/^(0|[1-9][0-9]*)$/.test(value)) {
    throw new V4PlacementInputError(`V4 unbound ${label} is invalid`);
  }
  const result = BigInt(value);
  if (result > U64_MAX || positive && result === 0n) {
    throw new V4PlacementInputError(`V4 unbound ${label} is invalid`);
  }
  return result;
}
function address(value: unknown): PublicKey {
  try {
    const key = new PublicKey(value as string);
    if (typeof value === "string" && value.length >= 32 &&
        value.length <= 44 && key.toBase58() === value &&
        !key.equals(PublicKey.default)) return key;
  } catch { /* Report a bounded error. */ }
  throw new V4PlacementInputError("V4 unbound owner is invalid");
}

export class SourceOnlyV4UnboundPlacementIngress {
  private readonly ledger: V4SponsorLedger;
  private readonly pins: V4SponsorPlacementPins;
  private readonly sponsor: PublicKey;
  private readonly worker: Worker;
  private readonly resolveWitness: V4UnboundPlacementResolver;
  private readonly canAdmit: () => boolean;
  private readonly inflight = new Set<string>();

  constructor(input: { ledger: V4SponsorLedger; worker: Worker;
    pins: V4SponsorPlacementPins; resolveWitness: V4UnboundPlacementResolver;
    canAdmit: () => boolean }) {
    const { ledger, pins } = input;
    if (!ledger.journalPath || ledger.identity.genesisHash !== DEVNET_GENESIS_HASH ||
        ledger.identity.programId !== DEVNET_PROGRAM_ID ||
        pins.genesisHash !== DEVNET_GENESIS_HASH ||
        pins.programId?.toBase58() !== DEVNET_PROGRAM_ID ||
        ledger.identity.programDataSha256 !== pins.programDataSha256 ||
        !/^[0-9a-f]{64}$/.test(pins.programDataSha256) ||
        !/^[0-9a-f]{64}$/.test(pins.idlSha256) ||
        !(pins.idlBytes instanceof Uint8Array) ||
        createHash("sha256").update(pins.idlBytes).digest("hex") !== pins.idlSha256 ||
        !Object.hasOwn(ledger.limits.campaigns, V4_UNBOUND_CAMPAIGN) ||
        typeof input.worker?.placeUnbound !== "function" ||
        typeof input.resolveWitness !== "function" ||
        typeof input.canAdmit !== "function") {
      throw new Error("V4 unbound ingress configuration is invalid");
    }
    this.ledger = ledger;
    this.pins = Object.freeze({ ...pins,
      programId: new PublicKey(pins.programId),
      idlBytes: Uint8Array.from(pins.idlBytes) });
    this.sponsor = new PublicKey(ledger.identity.sponsor);
    this.worker = input.worker;
    this.resolveWitness = input.resolveWitness;
    this.canAdmit = input.canAdmit;
  }

  capabilities(): V4CashoutCapabilities {
    return Object.freeze({ version: 4, enabled: this.canAdmit(),
      programId: this.pins.programId.toBase58(),
      genesisHash: this.pins.genesisHash,
      sponsor: this.sponsor.toBase58(),
      programDataSha256: this.pins.programDataSha256,
      idlSha256: this.pins.idlSha256 });
  }

  private intentKey(owner: PublicKey, roundId: bigint): string {
    const seed = Buffer.alloc(8);
    seed.writeBigUInt64LE(roundId);
    const round = PublicKey.findProgramAddressSync([
      Buffer.from("round"), seed], this.pins.programId)[0];
    return v4SponsorIntentKey(V4_UNBOUND_CAMPAIGN, round.toBase58(),
      owner.toBase58(), "unbound");
  }

  status(ownerText: string, roundText: string): V4PlacementAttemptStatus {
    const key = this.intentKey(address(ownerText), decimal(roundText, "round ID"));
    if (this.inflight.has(key)) return Object.freeze({ kind: "processing" });
    const row = this.ledger.db.prepare(`SELECT status,signature_hex,route_kind
      FROM v4_sponsor_intents WHERE intent_key=?`).get(key) as
      { status: string; signature_hex: string | null; route_kind: string } | undefined;
    if (!row) return Object.freeze({ kind: "none" });
    if (row.route_kind !== "unbound" ||
        !["reserved_unsigned", "signed", "finalized_success", "finalized_failure",
          "rent_recovered", "proven_absent"].includes(row.status) ||
        row.signature_hex !== null && !/^[0-9a-f]{128}$/.test(row.signature_hex) ||
        row.status === "reserved_unsigned" && row.signature_hex !== null ||
        ["signed", "finalized_success", "finalized_failure", "rent_recovered"]
          .includes(row.status) && row.signature_hex === null) {
      throw new Error("V4 unbound placement status is inconsistent");
    }
    return Object.freeze({ kind: row.status as V4SponsorIntentStatus,
      intentKey: key, signature: row.signature_hex
        ? base58(Buffer.from(row.signature_hex, "hex")) : null });
  }

  async submit(request: V4PlacementRequest) {
    if (!request || typeof request !== "object" ||
        Object.keys(request).sort().join(",") !==
          "delegateSignedTransaction,maxCashoutBps,owner,roundId,stake") {
      throw new V4PlacementInputError("V4 unbound request fields are invalid");
    }
    const owner = address(request.owner);
    const roundId = decimal(request.roundId, "round ID");
    const stake = decimal(request.stake, "stake", true);
    if (stake < 10_000_000n || stake > 10_000_000_000n ||
        !Number.isSafeInteger(request.maxCashoutBps) ||
        request.maxCashoutBps < 10_103 || request.maxCashoutBps > 1_000_000 ||
        !(request.delegateSignedTransaction instanceof Uint8Array) ||
        request.delegateSignedTransaction.length === 0 ||
        request.delegateSignedTransaction.length > 1_232) {
      throw new V4PlacementInputError("V4 unbound wager or signed bytes are invalid");
    }
    const intentKey = this.intentKey(owner, roundId);
    const raw = Buffer.from(request.delegateSignedTransaction);
    let delegate: PublicKey;
    try {
      const tx = Transaction.from(raw);
      if (tx.signatures.length !== 2 ||
          !tx.signatures[0]?.publicKey.equals(this.sponsor) ||
          tx.signatures[0].signature !== null ||
          !tx.signatures[1]?.signature || !tx.verifySignatures(false)) {
        throw new Error("invalid delegate signature");
      }
      delegate = tx.signatures[1]!.publicKey;
    } catch { throw new V4PlacementInputError("V4 unbound delegate transaction is malformed"); }
    if (this.inflight.has(intentKey)) {
      throw new Error("V4 unbound placement is already processing");
    }
    this.inflight.add(intentKey);
    try {
      if (!this.canAdmit()) throw new Error("V4 unbound admission is paused");
      const witness = await this.resolveWitness(owner, roundId);
      if (typeof witness.roundStartSlot !== "bigint" ||
          typeof witness.roundEndSlot !== "bigint" ||
          witness.roundStartSlot <= 0n ||
          witness.roundEndSlot <= witness.roundStartSlot ||
          witness.roundEndSlot > U64_MAX ||
          !(witness.seedCommitment instanceof Uint8Array) ||
          witness.seedCommitment.length !== 32 ||
          witness.seedCommitment.every((byte) => byte === 0)) {
        throw new Error("V4 unbound round witness is invalid");
      }
      if (!this.canAdmit()) throw new Error("V4 unbound admission is paused");
      const result = await this.worker.placeUnbound(raw, this.pins,
        Object.freeze({ sponsor: this.sponsor, owner, delegate, roundId,
          stake, maxCashoutBps: request.maxCashoutBps }),
        Object.freeze({ roundStartSlot: witness.roundStartSlot,
          roundEndSlot: witness.roundEndSlot,
          seedCommitment: Uint8Array.from(witness.seedCommitment),
          // Leave time for the finalized floor, second quote, and broadcast.
          // A near-start quote otherwise becomes a signed but unlanded intent.
          minimumRemainingSlots: 50n }));
      if (result.intentKey !== intentKey ||
          !["submitted", "submission_unknown", "finalized_success",
            "finalized_failure"].includes(result.kind)) {
        throw new Error("V4 unbound worker returned a different intent");
      }
      return result;
    } finally { this.inflight.delete(intentKey); }
  }
}
