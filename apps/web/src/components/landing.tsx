"use client";

import { useEffect, useId, useState } from "react";
import Link from "next/link";
import { Activity, ArrowDown, ArrowRight, ArrowUpRight, Blocks, Fingerprint, Landmark, Link2, ScanLine } from "lucide-react";
import { useEngine } from "@/lib/engine";
import { landingFeedPresentation } from "@/lib/landing-feed";
import { clearPendingReferral, readPendingReferral, REFERRAL_CHANGE_EVENT, type PendingReferral } from "@/lib/referral-invite";
import { PrototypeNotice, SiteFooter, SiteHeader } from "./site-chrome";
import styles from "./landing.module.css";

// A deterministic, decorative wireframe. It contains no game data or quote.
function orbitalPoint(u: number, v: number) {
  const radius = 166 + 57 * Math.cos(v);
  const x = radius * Math.cos(u);
  const y = radius * Math.sin(u);
  const z = 57 * Math.sin(v);
  const tiltedY = y * Math.cos(1.02) - z * Math.sin(1.02);
  const tiltedZ = y * Math.sin(1.02) + z * Math.cos(1.02);
  const turnedX = x * Math.cos(-0.32) + tiltedZ * Math.sin(-0.32);
  const turnedZ = -x * Math.sin(-0.32) + tiltedZ * Math.cos(-0.32);
  const rotatedX = turnedX * Math.cos(-0.4) - tiltedY * Math.sin(-0.4);
  const rotatedY = turnedX * Math.sin(-0.4) + tiltedY * Math.cos(-0.4);
  const perspective = 820 / (820 - turnedZ);
  return `${(355 + rotatedX * perspective * 1.25).toFixed(2)},${(300 + rotatedY * perspective * 1.25).toFixed(2)}`;
}

const orbitalMeridians = Array.from({ length: 64 }, (_, meridian) =>
  Array.from({ length: 49 }, (_, point) => `${point ? "L" : "M"}${orbitalPoint(meridian * Math.PI / 32, point * Math.PI / 24)}`).join(" "));
const orbitalParallels = Array.from({ length: 22 }, (_, parallel) =>
  Array.from({ length: 97 }, (_, point) => `${point ? "L" : "M"}${orbitalPoint(point * Math.PI / 48, parallel * Math.PI / 11)}`).join(" "));

function OrbitalArtwork() {
  const id = useId();
  return <svg className={styles.orbitalSvg} viewBox="0 0 720 610" aria-hidden="true" focusable="false">
    <defs>
      <linearGradient id={`${id}-mesh`} x1="5%" y1="100%" x2="95%" y2="0%">
        <stop offset="0" stopColor="#745adf" /><stop offset=".35" stopColor="#aa77e8" /><stop offset=".65" stopColor="#ef94df" /><stop offset="1" stopColor="#d9caff" />
      </linearGradient>
      <linearGradient id={`${id}-flight`} x1="0" y1="1" x2="1" y2="0">
        <stop offset="0" stopColor="#9067ef" stopOpacity="0" /><stop offset=".5" stopColor="#ef8cdf" /><stop offset="1" stopColor="#9af3f4" />
      </linearGradient>
      <radialGradient id={`${id}-aura`}>
        <stop offset="0" stopColor="#b16bdf" stopOpacity=".25" /><stop offset=".55" stopColor="#7a45cb" stopOpacity=".1" /><stop offset="1" stopColor="#7a45cb" stopOpacity="0" />
      </radialGradient>
      <filter id={`${id}-glow`} x="-60%" y="-60%" width="220%" height="220%"><feGaussianBlur stdDeviation="7" /></filter>
    </defs>
    <ellipse cx="355" cy="310" rx="340" ry="245" fill={`url(#${id}-aura)`} />
    <g stroke="#afa0df" fill="none" opacity=".18">
      <ellipse cx="355" cy="310" rx="300" ry="198" transform="rotate(-25 355 310)" strokeDasharray="3 9" />
      <ellipse cx="355" cy="310" rx="339" ry="237" transform="rotate(-25 355 310)" />
      <path d="M22 310H688 M355 52V566" strokeDasharray="2 10" />
      <path d="M46 72h20m-10-10v20 M644 503h20m-10-10v20 M92 502h14m-7-7v14 M596 93h14m-7-7v14" stroke="#e2c5ff" />
    </g>
    <ellipse cx="350" cy="517" rx="218" ry="24" fill="#a953d4" opacity=".08" filter={`url(#${id}-glow)`} />
    <g className={styles.orbitalMesh} fill="none" stroke={`url(#${id}-mesh)`}>
      {orbitalParallels.map((d, index) => <path key={`p${index}`} d={d} strokeWidth={index % 5 === 0 ? 1.3 : .7} opacity={index % 5 === 0 ? .8 : .37} />)}
      {orbitalMeridians.map((d, index) => <path key={`m${index}`} d={d} strokeWidth=".75" opacity={index % 4 === 0 ? .8 : .45} />)}
    </g>
    <path d="M72 456C228 453 327 403 396 315S515 122 637 95" fill="none" stroke={`url(#${id}-flight)`} strokeWidth="8" opacity=".7" filter={`url(#${id}-glow)`} />
    <path d="M72 456C228 453 327 403 396 315S515 122 637 95" fill="none" stroke={`url(#${id}-flight)`} strokeWidth="2.5" />
    <circle cx="637" cy="95" r="16" fill="#9af3f4" opacity=".3" filter={`url(#${id}-glow)`} />
    <circle cx="637" cy="95" r="4" fill="#c7ffff" />
    <circle cx="637" cy="95" r="10" fill="none" stroke="#9af3f4" opacity=".6" />
  </svg>;
}

