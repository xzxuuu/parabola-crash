"use client";

import { useEffect, useId, useState } from "react";
import Link from "next/link";
import { Activity, ArrowRight, ArrowUpRight, Landmark, Link2 } from "lucide-react";
import { useEngine } from "@/lib/engine";
import { landingFeedPresentation } from "@/lib/landing-feed";
import { clearPendingReferral, readPendingReferral, REFERRAL_CHANGE_EVENT, type PendingReferral } from "@/lib/referral-invite";
import { PrototypeNotice, SiteFooter, SiteHeader } from "./site-chrome";
import styles from "./landing.module.css";

// Decorative liquid ribbon around a parabolic centerline; no feed data.
function ribbonPoint(t: number, across: number) {
  const x = 96 + 510 * t;
  const y = 480 - 428 * t * t;
  const width = (40 + 30 * Math.sin(Math.PI * t)) * (1 - .85 * t * t);
  const normalLength = Math.hypot(856 * t, 510);
  return { x: x + across * width * 856 * t / normalLength,
    y: y + across * width * 510 / normalLength };
}
function ribbonRail(across: number, reverse = false) {
  return Array.from({ length: 81 }, (_, index) => {
    const t = (reverse ? 80 - index : index) / 80;
    const point = ribbonPoint(t, across);
    return `${index ? "L" : "M"}${point.x.toFixed(2)},${point.y.toFixed(2)}`;
  }).join(" ");
}
function ribbonBand(top: number, bottom: number) {
  return `${ribbonRail(top)} ${ribbonRail(bottom, true).replace(/^M/, "L")} Z`;
}
const ribbonBody = `${ribbonRail(-1)} Q615,44 ${ribbonRail(1, true).replace(/^M/, "")} Q45,480 96,440 Z`;

function LiquidParabola() {
  const id = useId();
  return <svg className={styles.liquidSvg} viewBox="0 0 720 610" aria-hidden="true" focusable="false">
    <defs>
      <linearGradient id={`${id}-body`} gradientUnits="userSpaceOnUse" x1="70" y1="520" x2="610" y2="60">
        <stop offset="0" stopColor="#58327d" /><stop offset=".18" stopColor="#e9a9df" /><stop offset=".35" stopColor="#8960bf" /><stop offset=".53" stopColor="#b3a4ef" /><stop offset=".72" stopColor="#51478a" /><stop offset=".87" stopColor="#97dce7" /><stop offset="1" stopColor="#e2d2fa" />
      </linearGradient>
      <linearGradient id={`${id}-edge`} x1="0" y1="1" x2="1" y2="0">
        <stop offset="0" stopColor="#f8a6e2" /><stop offset=".46" stopColor="#cdb8ff" /><stop offset="1" stopColor="#a5f6f0" />
      </linearGradient>
      <linearGradient id={`${id}-shine`} x1="0" y1="1" x2="1" y2="0">
        <stop offset="0" stopColor="#fff1fb" stopOpacity=".8" /><stop offset=".37" stopColor="#eabdf7" stopOpacity=".12" /><stop offset=".65" stopColor="#e6e5ff" stopOpacity=".78" /><stop offset="1" stopColor="#c8ffff" stopOpacity=".2" />
      </linearGradient>
      <radialGradient id={`${id}-aura`}>
        <stop offset="0" stopColor="#9d51cf" stopOpacity=".22" /><stop offset="1" stopColor="#6c32a3" stopOpacity="0" />
      </radialGradient>
      <filter id={`${id}-soft`} x="-40%" y="-40%" width="180%" height="180%"><feGaussianBlur stdDeviation="9" /></filter>
      <filter id={`${id}-polish`} x="-30%" y="-30%" width="160%" height="160%"><feGaussianBlur stdDeviation="2.5" /></filter>
    </defs>
    <ellipse cx="380" cy="338" rx="325" ry="252" fill={`url(#${id}-aura)`} />
    <g className={styles.liquidRibbon}>
      <path d={ribbonBody} fill={`url(#${id}-edge)`} opacity=".2" filter={`url(#${id}-soft)`} />
      <path d={ribbonBody} fill={`url(#${id}-body)`} />
      <path d={ribbonBand(.18, 1)} fill="#17122f" opacity=".38" />
      <path d={ribbonBand(-.95, -.43)} fill={`url(#${id}-shine)`} opacity=".72" />
      <path d={ribbonBand(-.4, .15)} fill={`url(#${id}-shine)`} opacity=".8" filter={`url(#${id}-polish)`} />
      <path d={ribbonRail(-1)} fill="none" stroke={`url(#${id}-edge)`} strokeWidth="2" opacity=".9" />
      <path d={ribbonRail(-.48)} fill="none" stroke={`url(#${id}-shine)`} strokeWidth="7" opacity=".7" filter={`url(#${id}-polish)`} />
      <path d={ribbonRail(.17)} fill="none" stroke={`url(#${id}-edge)`} strokeWidth="1.5" opacity=".65" />
      <path d={ribbonRail(1)} fill="none" stroke={`url(#${id}-shine)`} strokeWidth="1" opacity=".5" />
    </g>
  </svg>;
}

