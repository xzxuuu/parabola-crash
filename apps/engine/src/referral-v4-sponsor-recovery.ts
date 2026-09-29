import type { V4SponsorLedger }
  from "./referral-v4-sponsor-ledger.ts";
import type { V4SponsorSerialWorker }
  from "./referral-v4-sponsor-serial-worker.ts";
import type { V4SponsorWorkerLock }
  from "./referral-v4-sponsor-worker-lock.ts";
import { V4_UNBOUND_RETRY_HALT }
  from "./referral-v4-sponsor-lifecycle.ts";
import type { Connection } from "@solana/web3.js";

export const V4_RESTART_HALT =
  "unfinalized placement, close, or cashout intent after restart; reconcile on chain";
export const V4_UNBOUND_PERSISTENCE_HALT =
  "V4 unbound signed candidate was not safely persisted; reconcile";
const STALE_UNRESOLVED_HALTS = new Set([
  "stale unresolved intent; reconcile finalized chain status before signing",
  "stale unresolved close; reconcile finalized chain status before signing",
  "stale unresolved cashout; reconcile finalized chain status before signing",
  // A receipt lookup can fail after blockhash expiry. The only permitted
  // release path remains the full dual-archive absence proof below.
  "V4 sponsor finalized placement receipt is ambiguous; manual reconciliation required",
]);
type Kind = "placement" | "cashout" | "close";
const ABSENCE_HALT: Record<Kind, string> = {
  placement: "V4 sponsor absence proof in progress; pending intent remains held",
  cashout: "V4 sponsor cashout absence proof in progress; pending cashout held",
  close: "V4 sponsor close absence proof in progress; pending close held",
};
export function isV4RecoverableHalt(reason: string | null): boolean {
  return reason === V4_RESTART_HALT ||
    reason === V4_UNBOUND_PERSISTENCE_HALT ||
    reason === V4_UNBOUND_RETRY_HALT ||
    STALE_UNRESOLVED_HALTS.has(reason ?? "") ||
    Object.values(ABSENCE_HALT).includes(reason ?? "");
}
type Pending = { kind: Kind; key: string; status: "signed" | "reserved_unsigned";
  last_valid_block_height: string; route_kind?: string };
export type V4SponsorRecoveryResult = Readonly<
  | { kind: "ready" }
  | { kind: "needs_absence"; family: Kind; key: string }
  | { kind: "pending" | "resolved"; family: Kind; key: string;
      outcome: string }
>;

/** Offline restart recovery. It never creates fresh signed bytes. Receipt
 * mode only resends exact journaled bytes; absence mode demands an exhaustive
 * dual-archive proof before a missing attempt can release its fee. */
export class V4SponsorRecovery {
  private running = false;
  private readonly ledger: V4SponsorLedger;
  private readonly worker: V4SponsorSerialWorker;
  private readonly lock: V4SponsorWorkerLock;
  private readonly rpcs: readonly [Pick<Connection, "getBlockHeight">,
    Pick<Connection, "getBlockHeight">];

  constructor(ledger: V4SponsorLedger, worker: V4SponsorSerialWorker,
    lock: V4SponsorWorkerLock, rpcs: readonly [Pick<Connection, "getBlockHeight">,
      Pick<Connection, "getBlockHeight">]) {
    this.ledger = ledger;
    this.worker = worker;
    this.lock = lock;
    this.rpcs = rpcs;
  }

  private next(family?: Kind): Pending | null {
    const families = [
      ["placement", "v4_sponsor_intents", "intent_key"],
      ["cashout", "v4_sponsor_cashout_intents", "cashout_key"],
      ["close", "v4_sponsor_close_intents", "close_key"],
    ] as const;
    for (const [kind, table, key] of families) {
      if (family && kind !== family) continue;
      const route = kind === "placement" ? ",route_kind" : "";
      const row = this.ledger.db.prepare(`SELECT ${key} AS key,status,
        last_valid_block_height${route} FROM ${table}
        WHERE status IN ('reserved_unsigned','signed')
        ORDER BY created_at LIMIT 1`).get() as
        { key: string; status: Pending["status"];
          last_valid_block_height: string } | undefined;
      if (row) return { kind, ...row };
    }
    return null;
  }

