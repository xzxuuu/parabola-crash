import { createHash } from "node:crypto";
import { PublicKey, Transaction } from "@solana/web3.js";
import { DEVNET_GENESIS_HASH, DEVNET_PROGRAM_ID } from "./cluster.ts";
import { base58 } from "./referral-v4-sponsor-absence.ts";
import type { V4QuoteReview } from "./referral-v4-dual-rpc-quote.ts";
import type { V4CashoutCapabilities }
  from "./referral-v4-cashout-ticket-pool.ts";
import type { V4SponsorPlacementExpected,
  V4SponsorPlacementPins } from "./referral-v4-sponsor-gateway.ts";
import { v4SponsorIntentKey, type V4SponsorLedger,
  type V4SponsorIntentStatus } from "./referral-v4-sponsor-ledger.ts";
import type { V4SponsorSerialWorker }
  from "./referral-v4-sponsor-serial-worker.ts";

/** A server-owned read used only to find a candidate witness. The worker's
 * independent dual-RPC quote rechecks every field before reserving fees. */
export type V4PlacementWitness = Readonly<{
  referrer: PublicKey; epochIndex: bigint;
  roundStartSlot: bigint; roundEndSlot: bigint;
  seedCommitment: Uint8Array;
}>;
export type V4PlacementResolver = (owner: PublicKey,
  roundId: bigint) => Promise<V4PlacementWitness>;
export type V4PlacementRequest = Readonly<{
  owner: string; roundId: string; stake: string;
  maxCashoutBps: number; delegateSignedTransaction: Uint8Array;
}>;
export type V4PlacementAttemptStatus = Readonly<
  | { kind: "none" | "processing" }
  | { kind: V4SponsorIntentStatus; intentKey: string;
      signature: string | null }
>;
type PlacementWorker = Pick<V4SponsorSerialWorker, "place">;
const U64_MAX = 0xffff_ffff_ffff_ffffn;
export class V4PlacementInputError extends Error {}

function decimal(value: unknown, name: string, positive = false): bigint {
  if (typeof value !== "string" || !/^(0|[1-9][0-9]*)$/.test(value)) {
    throw new V4PlacementInputError(`V4 placement ${name} is invalid`);
  }
  const parsed = BigInt(value);
  if (parsed > U64_MAX || (positive && parsed === 0n)) {
    throw new V4PlacementInputError(`V4 placement ${name} is invalid`);
  }
  return parsed;
}

function address(value: unknown, name: string): PublicKey {
  if (typeof value !== "string" || value.length < 32 || value.length > 44) {
    throw new V4PlacementInputError(`V4 placement ${name} is invalid`);
  }
  try {
    const parsed = new PublicKey(value);
    if (parsed.toBase58() !== value || parsed.equals(PublicKey.default)) {
      throw new Error("noncanonical");
    }
    return parsed;
  } catch { throw new V4PlacementInputError(`V4 placement ${name} is invalid`); }
}

/** Source-only entry point. It cannot be reached from the live V2 HTTP API.
 * The request has no referrer, campaign, epoch, policy, or sponsor field. */
export class SourceOnlyV4PlacementIngress {
  private readonly ledger: V4SponsorLedger;
  private readonly pins: V4SponsorPlacementPins;
  private readonly sponsor: PublicKey;
  private readonly escrow: string;
  private readonly campaignIdHash: Uint8Array;
  private readonly policyHash: Uint8Array;
  private readonly worker: PlacementWorker;
  private readonly resolveWitness: V4PlacementResolver;
  private readonly canAdmit: () => boolean;
  private readonly inflight = new Set<string>();

