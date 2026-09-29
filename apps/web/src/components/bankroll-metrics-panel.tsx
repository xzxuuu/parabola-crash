"use client";

import { useEffect, useState } from "react";
import { Activity, ShieldCheck, TrendingUp } from "lucide-react";
import { PublicKey } from "@solana/web3.js";
import { engineUrl } from "@/lib/engine";
import { formatSol } from "@/lib/format";
import { vaultPda } from "@/lib/solana-program";
import {
  currentClaimLamports, formatShareReturn, formatSignedSol, houseCoverageLabel, normalizeBankrollMetrics,
  type BankrollMetricsResponse,
} from "@/lib/bankroll-metrics";
import styles from "./page-controls.module.css";

/** Performance is sourced from confirmed program accounts, not a promised rate. */
export function BankrollMetricsPanel({ positionShares, programId }: { positionShares: string | null; programId: string | null }) {
  const [metrics, setMetrics] = useState<BankrollMetricsResponse | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const [unavailableReason, setUnavailableReason] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);

  useEffect(() => {
    setMetrics(null);
    setUnavailable(false);
    setUnavailableReason(null);
    if (!engineUrl || !programId) { setUnavailable(true); return; }
    const expectedVault = vaultPda(new PublicKey(programId)).toBase58();
    let cancelled = false;
    let inFlight = false;
    let requestController: AbortController | null = null;
    const refresh = async () => {
      if (inFlight || cancelled) return;
      inFlight = true;
      const controller = new AbortController();
      requestController = controller;
      const deadline = window.setTimeout(() => controller.abort(), 12_000);
      try {
        const response = await fetch(`${engineUrl}/api/bankroll`, { cache: "no-store", signal: controller.signal });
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
          setUnavailableReason(controller.signal.aborted ? "Verification timed out. Retry the account check."
            : error instanceof TypeError ? "Performance service unavailable. Retry the account check."
            : error instanceof Error ? error.message : "Account data unavailable."); }
      } finally { window.clearTimeout(deadline); requestController = null; inFlight = false; }
    };
    void refresh();
    const timer = setInterval(() => void refresh(), 30_000);
    return () => { cancelled = true; requestController?.abort(); clearInterval(timer); };
  }, [programId, retry]);

  const claim = metrics ? currentClaimLamports(positionShares, metrics.share.navLamports, metrics.share.supply) : null;
  const complete = metrics?.house.status === "complete";
  const roundCount = metrics?.house.rounds.length ?? 0;
  const windowLabel = metrics ? houseCoverageLabel(metrics.house) : "VERIFYING ACCOUNTS";
  const bondSlash = complete ? metrics.house.operatorBondSlashedLamports : null;
  const gameNet = complete && bondSlash !== null && metrics.house.netToSharesLamports !== null
    ? (BigInt(metrics.house.netToSharesLamports) - BigInt(bondSlash)).toString()
    : null;
  const pendingNote = metrics?.house.pendingNewestRoundId
    ? `Round #${metrics.house.pendingNewestRoundId} pending. `
    : "";
  const historyScope = pendingNote + (metrics?.house.allHistory
    ? ""
    : metrics?.house.truncatedReason
      ? `Earlier rounds omitted: ${metrics.house.truncatedReason}.`
      : `Earlier rounds omitted; showing ${roundCount} recent rounds.`);

  return (
    <section className={`bankroll-performance panel ${styles.performance}`} aria-labelledby="bankroll-performance-heading">
      <div className="bankroll-performance-header">
        <h2 id="bankroll-performance-heading">Performance</h2>
        <span className="bankroll-source-badge"><ShieldCheck size={15} aria-hidden="true" /> CONFIRMED ACCOUNTS</span>
      </div>
      <span className={styles.status} role="status">{unavailable
        ? "Bankroll performance verification is unavailable."
        : metrics ? complete ? "Bankroll account check completed."
          : "Share accounts checked; settled game history is unavailable."
          : "Checking bankroll accounts…"}</span>
      <div className="bankroll-performance-grid">
        <div className="bankroll-metric">
          <div className="bankroll-metric-label"><span>SETTLED GAME NET</span><Activity size={17} aria-hidden="true" /></div>
          <strong>{complete ? formatSignedSol(metrics.house.netToSharesLamports, 6) : "—"}</strong>
          <span className="bankroll-metric-period">{complete ? windowLabel : metrics || unavailable ? "VERIFICATION UNAVAILABLE" : "VERIFYING ACCOUNTS"}</span>
          <p>{complete
            ? roundCount === 0
              ? metrics.house.allHistory ? "No settled rounds."
                : `No verified settled rounds in this window. ${historyScope}`
              : `Games ${formatSignedSol(gameNet, 6)} · bond ${formatSignedSol(bondSlash, 6)}. ${historyScope}`
            : metrics ? metrics.house.reason || "Settled game history could not be verified."
              : unavailable ? unavailableReason || "Account data unavailable." : "Checking settled bets…"}</p>
        </div>
        <div className="bankroll-metric">
          <div className="bankroll-metric-label"><span>SHARE VALUE CHANGE</span><TrendingUp size={17} aria-hidden="true" /></div>
          <strong>{metrics ? formatShareReturn(metrics.share.returnPpm) : "—"}</strong>
          <span className="bankroll-metric-period">SINCE FIRST SHARE MINT</span>
          <p>Historical vault return, not your personal return or a promised rate.{metrics?.share.pendingSettlement ? " Open bets may change it." : ""}</p>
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
        {unavailable && engineUrl && programId && <button type="button" className={styles.retry} onClick={() => setRetry((attempt) => attempt + 1)}>Retry verification</button>}
      </div>
    </section>
  );
}
