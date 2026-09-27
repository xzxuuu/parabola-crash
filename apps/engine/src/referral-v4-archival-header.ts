import { PublicKey, type Connection } from "@solana/web3.js";

/** Bounded operational sample. Matching headers do not prove complete block
 * history or transaction contents; absence recovery still scans both RPCs. */
type HeaderRpc = Pick<Connection, "getBlocks" | "getBlock">;
export type V4ArchivalHeaderSample = Readonly<{
  slot: number;
  blockhash: string;
  blockHeight: number;
}>;
const WINDOW_SLOTS = 32;

function canonicalHash(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try { return new PublicKey(value).toBase58() === value; }
  catch { return false; }
}

function producedSlots(value: unknown, start: number, end: number): value is number[] {
  return Array.isArray(value) && value.length > 0 &&
    value.every((slot, index) => Number.isSafeInteger(slot) &&
      slot >= start && slot <= end &&
      (index === 0 || slot > value[index - 1]));
}

export async function sampleV4ArchivalHeaderAgreement(
  providers: readonly [HeaderRpc, HeaderRpc],
  finalizedHeads: readonly [number, number],
): Promise<V4ArchivalHeaderSample> {
  if (!Array.isArray(providers) || providers.length !== 2 ||
      !providers[0] || !providers[1] || providers[0] === providers[1] ||
      !Array.isArray(finalizedHeads) || finalizedHeads.length !== 2 ||
      finalizedHeads.some((slot) => !Number.isSafeInteger(slot) || slot < 1)) {
    throw new Error("V4 archival header sample inputs are invalid");
  }
  const commonHead = Math.min(...finalizedHeads);
  const start = Math.max(0, commonHead - WINDOW_SLOTS + 1);
  const lists = await Promise.all(providers.map((rpc) =>
    rpc.getBlocks(start, commonHead, "finalized")));
  if (!producedSlots(lists[0], start, commonHead) ||
      !producedSlots(lists[1], start, commonHead) ||
      JSON.stringify(lists[0]) !== JSON.stringify(lists[1])) {
    throw new Error("V4 archival finalized block lists disagree or are unavailable");
  }
  const slot = lists[0].at(-1)!;
  const headers = await Promise.all(providers.map((rpc) =>
    rpc.getBlock(slot, { commitment: "finalized", transactionDetails: "none",
      rewards: false, maxSupportedTransactionVersion: 1 })));
  const [a, b] = headers;
  // The versioned web3.js type omits blockHeight, while the RPC header
  // contains it. Missing height is missing evidence.
  const heightA: unknown = a && (a as unknown as { blockHeight?: unknown }).blockHeight;
  const heightB: unknown = b && (b as unknown as { blockHeight?: unknown }).blockHeight;
  if (!a || !b || !canonicalHash(a.blockhash) ||
      !canonicalHash(a.previousBlockhash) ||
      !Number.isSafeInteger(a.parentSlot) || a.parentSlot < 0 ||
      a.parentSlot >= slot || typeof heightA !== "number" ||
      !Number.isSafeInteger(heightA) || heightA < 0 ||
      a.blockhash !== b.blockhash ||
      a.previousBlockhash !== b.previousBlockhash ||
      a.parentSlot !== b.parentSlot || heightA !== heightB) {
    throw new Error("V4 archival finalized block headers disagree or are unavailable");
  }
  return Object.freeze({ slot, blockhash: a.blockhash,
    blockHeight: heightA });
}
