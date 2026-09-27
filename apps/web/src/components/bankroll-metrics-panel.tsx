"use client";

import { useEffect, useState } from "react";
import { Activity, ShieldCheck, TrendingUp } from "lucide-react";
import { PublicKey } from "@solana/web3.js";
import { engineUrl } from "@/lib/engine";
import { formatSol } from "@/lib/format";
import { vaultPda } from "@/lib/solana-program";
import {
  currentClaimLamports, formatShareReturn, formatSignedSol, normalizeBankrollMetrics,
  type BankrollMetricsResponse,
} from "@/lib/bankroll-metrics";

/** Performance is sourced from confirmed program accounts, not a promised rate. */
export function BankrollMetricsPanel({ positionShares, programId }: { positionShares: string | null; programId: string | null }) {
  const [metrics, setMetrics] = useState<BankrollMetricsResponse | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const [unavailableReason, setUnavailableReason] = useState<string | null>(null);

  useEffect(() => {
    setMetrics(null);
    if (!engineUrl || !programId) { setUnavailable(true); return; }
    const expectedVault = vaultPda(new PublicKey(programId)).toBase58();
    let cancelled = false;
    let inFlight = false;
    const refresh = async () => {
      if (inFlight || cancelled) return;
      inFlight = true;
      try {
        const response = await fetch(`${engineUrl}/api/bankroll`, { cache: "no-store" });
        if (!response.ok) {
          const body = await response.json().catch(() => null) as { error?: unknown } | null;
          throw new Error(body?.error === "Solana RPC rate-limited bankroll verification; retry when its quota recovers"
            ? "RPC rate-limited; verified figures are temporarily unavailable."
            : "Account data unavailable.");
        }
        const next = normalizeBankrollMetrics(await response.json());
        if (next.programId !== programId || next.vaultAddress !== expectedVault) {
          throw new Error("bankroll source differs from the configured program");
        }
        if (!cancelled) { setMetrics(next); setUnavailable(false); setUnavailableReason(null); }
      } catch (error) {
        if (!cancelled) { setMetrics(null); setUnavailable(true);
          setUnavailableReason(error instanceof Error ? error.message : "Account data unavailable."); }
      } finally { inFlight = false; }
    };
    void refresh();
    const timer = setInterval(() => void refresh(), 30_000);
    return () => { cancelled = true; clearInterval(timer); };
  }, [programId]);

  const claim = metrics ? currentClaimLamports(positionShares, metrics.share.navLamports, metrics.share.supply) : null;
  const complete = metrics?.house.status === "complete";
  const roundCount = metrics?.house.rounds.length ?? 0;
  const newest = metrics?.house.rounds[0]?.roundId;
  const oldest = metrics?.house.rounds[roundCount - 1]?.roundId;
  const windowLabel = roundCount > 0
    ? `${metrics?.house.allHistory ? "ALL" : "SETTLED"} ROUNDS #${oldest}${newest !== oldest ? `–#${newest}` : ""}`
    : "NO SETTLED ROUNDS";
  const bondSlash = complete ? metrics.house.operatorBondSlashedLamports : null;
  const gameNet = complete && bondSlash !== null && metrics.house.netToSharesLamports !== null
    ? (BigInt(metrics.house.netToSharesLamports) - BigInt(bondSlash)).toString()
    : null;
  const pendingNote = metrics?.house.pendingNewestRoundId
    ? `Round #${metrics.house.pendingNewestRoundId} pending. `
    : "";
  const historyScope = pendingNote + (metrics?.house.allHistory || oldest === "0"
    ? ""
    : metrics?.house.truncatedReason
      ? `Earlier rounds omitted: ${metrics.house.truncatedReason}.`
      : `Earlier rounds omitted; showing ${roundCount} recent rounds.`);

  return (
    <section className="bankroll-performance panel" aria-label="Verified bankroll performance">
      <div className="bankroll-performance-header">
        <h3>Performance</h3>
        <span className="bankroll-source-badge"><ShieldCheck size={15} /> CONFIRMED ACCOUNTS</span>
      </div>
      <div className="bankroll-performance-grid">
        <div className="bankroll-metric">
          <div className="bankroll-metric-label"><span>NET TO SHARES</span><Activity size={17} aria-hidden="true" /></div>
          <strong>{complete ? formatSignedSol(metrics.house.netToSharesLamports, 6) : "—"}</strong>
          <span className="bankroll-metric-period">{complete ? windowLabel : metrics || unavailable ? "VERIFICATION UNAVAILABLE" : "VERIFYING ACCOUNTS"}</span>
          <p>{complete
            ? roundCount === 0
              ? "No settled rounds."
              : `Games ${formatSignedSol(gameNet, 6)} · bond ${formatSignedSol(bondSlash, 6)}. ${historyScope}`
            : metrics?.house.reason || (unavailable ? unavailableReason || "Account data unavailable." : "Checking settled bets…")}</p>
        </div>
        <div className="bankroll-metric">
          <div className="bankroll-metric-label"><span>SHARE VALUE</span><TrendingUp size={17} aria-hidden="true" /></div>
          <strong>{metrics ? formatShareReturn(metrics.share.returnPpm) : "—"}</strong>
          <span className="bankroll-metric-period">SINCE FIRST SHARE MINT</span>
          <p>Game results change share value. No fixed dividend or APR; this is not your personal return.{metrics?.share.pendingSettlement ? " Open bets may change it." : ""}</p>
        </div>
        {positionShares !== null && <div className="bankroll-metric bankroll-metric-claim">
          <div className="bankroll-metric-label"><span>YOUR SHARES VALUE</span><ShieldCheck size={17} aria-hidden="true" /></div>
          <strong>{claim === null ? "—" : `${formatSol(claim, 6)} SOL`}</strong>
          <span className="bankroll-metric-period">ESTIMATE AT VERIFIED NAV</span>
          <p>Before fees. Withdrawals require free SOL.</p>
        </div>}
      </div>
      <div className="bankroll-performance-foot">
        <span>{metrics ? `Vault, round and bet accounts · confirmed at slot ${metrics.asOfSlot}` : "Awaiting confirmed account data"}</span>
      </div>
    </section>
  );
}
