import { createHash } from "node:crypto";
import { PublicKey, Transaction, type Connection }
  from "@solana/web3.js";
import { V4CloseNotReadyError } from "./referral-v4-close-proof.ts";
import type { V4SponsorLedger } from "./referral-v4-sponsor-ledger.ts";
import type { V4SponsorSerialWorker }
  from "./referral-v4-sponsor-serial-worker.ts";

const RETENTION_SLOTS = 216_000n;
const CLOSE_DISC = createHash("sha256")
  .update("global:close_referral_play_bet_v4").digest().subarray(0, 8);
const UNBOUND_CLOSE_DISC = createHash("sha256")
  .update("global:close_play_bet").digest().subarray(0, 8);

type CloseWorker = Pick<V4SponsorSerialWorker, "retryClose" | "closeSponsoredBet">;
type CloseRpc = Pick<Connection, "getSlot" | "getLatestBlockhashAndContext">;
export type V4CloseMaintenanceResult = Readonly<
  | { kind: "idle" | "waiting" }
  | { kind: "retry"; closeKey: string; result: Awaited<ReturnType<CloseWorker["retryClose"]>> }
  | { kind: "close"; placementKey: string;
      result: Awaited<ReturnType<CloseWorker["closeSponsoredBet"]>> }
>;

/** One bounded maintenance pass, invoked outside the cashout request path.
 * The worker remains the sole signer and broadcaster. A pending signed close
 * always takes precedence over making fresh bytes for any placement. */
export class V4SponsorCloseMaintenance {
  private running = false;
  private offset = 0;
  private readonly ledger: V4SponsorLedger;
  private readonly worker: CloseWorker;
  private readonly primary: CloseRpc;

  constructor(ledger: V4SponsorLedger, worker: CloseWorker, primary: CloseRpc) {
    this.ledger = ledger;
    this.worker = worker;
    this.primary = primary;
  }

  async runOnce(): Promise<V4CloseMaintenanceResult> {
    if (this.running) throw new Error("V4 close maintenance is already running");
    this.running = true;
    try { return await this.run(); }
    finally { this.running = false; }
  }

  private async run(): Promise<V4CloseMaintenanceResult> {
    if (this.ledger.haltReason() !== null) {
      throw new Error("V4 close maintenance requires sponsor journal reconciliation");
    }
    const pending = this.ledger.db.prepare(`SELECT close_key,status
      FROM v4_sponsor_close_intents
      WHERE status IN ('reserved_unsigned','signed')
      ORDER BY created_at, attempt LIMIT 1`).get() as
      { close_key: string; status: string } | undefined;
    if (pending) {
      if (pending.status !== "signed") {
        // An in-flight worker can be between reservation and durable signing.
        // A crash would set the journal's restart halt before another pass.
        return { kind: "waiting" };
      }
      const result = await this.worker.retryClose(pending.close_key);
      return { kind: "retry", closeKey: pending.close_key, result };
    }

    // Placement finality is only a lower bound on settlement. The worker's
    // dual-finalized PlayBet proof checks the actual settled_slot deadline.
    const slot = await this.primary.getSlot("finalized");
    if (!Number.isSafeInteger(slot) || slot < 0) {
      throw new Error("V4 close maintenance finalized slot is invalid");
    }
    const rows = this.ledger.db.prepare(`SELECT intent_key,route_kind,
      play_bet_address,finalized_slot
      FROM v4_sponsor_intents AS p
      WHERE p.status='finalized_success' AND p.actual_bet_rent IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM v4_sponsor_close_intents AS c
          WHERE c.placement_key=p.intent_key
            AND c.status IN ('reserved_unsigned','signed','finalized_success'))
      ORDER BY CAST(p.finalized_slot AS INTEGER), p.created_at
      LIMIT 8 OFFSET ?`).all(this.offset) as Array<{
        intent_key: string; route_kind: string;
        play_bet_address: string; finalized_slot: string;
      }>;
    if (rows.length === 0) {
      const wasScanning = this.offset !== 0;
      this.offset = 0;
      return { kind: wasScanning ? "waiting" : "idle" };
    }
    const program = new PublicKey(this.ledger.identity.programId);
    const sponsor = new PublicKey(this.ledger.identity.sponsor);
    for (const row of rows) {
      if (row.route_kind !== "referral" && row.route_kind !== "unbound") {
        throw new Error("V4 close maintenance placement route is invalid");
      }
      if (!/^[1-9][0-9]*$/.test(row.finalized_slot) ||
          BigInt(row.finalized_slot) + RETENTION_SLOTS > BigInt(slot)) continue;
      const latest = await this.primary.getLatestBlockhashAndContext("finalized");
      if (!latest.value.blockhash ||
          !Number.isSafeInteger(latest.context.slot) ||
          latest.context.slot < slot) {
        throw new Error("V4 close maintenance finalized blockhash is unavailable");
      }
      const tx = new Transaction({ feePayer: sponsor,
        recentBlockhash: latest.value.blockhash });
      tx.add({ programId: program,
        data: row.route_kind === "unbound" ? UNBOUND_CLOSE_DISC : CLOSE_DISC,
        keys: [
          { pubkey: new PublicKey(row.play_bet_address),
            isWritable: true, isSigner: false },
          { pubkey: sponsor, isWritable: true, isSigner: true },
        ] });
      try {
        const result = await this.worker.closeSponsoredBet(row.intent_key,
          tx.serializeMessage());
        this.offset = 0;
        return { kind: "close", placementKey: row.intent_key, result };
      } catch (error) {
        if (error instanceof V4CloseNotReadyError) continue;
        throw error;
      }
    }
    this.offset = rows.length === 8 ? this.offset + rows.length : 0;
    return { kind: "waiting" };
  }
}