  constructor(input: {
    ledger: V4SponsorLedger; worker: PlacementWorker;
    pins: V4SponsorPlacementPins; campaignIdHash: Uint8Array;
    policyHash: Uint8Array; resolveWitness: V4PlacementResolver;
    canAdmit: () => boolean;
  }) {
    const { ledger, pins, campaignIdHash, policyHash } = input;
    if (!ledger.journalPath ||
        !(pins.programId instanceof PublicKey) ||
        pins.programId.toBase58() !== DEVNET_PROGRAM_ID ||
        pins.genesisHash !== DEVNET_GENESIS_HASH ||
        ledger.identity.programId !== DEVNET_PROGRAM_ID ||
        ledger.identity.genesisHash !== DEVNET_GENESIS_HASH ||
        !/^[0-9a-f]{64}$/.test(pins.programDataSha256) ||
        ledger.identity.programDataSha256 !== pins.programDataSha256 ||
        !/^[0-9a-f]{64}$/.test(pins.idlSha256) ||
        !(pins.idlBytes instanceof Uint8Array) ||
        pins.idlBytes.length === 0 ||
        createHash("sha256").update(pins.idlBytes).digest("hex") !== pins.idlSha256 ||
        !(campaignIdHash instanceof Uint8Array) ||
        campaignIdHash.length !== 32 ||
        campaignIdHash.every((byte) => byte === 0) ||
        !(policyHash instanceof Uint8Array) ||
        policyHash.length !== 32 ||
        policyHash.every((byte) => byte === 0) ||
        typeof input.resolveWitness !== "function" ||
        typeof input.canAdmit !== "function" ||
        typeof input.worker?.place !== "function") {
      throw new Error("V4 placement ingress configuration is invalid");
    }
    const escrow = PublicKey.findProgramAddressSync([
      Buffer.from("referral_escrow_v4"), campaignIdHash,
    ], pins.programId)[0].toBase58();
    if (!Object.hasOwn(ledger.limits.campaigns, escrow)) {
      throw new Error("V4 placement campaign has no sponsor budget");
    }
    this.sponsor = address(ledger.identity.sponsor, "sponsor");
    this.ledger = ledger;
    this.escrow = escrow;
    this.pins = Object.freeze({ ...pins, programId: new PublicKey(pins.programId),
      idlBytes: Uint8Array.from(pins.idlBytes) });
    this.campaignIdHash = Uint8Array.from(campaignIdHash);
    this.policyHash = Uint8Array.from(policyHash);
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
    const roundIdBytes = Buffer.alloc(8);
    roundIdBytes.writeBigUInt64LE(roundId);
    const round = PublicKey.findProgramAddressSync([
      Buffer.from("round"), roundIdBytes,
    ], this.pins.programId)[0];
    return v4SponsorIntentKey(this.escrow, round.toBase58(), owner.toBase58());
  }

  /** A journal state is only a hint; the browser must confirm the bet and
   * eventual settlement from Solana before treating it as final. */
  status(ownerText: string, roundText: string): V4PlacementAttemptStatus {
    const key = this.intentKey(address(ownerText, "owner"),
      decimal(roundText, "round ID", true));
    if (this.inflight.has(key)) return Object.freeze({ kind: "processing" });
    const row = this.ledger.db.prepare(`SELECT status,signature_hex
      FROM v4_sponsor_intents WHERE intent_key=?`).get(key) as
      { status: string; signature_hex: string | null } | undefined;
    if (!row) return Object.freeze({ kind: "none" });
    if (!["reserved_unsigned", "signed", "finalized_success", "finalized_failure",
      "rent_recovered", "proven_absent"].includes(row.status) ||
        row.signature_hex !== null && !/^[0-9a-f]{128}$/.test(row.signature_hex) ||
        row.status === "reserved_unsigned" && row.signature_hex !== null ||
        ["signed", "finalized_success", "finalized_failure", "rent_recovered"]
          .includes(row.status) && row.signature_hex === null) {
      throw new Error("V4 placement journal status is inconsistent");
    }
    return Object.freeze({ kind: row.status as V4SponsorIntentStatus,
      intentKey: key, signature: row.signature_hex
        ? base58(Buffer.from(row.signature_hex, "hex")) : null });
  }

