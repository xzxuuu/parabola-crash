import { engineUrl } from "./engine";

/** Best-effort pilot indexing. The server verifies the confirmed transaction itself. */
export async function reportConfirmedBetForReferral(signature: string, programId: string | null): Promise<void> {
  if (!engineUrl || !programId) return;
  try {
    const statusResponse = await fetch(engineUrl + "/api/referrals/status", { cache: "no-store" });
    if (!statusResponse.ok) return;
    const status = await statusResponse.json() as { enabled?: boolean; programId?: string; network?: string };
    if (!status.enabled || status.programId !== programId ||
      status.network !== process.env.NEXT_PUBLIC_SOLANA_NETWORK) return;
    await fetch(engineUrl + "/api/referrals/record-bet", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ signature }),
    });
  } catch { /* A tracking outage must never change a confirmed wager. Signature can be retried on Invite. */ }
}