const destinations = [
  { number: "01", name: "Crash.", href: "/game", action: "Play Crash", Icon: Activity,
    copy: "Request cashout during the flight. A request can still lose.", className: styles.playCard },
  { number: "02", name: "Bankroll.", href: "/vault", action: "Open Bankroll", Icon: Landmark,
    copy: "Hold vault shares. Their test-SOL value can rise or fall.", className: styles.vaultCard },
] as const;

export function Landing() {
  const { connectionStatus, feedFresh, state } = useEngine();
  const feed = landingFeedPresentation({ connectionStatus, feedFresh, state });
  const [invite, setInvite] = useState<PendingReferral | null>(null);
  useEffect(() => {
    const refresh = () => setInvite(readPendingReferral());
    refresh();
    window.addEventListener(REFERRAL_CHANGE_EVENT, refresh);
    return () => window.removeEventListener(REFERRAL_CHANGE_EVENT, refresh);
  }, []);
  return <div className={`site-frame ${styles.page}`}>
    <SiteHeader live={feed.usable} />
    <main id="main-content" tabIndex={-1} className={styles.main}>
      <div className={styles.notice}><PrototypeNotice /></div>
      {invite && <div className={styles.inviteNotice} role="status">
        <Link2 size={17} aria-hidden="true" />
        <span>Invite <strong>{invite.code.length <= 24 ? "@" + invite.code : invite.code.slice(0, 6) + "…" + invite.code.slice(-4)}</strong> saved. A link or deposit earns no reward.</span>
        <Link href="/referrals" aria-label="Review saved invite">Review <ArrowRight size={15} aria-hidden="true" /></Link>
        <button type="button" onClick={() => { clearPendingReferral(); setInvite(null); }}>Remove</button>
      </div>}

      <section className={styles.hero} aria-labelledby="landing-title">
        <div className={styles.heroCopy}>
          <h1 id="landing-title">Ride the<br /><span>curve.</span></h1>
          <p className={styles.lede}>On-chain Crash. A shared bankroll.</p>
          <div className={styles.actions}>
            <Link href="/game" className={styles.primary}>Play Crash <ArrowUpRight size={20} aria-hidden="true" /></Link>
            <Link href="/vault" className={styles.secondary}>Bankroll <ArrowUpRight size={18} aria-hidden="true" /></Link>
          </div>
          <p className={styles.heroRisk}>Devnet only. Bets and vault shares can lose test SOL.</p>
        </div>
        <div className={styles.heroVisual}>
          <div className={styles.artwork} aria-hidden="true"><LiquidParabola /><span className={styles.artCaption}>ILLUSTRATION</span></div>
          <div className={styles.feed} role="group" aria-label="Advisory engine feed">
            <div className={styles.feedHeader}>
              <span>Advisory feed</span>
              <span className={styles.feedStatus} role="status"><i className={feed.usable ? styles.connected : ""} aria-hidden="true" />{feed.statusLabel}{feed.phase ? ` · ${feed.phase.toUpperCase()}` : ""}</span>
            </div>
            {feed.usable && <div className={styles.feedReadout}><span>ROUND {feed.roundLabel}</span><strong>{feed.reading}</strong><small>{feed.readingLabel}</small></div>}
          </div>
        </div>
      </section>

      <section className={styles.explore} aria-labelledby="explore-title">
        <h2 id="explore-title">One protocol.<br /><span>Two ways in.</span></h2>
        <div className={styles.cards}>
          {destinations.map(({ number, name, href, action, Icon, copy, className }) => <Link key={href} href={href} className={`${styles.card} ${className}`}>
            <div className={styles.cardTop}><span>{number}</span><ArrowUpRight size={20} aria-hidden="true" /></div>
            <Icon className={styles.cardIcon} size={30} strokeWidth={1.3} aria-hidden="true" />
            <h3>{name}</h3><p>{copy}</p>
            <span className={styles.cardAction}>{action} <ArrowRight size={16} aria-hidden="true" /></span>
          </Link>)}
        </div>
        <div className={styles.supportLinks}><Link href="/fairness">Check the math <ArrowUpRight size={16} aria-hidden="true" /></Link><Link href="/docs">Read the guide <ArrowUpRight size={16} aria-hidden="true" /></Link></div>
      </section>
    </main>
    <SiteFooter />
  </div>;
}
