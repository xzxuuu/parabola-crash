import type { PublicKey } from "@solana/web3.js";

const STORAGE_KEY = "parabola-play-position-hints-v1";
const MAX_HINTS = 8;
const MAX_U64 = (1n << 64n) - 1n;
type StorageLike = Pick<Storage, "getItem" | "setItem" | "removeItem">;
type Hint = { owner: string; program: string; genesis: string; roundId: string; savedAt: number };

function validRoundId(value: unknown): value is string {
  if (typeof value !== "string" || !/^(0|[1-9][0-9]{0,19})$/.test(value)) return false;
  return BigInt(value) <= MAX_U64;
}

function getStorage(storage?: StorageLike): StorageLike | null {
  if (storage) return storage;
  if (typeof window === "undefined") return null;
  try { return window.localStorage; } catch { return null; }
}

function readAll(storage: StorageLike): Hint[] {
  const raw = storage.getItem(STORAGE_KEY);
  if (!raw || raw.length > 4096) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.slice(0, MAX_HINTS).filter((value): value is Hint => {
      if (value === null || typeof value !== "object") return false;
      const entry = value as Partial<Hint>;
      return typeof entry.owner === "string" && typeof entry.program === "string" &&
        typeof entry.genesis === "string" && entry.genesis.length > 0 && entry.genesis.length <= 128 &&
        validRoundId(entry.roundId) && Number.isSafeInteger(entry.savedAt) &&
        typeof entry.savedAt === "number" && entry.savedAt >= 0;
    });
  } catch { return []; }
}

/** This is only a lookup hint. Its derived PDA and account data must be
 * checked on-chain before displaying a position or enabling any action. */
export function readPlayPositionHint(owner: PublicKey, program: PublicKey, genesis: string,
  storage?: StorageLike): string | null {
  const target = getStorage(storage);
  if (!target || !genesis) return null;
  try {
    return readAll(target).find((item) => item.owner === owner.toBase58() &&
      item.program === program.toBase58() && item.genesis === genesis)?.roundId ?? null;
  } catch { return null; }
}

/** Save before posting a sponsored bet: an uncertain relay acknowledgment may
 * still become a real on-chain position after the tab closes. */
export function rememberPlayPositionHint(owner: PublicKey, program: PublicKey, genesis: string,
  roundId: string, storage?: StorageLike): void {
  const target = getStorage(storage);
  if (!target || !genesis || genesis.length > 128 || !validRoundId(roundId)) return;
  try {
    const current = readAll(target).filter((item) => !(item.owner === owner.toBase58() &&
      item.program === program.toBase58() && item.genesis === genesis));
    target.setItem(STORAGE_KEY, JSON.stringify([{ owner: owner.toBase58(), program: program.toBase58(),
      genesis, roundId, savedAt: Date.now() }, ...current].slice(0, MAX_HINTS)));
  } catch { /* Storage may be disabled; normal chain scans remain available. */ }
}

export function forgetPlayPositionHint(owner: PublicKey, program: PublicKey, genesis: string,
  roundId: string, storage?: StorageLike): void {
  const target = getStorage(storage);
  if (!target) return;
  try {
    const current = readAll(target);
    target.setItem(STORAGE_KEY, JSON.stringify(current.filter((item) => !(item.owner === owner.toBase58() &&
      item.program === program.toBase58() && item.genesis === genesis && item.roundId === roundId))));
  } catch { /* Ignored; an old hint is still only a lookup hint. */ }
}
