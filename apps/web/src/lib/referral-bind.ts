import { PublicKey } from "@solana/web3.js";
import { engineUrl } from "./engine";
import { PROGRAM_ID_TEXT } from "./solana-program";

export type ReferralBinding = {
  wallet: string;
  referrer: string;
  registeredAtSlot: string;
  eligibleAfterSlot: string;
  status: "registered" | "already-registered";
};

async function json(response: Response): Promise<Record<string, unknown>> {
  const result = await response.json().catch(() => ({}));
  if (!result || typeof result !== "object") throw new Error("Referral service returned an invalid response.");
  if (!response.ok) {
    throw new Error(typeof result.error === "string" ? result.error : "Referral service is unavailable.");
  }
  return result as Record<string, unknown>;
}

function encodeSignature(signature: Uint8Array): string {
  if (!(signature instanceof Uint8Array) || signature.length !== 64) throw new Error("Wallet returned an invalid message signature.");
  let binary = "";
  for (const byte of signature) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/** A URL selects a referrer, but only this one-use wallet signature binds the player. */
export async function bindReferralWallet({
  walletAddress, referrerAddress, signMessage,
}: {
  walletAddress: string;
  referrerAddress: string;
  signMessage: (message: Uint8Array) => Promise<Uint8Array>;
}): Promise<ReferralBinding> {
  if (!engineUrl) throw new Error("Referral service is unavailable.");
  if (!signMessage) throw new Error("This wallet cannot sign referral messages.");
  const wallet = new PublicKey(walletAddress).toBase58();
  const referrer = new PublicKey(referrerAddress).toBase58();
  if (wallet !== walletAddress || referrer !== referrerAddress) throw new Error("Referral address is invalid.");
  if (wallet === referrer) throw new Error("A wallet cannot refer itself.");

  const status = await json(await fetch(engineUrl + "/api/referrals/status", { cache: "no-store" }));
  if (status.enabled !== true || typeof status.rewardsEnabled !== "boolean") throw new Error("Referral pilot is unavailable.");
  if (status.programId !== PROGRAM_ID_TEXT || status.network !== process.env.NEXT_PUBLIC_SOLANA_NETWORK ||
      typeof status.vaultAddress !== "string") {
    throw new Error("Referral service does not match this site's Solana deployment.");
  }

  const query = new URLSearchParams({ wallet, action: "register", referrer });
  const challenge = await json(await fetch(engineUrl + "/api/referrals/challenge?" + query, { cache: "no-store" }));
  const nonce = challenge.nonce;
  const expiresAt = challenge.expiresAt;
  if (typeof nonce !== "string" || !/^[A-Za-z0-9_-]{32}$/.test(nonce) ||
      typeof expiresAt !== "number" || !Number.isSafeInteger(expiresAt) ||
      expiresAt <= Date.now() || expiresAt > Date.now() + 5 * 60_000) {
    throw new Error("Referral challenge is invalid or expired.");
  }
  const expectedMessage = [
    "PARABOLA referral pilot v1",
    "Origin: " + window.location.origin,
    "Program: " + status.programId,
    "Network: " + status.network,
    "Action: register",
    "Wallet: " + wallet,
    "Referrer: " + referrer,
    "Nonce: " + nonce,
    "Expires: " + expiresAt,
    "This signature does not move funds or authorize a wager.",
  ].join("\n");
  if (challenge.message !== expectedMessage) throw new Error("Referral challenge did not match this wallet and site.");
  const signature = encodeSignature(await signMessage(new TextEncoder().encode(expectedMessage)));
  const result = await json(await fetch(engineUrl + "/api/referrals/register", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ wallet, referrer, nonce, signature }),
  }));
  if (result.wallet !== wallet || result.referrer !== referrer ||
      (result.status !== "registered" && result.status !== "already-registered") ||
      typeof result.registeredAtSlot !== "string" || !/^\d+$/.test(result.registeredAtSlot) ||
      typeof result.eligibleAfterSlot !== "string" || result.eligibleAfterSlot !== result.registeredAtSlot) {
    throw new Error("Referral binding response did not match your wallet.");
  }
  return result as ReferralBinding;
}