  async submit(request: V4PlacementRequest) {
    if (!request || typeof request !== "object" ||
        Object.keys(request).sort().join(",") !==
          "delegateSignedTransaction,maxCashoutBps,owner,roundId,stake") {
      throw new V4PlacementInputError("V4 placement request fields are invalid");
    }
    const owner = address(request?.owner, "owner");
    const roundId = decimal(request.roundId, "round ID", true);
    const intentKey = this.intentKey(owner, roundId);
    const stake = decimal(request.stake, "stake", true);
    if (stake < 10_000_000n || stake > 10_000_000_000n ||
        !Number.isSafeInteger(request.maxCashoutBps) ||
        request.maxCashoutBps < 10_103 ||
        request.maxCashoutBps > 1_000_000 ||
        !(request.delegateSignedTransaction instanceof Uint8Array) ||
        request.delegateSignedTransaction.length === 0 ||
        request.delegateSignedTransaction.length > 1_232) {
      throw new V4PlacementInputError("V4 placement wager or signed bytes are invalid");
    }
    const raw = Buffer.from(request.delegateSignedTransaction);
    let delegate: PublicKey;
    try {
      const transaction = Transaction.from(raw);
      if (transaction.signatures.length !== 2 ||
          !transaction.signatures[0]?.publicKey.equals(this.sponsor) ||
          transaction.signatures[0].signature !== null ||
          !transaction.signatures[1]?.signature ||
          !transaction.verifySignatures(false)) {
        throw new Error("invalid delegate authorization");
      }
      delegate = transaction.signatures[1]!.publicKey;
    } catch { throw new V4PlacementInputError("V4 placement delegate transaction is malformed"); }
    if (this.inflight.has(intentKey)) {
      throw new Error("V4 placement is already processing");
    }
    this.inflight.add(intentKey);
    try {
      if (!this.canAdmit()) {
        throw new Error("V4 placement admission is paused by archival retention");
      }
      const witness = await this.resolveWitness(owner, roundId);
      if (!(witness.referrer instanceof PublicKey) ||
          witness.referrer.equals(PublicKey.default) ||
          typeof witness.epochIndex !== "bigint" ||
          witness.epochIndex < 0n || witness.epochIndex > U64_MAX ||
          typeof witness.roundStartSlot !== "bigint" ||
          typeof witness.roundEndSlot !== "bigint" ||
          witness.roundStartSlot <= 0n ||
          witness.roundEndSlot <= witness.roundStartSlot ||
          witness.roundEndSlot > U64_MAX ||
          !(witness.seedCommitment instanceof Uint8Array) ||
          witness.seedCommitment.length !== 32 ||
          witness.seedCommitment.every((byte) => byte === 0)) {
        throw new Error("V4 placement chain witness is invalid");
      }
      const expected: V4SponsorPlacementExpected = Object.freeze({
        sponsor: this.sponsor, owner, referrer: new PublicKey(witness.referrer),
        delegate, roundId, campaignIdHash: Uint8Array.from(this.campaignIdHash),
        epochIndex: witness.epochIndex, stake,
        maxCashoutBps: request.maxCashoutBps,
      });
      const review: V4QuoteReview = Object.freeze({
        policyHash: Uint8Array.from(this.policyHash),
        roundStartSlot: witness.roundStartSlot,
        roundEndSlot: witness.roundEndSlot,
        seedCommitment: Uint8Array.from(witness.seedCommitment),
      });
      if (!this.canAdmit()) {
        throw new Error("V4 placement admission is paused by archival retention");
      }
      // The worker inspects the exact delegate signature, independently quotes
      // both RPCs, journals the fee/rent, signs, then broadcasts saved bytes.
      const result = await this.worker.place(raw, {
        ...this.pins, idlBytes: Uint8Array.from(this.pins.idlBytes),
      }, expected, review);
      if (result.intentKey !== intentKey ||
          !["submitted", "submission_unknown", "finalized_success",
            "finalized_failure"].includes(result.kind)) {
        throw new Error("V4 placement worker returned a different intent");
      }
      return result;
    } finally { this.inflight.delete(intentKey); }
  }
}
