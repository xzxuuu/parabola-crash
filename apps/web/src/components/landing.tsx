"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { Activity, ArrowRight, ArrowUpRight, Landmark, Link2, ShieldCheck } from "lucide-react";
import { useEngine } from "@/lib/engine";
import { formatMultiplier } from "@/lib/format";
import { clearPendingReferral, readPendingReferral, REFERRAL_CHANGE_EVENT, type PendingReferral } from "@/lib/referral-invite";
import { PrototypeNotice, SiteFooter, SiteHeader } from "./site-chrome";

export function Landing() {
  const { connectionStatus, feedFresh, state } = useEngine();
  const [invite, setInvite] = useState<PendingReferral | null>(null);
  useEffect(() => {
    const refresh = () => setInvite(readPendingReferral());
    refresh();
    window.addEventListener(REFERRAL_CHANGE_EVENT, refresh);
    return () => window.removeEventListener(REFERRAL_CHANGE_EVENT, refresh);
  }, []);
  const live = connectionStatus === "live" && feedFresh && state?.status === "ok";
  const round = state?.round;
  const phase = round?.phase === "live" ? "LIVE" : round?.phase === "betting" ? "BETTING" : round?.phase === "settling" ? "SETTLING" : round?.phase === "revealed" ? "REVEALED" : round?.phase === "refunded" ? "REFUNDED" : "WAITING";
  const feedStatus = live ? "CONNECTED" : connectionStatus === "connecting" ? "CONNECTING" : connectionStatus === "reconnecting" ? "RECONNECTING" : connectionStatus === "live" ? "DEGRADED" : "UNAVAILABLE";

  return <div className="site-frame landing-page">
    <SiteHeader live={live} />
    <main id="main-content" tabIndex={-1} className="landing-main">
      <PrototypeNotice />
      {invite && <div className="landing-referral-notice" role="status"><Link2 size={17} aria-hidden="true" /><span>Invite <strong>{invite.code.length <= 24 ? "@" + invite.code : invite.code.slice(0, 6) + "…" + invite.code.slice(-4)}</strong> saved. Review it before betting.</span><Link href="/referrals">Review invite <ArrowRight size={15} aria-hidden="true" /></Link><button type="button" onClick={() => { clearPendingReferral(); setInvite(null); }}>Remove</button></div>}
      <section className="landing-hero">
        <div className="landing-copy">
          <h1>Crash.<br /><em>On chain.</em></h1>
          <p className="landing-lede">Bet on the rising quote or back the house with test SOL.</p>
          <div className="landing-actions"><Link href="/game" className="landing-primary">Play Crash <ArrowUpRight size={18} aria-hidden="true" /></Link><Link href="/vault" className="landing-secondary">Bankroll <ArrowRight size={18} aria-hidden="true" /></Link></div>
        </div>
        <div className="landing-instrument" role="group" aria-label="Advisory game feed">
          <div className="instrument-top"><span>CRASH</span><span className="instrument-status"><i className={live ? "online" : ""} />{live ? phase : feedStatus}</span></div>
          <div className="instrument-reading"><span>ROUND {live && round ? `#${round.id}` : "—"}</span><strong>{!live ? "—" : round?.phase === "live" ? formatMultiplier(state?.multiplierBps) : round?.phase === "revealed" ? formatMultiplier(round.crashMultiplierBps) : round?.phase === "refunded" ? "REFUNDED" : "SEALED"}</strong><small>{!live ? "WAITING FOR FEED" : round?.phase === "live" ? "LIVE QUOTE · RESULT UNKNOWN" : round?.phase === "revealed" ? "VERIFY THE RESULT" : round?.phase === "refunded" ? "NO CRASH RESULT" : "RESULT SEALED"}</small></div>
          <svg className="landing-curve" viewBox="0 0 680 270" preserveAspectRatio="none" aria-hidden="true">
            <defs><pattern id="landing-grid" width="68" height="54" patternUnits="userSpaceOnUse"><path d="M 68 0 L 0 0 0 54" fill="none" stroke="currentColor" strokeWidth="1" /></pattern></defs>
            <rect width="680" height="270" fill="url(#landing-grid)" className="curve-grid" />
            <path d="M 0 250 C 160 248, 300 238, 390 211 C 487 182, 557 117, 639 20" fill="none" stroke="currentColor" strokeWidth="3" vectorEffect="non-scaling-stroke" />
            <circle cx="639" cy="20" r="6" fill="currentColor" /><line x1="639" y1="0" x2="639" y2="270" stroke="currentColor" strokeDasharray="3 7" opacity=".45" />
          </svg>
          <div className="instrument-bottom"><span>START</span><span>CASHOUT WINDOW</span><span>REVEAL</span></div>
        </div>
      </section>

      <section className="landing-sections" aria-label="Explore Parabola"><div className="landing-cards"><Link href="/game" className="landing-card"><Activity size={25} aria-hidden="true" /><h2>Play</h2><p>Bet, then request cashout during the flight.</p><span className="landing-card-link">Crash <ArrowUpRight size={16} aria-hidden="true" /></span></Link><Link href="/vault" className="landing-card"><Landmark size={25} aria-hidden="true" /><h2>Back</h2><p>Hold vault shares. Their SOL value can rise or fall.</p><span className="landing-card-link">Bankroll <ArrowUpRight size={16} aria-hidden="true" /></span></Link><Link href="/fairness" className="landing-card"><ShieldCheck size={25} aria-hidden="true" /><h2>Verify</h2><p>Recalculate a round or payout from Solana accounts.</p><span className="landing-card-link">Fairness <ArrowUpRight size={16} aria-hidden="true" /></span></Link></div></section>
    </main>
    <SiteFooter />
  </div>;
}
