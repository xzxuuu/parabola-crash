export type ObservedSlot = Readonly<{
  slot: string | null;
  source: "RPC" | "engine" | null;
}>;

const U64_MAX = 0xffff_ffff_ffff_ffffn;
function slot(value: string | null | undefined): bigint | null {
  if (typeof value !== "string" || !/^(0|[1-9]\d{0,19})$/.test(value)) return null;
  const parsed = BigInt(value);
  return parsed <= U64_MAX ? parsed : null;
}

/** A stale wallet RPC poll must not move the betting cutoff behind a newer
 * live engine observation. A degraded engine is excluded until it recovers. */
export function newestObservedSlot(rpcSlot: string | null,
  engineSlot: string | null, engineLive: boolean): ObservedSlot {
  const rpc = slot(rpcSlot);
  const engine = engineLive ? slot(engineSlot) : null;
  if (rpc !== null && (engine === null || rpc >= engine)) {
    return { slot: rpc.toString(), source: "RPC" };
  }
  if (engine !== null) return { slot: engine.toString(), source: "engine" };
  return { slot: null, source: null };
}
