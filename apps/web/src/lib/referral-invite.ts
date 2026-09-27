import { PublicKey } from "@solana/web3.js";
import { engineUrl } from "./engine";

const STORAGE_KEY = "parabola-pending-referral-v1";
export const REFERRAL_CHANGE_EVENT = "parabola:referral-change";
const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const HANDLE_PATTERN = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;

export type PendingReferral = { code: string; capturedAt: number };
export type ResolvedReferral = { wallet: string; handle: string | null; code: string };

function isCanonicalWallet(value: string): boolean {
  if (value.length < 32 || value.length > 44) return false;
  try { return new PublicKey(value).toBase58() === value; }
  catch { return false; }
}

export function canonicalReferralCode(input: string): string | null {
  const value = input.trim();
  if (isCanonicalWallet(value)) return value;
  const handle = value.toLowerCase();
  return handle.length >= 3 && handle.length <= 24 && HANDLE_PATTERN.test(handle) ? handle : null;
}

export function readPendingReferral(): PendingReferral | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const item = JSON.parse(raw) as Partial<PendingReferral>;
    if (typeof item.code !== "string" || typeof item.capturedAt !== "number" ||
      canonicalReferralCode(item.code) !== item.code || !Number.isSafeInteger(item.capturedAt) ||
      item.capturedAt > Date.now() || Date.now() - item.capturedAt > INVITE_TTL_MS) {
      window.localStorage.removeItem(STORAGE_KEY);
      return null;
    }
    return { code: item.code, capturedAt: item.capturedAt };
  } catch { return null; }
}

export function capturePendingReferralFromUrl(url?: string | URL): PendingReferral | null {
  if (typeof window === "undefined") return null;
  const source = url ?? window.location.href;
  const parsed = typeof source === "string" ? new URL(source, window.location.origin) : source;
  const values = parsed.searchParams.getAll("ref");
  if (values.length !== 1) return readPendingReferral();
  const code = canonicalReferralCode(values[0]);
  if (!code) return readPendingReferral();
  const pending = { code, capturedAt: Date.now() };
  try { window.localStorage.setItem(STORAGE_KEY, JSON.stringify(pending)); }
  catch { /* Private browsing can deny storage; the current page can still use the URL. */ }
  window.dispatchEvent(new CustomEvent(REFERRAL_CHANGE_EVENT, { detail: pending }));
  return pending;
}

export function clearPendingReferral(): void {
  if (typeof window === "undefined") return;
  try { window.localStorage.removeItem(STORAGE_KEY); } catch { /* Storage may be unavailable. */ }
  window.dispatchEvent(new CustomEvent(REFERRAL_CHANGE_EVENT, { detail: null }));
}

export async function resolveReferralCode(code: string): Promise<ResolvedReferral> {
  const canonical = canonicalReferralCode(code);
  if (!canonical) throw new Error("Enter a valid invite handle or Solana address.");
  if (!engineUrl) throw new Error("Referral service is unavailable.");
  const response = await fetch(engineUrl + "/api/referrals/resolve?ref=" + encodeURIComponent(canonical), { cache: "no-store" });
  const value = await response.json().catch(() => ({})) as Record<string, unknown>;
  if (!response.ok) throw new Error(typeof value.error === "string" ? value.error : "Invite code could not be resolved.");
  if (typeof value.wallet !== "string" || !isCanonicalWallet(value.wallet) ||
    (value.handle !== null && (typeof value.handle !== "string" ||
      value.handle.length < 3 || value.handle.length > 24 || !HANDLE_PATTERN.test(value.handle))) ||
    value.code !== canonical) {
    throw new Error("Referral lookup returned an invalid wallet or code.");
  }
  return value as ResolvedReferral;
}