const destinations = [
  { number: "01", name: "Play the curve.", kind: "CRASH", href: "/game", action: "Explore Crash", Icon: Activity,
    copy: "Request cashout during the flight. Inclusion timing and the revealed result determine settlement.", className: styles.playCard },
  { number: "02", name: "Back the bankroll.", kind: "VAULT", href: "/vault", action: "Explore Bankroll", Icon: Landmark,
    copy: "Hold vault shares. Their test-SOL value can rise or fall with play.", className: styles.vaultCard },
  { number: "03", name: "Follow the proof.", kind: "VERIFY", href: "/fairness", action: "Open Verify", Icon: ScanLine,
    copy: "Recalculate round math and payouts from finalized Solana account bytes.", className: styles.verifyCard },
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
        <span>Invite <strong>{invite.code.length <= 24 ? "@" + invite.code : invite.code.slice(0, 6) + "…" + invite.code.slice(-4)}</strong> saved. Review it before betting. A link or deposit earns no reward.</span>
        <Link href="/referrals">Review invite <ArrowRight size={15} aria-hidden="true" /></Link>
        <button type="button" onClick={() => { clearPendingReferral(); setInvite(null); }}>Remove</button>
      </div>}

      <section className={styles.hero} aria-labelledby="landing-title">
        <div className={styles.heroCopy}>
          <div className={styles.eyebrow}><span className={styles.signalMark} aria-hidden="true" /> A NEW ANGLE ON ON-CHAIN PLAY</div>
          <h1 id="landing-title">Ride the<br /><span>curve.</span></h1>
          <p className={styles.lede}>On-chain Crash. A shared bankroll.<br />Proof you can inspect.</p>
          <p className={styles.heroDescription}>Explore the flight with test SOL, or look under the hood. Every revealed round has math to check.</p>
          <div className={styles.actions}>
            <Link href="/game" className={styles.primary}>Explore Crash <ArrowUpRight size={20} aria-hidden="true" /></Link>
            <Link href="#how-it-works" className={styles.secondary}>How it works <ArrowDown size={17} aria-hidden="true" /></Link>
          </div>
          <p className={styles.heroRisk}><span aria-hidden="true">↳</span> Devnet only. Bets and vault shares can lose test SOL.</p>
        </div>

        <div className={styles.heroVisual}>
          <div className={styles.artwork} aria-hidden="true">
            <div className={styles.artTopline}><span>PARABOLA / FLIGHT STUDY</span><span>01 — ∞</span></div>
            <OrbitalArtwork />
            <div className={styles.artCoordinate}>ILLUSTRATION · NOT A LIVE QUOTE</div>
            <div className={styles.artEdge}>COMMIT / PLAY / REVEAL</div>
          </div>
          <div className={styles.feed} role="group" aria-label="Advisory engine feed">
            <div className={styles.feedHeader}>
              <span>ENGINE FEED <span className={styles.advisory}>/ ADVISORY</span></span>
              <span className={styles.feedStatus} role="status"><i className={feed.usable ? styles.connected : ""} aria-hidden="true" />{feed.statusLabel}{feed.phase ? ` · ${feed.phase.toUpperCase()}` : ""}</span>
            </div>
            <div className={styles.feedReadout}>
              <div><span>ROUND {feed.roundLabel}</span><strong>{feed.reading}</strong></div>
              <Activity size={31} strokeWidth={1.25} aria-hidden="true" />
            </div>
            <p>{feed.readingLabel}</p>
          </div>
        </div>
      </section>

      <div className={styles.protocolStrip} role="group" aria-label="Protocol overview">
        <div><Blocks size={17} aria-hidden="true" /><span>BUILT ON SOLANA</span></div>
        <div><Fingerprint size={18} aria-hidden="true" /><span>COMMITTED BEFORE PLAY</span></div>
        <div><ScanLine size={18} aria-hidden="true" /><span>CHECKABLE AFTER REVEAL</span></div>
        <Link href="/docs">Read the protocol <ArrowUpRight size={16} aria-hidden="true" /></Link>
      </div>

      <section className={styles.explore} aria-labelledby="explore-title">
        <div className={styles.sectionHeading}>
          <div><span className={styles.eyebrow}>01 / FIND YOUR ANGLE</span><h2 id="explore-title">One protocol.<br /><span>Three ways in.</span></h2></div>
          <p>Play, provide liquidity, or inspect the result.<br />Start with the part you want to understand.</p>
        </div>
        <div className={styles.cards}>
          {destinations.map(({ number, name, kind, href, action, Icon, copy, className }) => <Link key={href} href={href} className={`${styles.card} ${className}`}>
            <div className={styles.cardTop}><span>{number} / {kind}</span><ArrowUpRight size={20} aria-hidden="true" /></div>
            <div className={styles.cardSymbol} aria-hidden="true"><Icon size={35} strokeWidth={1.3} /></div>
            <h3>{name}</h3><p>{copy}</p>
            <span className={styles.cardAction}>{action} <ArrowRight size={16} aria-hidden="true" /></span>
          </Link>)}
        </div>
      </section>

      <section id="how-it-works" tabIndex={-1} className={styles.howItWorks} aria-labelledby="flight-title">
        <div className={styles.processIntro}>
          <span className={styles.eyebrow}>02 / INSIDE THE FLIGHT</span>
          <h2 id="flight-title">Sealed first.<br /><span>Revealed later.</span></h2>
          <p>The rising quote is only part of the story. The outcome stays sealed during play; verification comes after reveal.</p>
          <Link href="/docs#crash" className={styles.textLink}>Understand the game <ArrowUpRight size={17} aria-hidden="true" /></Link>
          <div className={styles.processOrbit} aria-hidden="true"><span /><span /><span /><i /></div>
        </div>
        <ol className={styles.steps} role="list">
          <li><span className={styles.stepNumber}>01</span><div><h3>Commit.</h3><p>A seed commitment anchors the round before play begins.</p></div><Fingerprint size={23} strokeWidth={1.3} aria-hidden="true" /></li>
          <li><span className={styles.stepNumber}>02</span><div><h3>Request.</h3><p>During the flight, request cashout. Its on-chain inclusion slot sets the quote.</p></div><Activity size={23} strokeWidth={1.3} aria-hidden="true" /></li>
          <li><span className={styles.stepNumber}>03</span><div><h3>Reveal &amp; verify.</h3><p>After reveal, inspect round math and bet settlement from finalized Solana accounts.</p></div><ScanLine size={23} strokeWidth={1.3} aria-hidden="true" /></li>
        </ol>
        <p className={styles.processRisk}>A cashout request can still lose. Timing and the revealed outcome both matter.</p>
      </section>

      <section className={styles.proof} aria-labelledby="proof-title">
        <div className={styles.proofGlyph} aria-hidden="true"><Fingerprint size={59} strokeWidth={1} /></div>
        <div className={styles.proofCopy}><span className={styles.eyebrow}>03 / LOOK UNDER THE HOOD</span><h2 id="proof-title">Don’t just watch.<br /><span>Check the math.</span></h2><p>Inspect revealed rounds and payouts yourself. Verifiable math does not prove unbiased outcomes or timely execution.</p></div>
        <Link href="/fairness" className={styles.proofLink}>Open Verify <ArrowUpRight size={23} aria-hidden="true" /></Link>
      </section>

      <div className={styles.pilotNote}><span>EXPERIMENT IN PROGRESS</span><p>Unaudited Devnet pilot. Test SOL only. Referral rewards are disabled; a link or deposit earns no reward.</p><Link href="/fairness#trust-limits">Know the limits <ArrowUpRight size={15} aria-hidden="true" /></Link></div>
    </main>
    <SiteFooter />
  </div>;
}
