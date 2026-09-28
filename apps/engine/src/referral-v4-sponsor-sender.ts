import { Transaction } from "@solana/web3.js";
import { V4SponsorLedger } from "./referral-v4-sponsor-ledger.ts";
import { reviewExactV4SponsorRetryV1, reviewExactV4UnboundRetryV1,
  type V4SponsorLifecycleRpcs } from "./referral-v4-sponsor-lifecycle.ts";
import { requireV4SponsorExclusive, type V4SponsorWorkerLock }
  from "./referral-v4-sponsor-worker-lock.ts";

/** Source-only send boundary. The caller must supply a trusted server-owned
 * RPC transport. No live V2 route imports this module. */
export type V4SponsorSendTransport = Readonly<{
  sendRawTransaction(bytes: Uint8Array,
    options: { skipPreflight: false; maxRetries: 0 }): Promise<string>;
}>;
export type V4SponsorSendResult = Readonly<
  | { kind: "submitted"; intentKey: string; signature: string }
  | { kind: "submission_unknown"; intentKey: string; signature: string }
  | { kind: "finalized_success" | "finalized_failure"; intentKey: string }
>;

const BASE58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function base58(bytes: Uint8Array): string {
  let number = BigInt(`0x${Buffer.from(bytes).toString("hex")}`);
  let value = "";
  while (number > 0n) {
    value = BASE58[Number(number % 58n)] + value;
    number /= 58n;
  }
  let zeroes = 0;
  while (zeroes < bytes.length && bytes[zeroes] === 0) zeroes++;
  return "1".repeat(zeroes) + value;
}

/** Receipt-first review returns only journaled signed bytes. Even on a send
 * timeout the full reservation remains held; a later call rechecks finality,
 * code pin, and blockhash before rebroadcasting the exact same signature. */
async function sendPersistedV4PlacementV1(
  ledger: V4SponsorLedger, intentKey: string, rpcs: V4SponsorLifecycleRpcs,
  transport: V4SponsorSendTransport, nowMs?: number,
  worker?: V4SponsorWorkerLock,
  routeKind: "referral" | "unbound" = "referral"): Promise<V4SponsorSendResult> {
  requireV4SponsorExclusive(ledger, worker);
  const reviewed = await (routeKind === "unbound"
    ? reviewExactV4UnboundRetryV1(ledger, intentKey, rpcs, nowMs)
    : reviewExactV4SponsorRetryV1(ledger, intentKey, rpcs, nowMs));
  if (reviewed.kind !== "exact_retry") {
    return Object.freeze({ kind: reviewed.kind, intentKey });
  }
  const signed = Buffer.from(reviewed.signedTransaction);
  const signature = Transaction.from(signed).signature;
  if (!signature || signature.length !== 64 ||
      Buffer.from(signature).toString("hex") !== reviewed.signatureHex) {
    ledger.halt("V4 sender journal signature mismatch; manual reconciliation required");
    throw new Error("V4 sponsor sender: persisted signature mismatch");
  }
  const expected = base58(signature);
  try { requireV4SponsorExclusive(ledger, worker); }
  catch {
    ledger.halt("V4 sponsor worker ownership lost before placement broadcast; reconcile");
    throw new Error("V4 sponsor sender: worker ownership lost before broadcast");
  }
  try {
    const returned = await transport.sendRawTransaction(Buffer.from(signed),
      { skipPreflight: false, maxRetries: 0 });
    if (returned !== expected) {
      ledger.halt("V4 sender returned a different signature; manual reconciliation required");
      throw new Error("V4 sponsor sender: transport signature mismatch");
    }
    return Object.freeze({ kind: "submitted", intentKey, signature: expected });
  } catch (error) {
    if (ledger.haltReason()?.startsWith("V4 sender returned a different signature")) throw error;
    // RPC failure may occur after acceptance. Do not infer transaction failure
    // or release rent; the exact signed intent remains in the journal.
    return Object.freeze({ kind: "submission_unknown", intentKey, signature: expected });
  }
}

export function sendPersistedV4SponsorPlacementV1(
  ledger: V4SponsorLedger, intentKey: string, rpcs: V4SponsorLifecycleRpcs,
  transport: V4SponsorSendTransport, nowMs?: number,
  worker?: V4SponsorWorkerLock): Promise<V4SponsorSendResult> {
  return sendPersistedV4PlacementV1(ledger, intentKey, rpcs, transport,
    nowMs, worker, "referral");
}

/** Source-only unbound sender. The shared receipt checker validates the
 * PlayBet ABI; this sends only the same durably saved bytes on every retry. */
export function sendPersistedV4UnboundPlacementV1(
  ledger: V4SponsorLedger, intentKey: string, rpcs: V4SponsorLifecycleRpcs,
  transport: V4SponsorSendTransport, nowMs?: number,
  worker?: V4SponsorWorkerLock): Promise<V4SponsorSendResult> {
  return sendPersistedV4PlacementV1(ledger, intentKey, rpcs, transport,
    nowMs, worker, "unbound");
}
