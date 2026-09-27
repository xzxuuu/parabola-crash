import { createHash } from "node:crypto";
import { Transaction, type Connection, type VersionedTransactionResponse }
  from "@solana/web3.js";
import { DEVNET_GENESIS_HASH } from "./cluster.ts";
import { assertIndependentReferralRpc } from "./referral-campaign-chain.ts";
import { base58 } from "./referral-v4-sponsor-absence.ts";
import type { V4SponsorAbsenceRpc } from "./referral-v4-sponsor-absence.ts";

/** Source-only receipt gate for one already persisted operator transaction. */
export type MixedV4SettlementReceiptRpc = Pick<Connection,
  "getGenesisHash" | "getTransaction" | "getSignatureStatuses" |
  "getSlot" | "getBlocks" | "getBlock"> & V4SponsorAbsenceRpc & {
    readonly rpcEndpoint: string;
  };
export type MixedV4SettlementReceipt = Readonly<
  | { kind: "pending"; seenStatus: boolean }
  | { kind: "finalized_success" | "finalized_failure";
      slot: number; feeLamports: number; receiptSha256: string }
>;
export class MixedV4SettlementReceiptError extends Error {}
const fail = (reason: string): never => {
  throw new MixedV4SettlementReceiptError(`mixed V4 receipt: ${reason}`);
};
const hash = (value: Uint8Array | string) => createHash("sha256")
  .update(value).digest("hex");

function checkedReceipt(receipt: VersionedTransactionResponse,
  tx: Transaction, signature: string, observedSlot: number) {
  const meta = receipt.meta;
  if (!Number.isSafeInteger(receipt.slot) || receipt.slot < observedSlot ||
      receipt.version !== undefined && receipt.version !== "legacy" ||
      !meta || meta.err === undefined || !Number.isSafeInteger(meta.fee) ||
      meta.fee <= 0 ||
      receipt.transaction.signatures.length !== 1 ||
      receipt.transaction.signatures[0] !== signature ||
      !Buffer.from(receipt.transaction.message.serialize())
        .equals(tx.serializeMessage())) {
    fail("finalized transaction differs from saved bytes");
  }
  if (!meta) fail("finalized transaction has no metadata");
  const outcome = meta!.err === null ? "finalized_success" : "finalized_failure";
  return { kind: outcome, slot: receipt.slot, feeLamports: meta!.fee,
    receiptSha256: hash(JSON.stringify({ signature, slot: receipt.slot,
      messageSha256: hash(tx.serializeMessage()), fee: meta!.fee,
      err: meta!.err })) } as const;
}

/** Missing/pruned receipts are pending evidence, never proof of absence.
 * Both independent providers must return the same finalized transaction. */
export async function checkMixedV4SettlementReceipt(
  signedBytes: Uint8Array, signature: string, observedSlot: number,
  network: "devnet" | "localnet",
  rpcs: readonly [MixedV4SettlementReceiptRpc, MixedV4SettlementReceiptRpc],
): Promise<MixedV4SettlementReceipt> {
  try {
    if (!rpcs[0] || !rpcs[1] || rpcs[0] === rpcs[1] ||
        !Number.isSafeInteger(observedSlot) || observedSlot < 0) {
      fail("two independent providers and a saved slot are required");
    }
    assertIndependentReferralRpc(rpcs[0].rpcEndpoint, rpcs[1].rpcEndpoint, network);
    if (network === "devnet" && rpcs.some((rpc) =>
      new URL(rpc.rpcEndpoint).protocol !== "https:")) {
      fail("Devnet receipt providers require HTTPS");
    }
    const tx = Transaction.from(Buffer.from(signedBytes));
    if (!tx.serialize().equals(Buffer.from(signedBytes)) ||
        !tx.verifySignatures() || tx.signatures.length !== 1 ||
        !tx.signature || base58(tx.signature) !== signature) {
      fail("saved signature or signed transaction is invalid");
    }
    const genesis = await Promise.all(rpcs.map((rpc) => rpc.getGenesisHash()));
    if (genesis[0] !== genesis[1] ||
        (network === "devnet" && genesis[0] !== DEVNET_GENESIS_HASH)) {
      fail("provider genesis differs");
    }
    const [receipts, statuses] = await Promise.all([
      Promise.all(rpcs.map((rpc) => rpc.getTransaction(signature,
        { commitment: "finalized", maxSupportedTransactionVersion: 0 }))),
      Promise.all(rpcs.map((rpc) => rpc.getSignatureStatuses([signature],
        { searchTransactionHistory: true }))),
    ]);
    if (statuses.some((status) => !Number.isSafeInteger(status.context.slot) ||
        status.context.slot < observedSlot || status.value.length !== 1)) {
      fail("signature status context is stale or malformed");
    }
    if (receipts.every((receipt) => receipt === null)) {
      if (statuses.some((status) => status.value[0]?.confirmationStatus === "finalized" ||
          status.value[0]?.err)) {
        fail("finalized or failed status lacks a paired transaction receipt");
      }
      return Object.freeze({ kind: "pending",
        seenStatus: statuses.some((status) => status.value[0] !== null) });
    }
    if (!receipts[0] || !receipts[1]) {
      fail("finalized receipt availability differs between providers");
    }
    const checked = receipts.map((receipt, index) => {
      const status = statuses[index]!.value[0];
      if (status?.confirmationStatus !== "finalized" ||
          status.slot !== receipt!.slot ||
          JSON.stringify(status.err) !== JSON.stringify(receipt!.meta?.err)) {
        fail("finalized status and receipt disagree");
      }
      return checkedReceipt(receipt!, tx, signature, observedSlot);
    });
    if (JSON.stringify(checked[0]) !== JSON.stringify(checked[1])) {
      fail("independent finalized receipts disagree");
    }
    const finalGenesis = await Promise.all(rpcs.map((rpc) => rpc.getGenesisHash()));
    if (finalGenesis[0] !== genesis[0] || finalGenesis[1] !== genesis[1]) {
      fail("provider genesis changed during receipt review");
    }
    return Object.freeze(checked[0]!);
  } catch (error) {
    if (error instanceof MixedV4SettlementReceiptError) throw error;
    throw new MixedV4SettlementReceiptError(
      "mixed V4 receipt: independent finalized receipt is unavailable or invalid");
  }
}
