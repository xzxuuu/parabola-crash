import { PublicKey, type Connection } from "@solana/web3.js";

type SnapshotRpc = Pick<Connection, "getMultipleAccountsInfoAndContext" | "getSlot">;

/** Fetch a coherent processed account bank before signing a time-sensitive
 * V4 action. The deployed ProgramData is large; decoding its RPC response can
 * take several slots. Sampling getSlot in parallel may return before the
 * account batch, falsely making a fresh bank look future-dated. A bounded
 * reread with minContextSlot preserves the strict age limit. */
export async function readFreshV4ProcessedSnapshot(connection: SnapshotRpc,
  addresses: PublicKey[], maxLagSlots: number, attempts = 3) {
  if (!Number.isSafeInteger(maxLagSlots) || maxLagSlots < 0 ||
      !Number.isSafeInteger(attempts) || attempts < 1 || attempts > 5) {
    throw new Error("V4 snapshot freshness settings are invalid.");
  }
  let floor: number | undefined;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const snapshot = await connection.getMultipleAccountsInfoAndContext(addresses,
      { commitment: "processed", ...(floor === undefined ? {} : { minContextSlot: floor }) });
    const tip = await connection.getSlot("processed");
    const bank = snapshot.context.slot;
    if (!Number.isSafeInteger(bank) || bank < 0 ||
        !Number.isSafeInteger(tip) || tip < 0) {
      throw new Error("V4 processed RPC slot is invalid.");
    }
    if (tip >= bank && tip - bank <= maxLagSlots) {
      return Object.freeze({ snapshot, tip });
    }
    floor = Math.max(bank, tip);
  }
  throw new Error("V4 processed account snapshot is stale.");
}