  async runOnce(mode: "receipt" | "absence"): Promise<V4SponsorRecoveryResult> {
    if (this.running) throw new Error("V4 sponsor recovery is already running");
    this.running = true;
    try {
      let initialHalt = this.ledger.haltReason();
      if (!isV4RecoverableHalt(initialHalt)) {
        throw new Error("V4 recovery requires an exact restart or absence-proof halt");
      }
      const proofFamily = (Object.entries(ABSENCE_HALT) as [Kind, string][])
        .find(([, reason]) => reason === initialHalt)?.[0];
      let row = this.next(proofFamily);
      if (!row) {
        if (!this.next()) {
          await this.clearAfterReview(initialHalt!);
          return { kind: "ready" };
        }
        await this.restoreRestartHalt(initialHalt!);
        initialHalt = V4_RESTART_HALT;
        row = this.next();
        if (!row) throw new Error("V4 recovery journal changed after halt restoration");
      }
      if (row.kind === "placement" &&
          row.route_kind !== "referral" && row.route_kind !== "unbound") {
        throw new Error("V4 recovery placement route is corrupt");
      }
      if (mode === "receipt" && row.status === "reserved_unsigned") {
        return { kind: "needs_absence", family: row.kind, key: row.key };
      }
      if (mode === "absence") {
        if (!await this.absenceReady(row)) {
          return { kind: "needs_absence", family: row.kind, key: row.key };
        }
        return this.proveAbsent(row);
      }
      let result: { kind: string };
      try {
        result = row.kind === "placement"
          ? row.route_kind === "unbound"
            ? await this.worker.retryUnboundPlacement(row.key)
            : await this.worker.retryPlacement(row.key)
          : row.kind === "cashout"
            ? await this.worker.retryCashout(row.key)
            : await this.worker.retryClose(row.key);
      } catch {
        // A receipt may be genuinely absent after expiry. Only the checked
        // archival proof can release that uncertainty; if it fails, keep the
        // journal halted and surface the failure.
        if (this.ledger.haltReason() !== initialHalt) {
          throw new Error("V4 recovery journal halt changed during receipt review");
        }
        if (!await this.absenceReady(row)) throw new Error(
          "V4 saved-byte retry failed before archival absence is eligible");
        return this.proveAbsent(row);
      }
      if (result.kind === "finalized_success" ||
          result.kind === "finalized_failure") {
        if (!this.next()) await this.clearAfterReview(initialHalt!);
        else if (initialHalt !== V4_RESTART_HALT) {
          await this.restoreRestartHalt(initialHalt!);
        }
        return { kind: "resolved", family: row.kind, key: row.key,
          outcome: result.kind };
      }
      return { kind: "pending", family: row.kind, key: row.key,
        outcome: result.kind };
    } finally { this.running = false; }
  }

  private async absenceReady(row: Pending): Promise<boolean> {
    if (!/^[1-9][0-9]*$/.test(row.last_valid_block_height)) {
      throw new Error("V4 recovery journal blockhash expiry is invalid");
    }
    const heights = await Promise.all(this.rpcs.map((rpc) =>
      rpc.getBlockHeight("finalized")));
    if (heights.some((height) => !Number.isSafeInteger(height) || height < 0)) {
      throw new Error("V4 recovery finalized block height is invalid");
    }
    return heights.every((height) => BigInt(height) >
      BigInt(row.last_valid_block_height));
  }

  private async proveAbsent(row: Pending): Promise<V4SponsorRecoveryResult> {
    if (row.kind === "placement") {
      if (row.route_kind === "unbound") {
        await this.worker.proveAndResolveUnboundPlacementAbsent(row.key);
      } else {
        await this.worker.proveAndResolvePlacementAbsent(row.key);
      }
    } else if (row.kind === "cashout") {
      await this.worker.proveAndResolveCashoutAbsent(row.key);
    } else {
      await this.worker.proveAndResolveCloseAbsent(row.key);
    }
    if (!this.next()) await this.clearAfterReview(ABSENCE_HALT[row.kind]);
    else await this.restoreRestartHalt(ABSENCE_HALT[row.kind]);
    return { kind: "resolved", family: row.kind, key: row.key,
      outcome: "proven_absent" };
  }

  private async restoreRestartHalt(expected: string): Promise<void> {
    await this.lock.runExclusive(this.ledger.journalPath!, () => {
      this.lock.assertExclusive(this.ledger.journalPath!);
      if (this.ledger.haltReason() !== expected || !this.next()) {
        throw new Error("V4 recovery journal changed after absence proof");
      }
      this.ledger.halt(V4_RESTART_HALT);
    });
  }

  private async clearAfterReview(expected = V4_RESTART_HALT): Promise<void> {
    await this.lock.runExclusive(this.ledger.journalPath!, () => {
      this.lock.assertExclusive(this.ledger.journalPath!);
      if (this.ledger.haltReason() !== expected || this.next()) {
        throw new Error("V4 recovery journal changed before halt clear");
      }
      this.ledger.clearHaltAfterReconciliation();
    });
  }
}
