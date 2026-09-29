"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { ArrowUpRight, CircleHelp, Menu, X } from "lucide-react";
import { WalletMultiButton } from "@solana/wallet-adapter-react-ui";
import { useWallet } from "@solana/wallet-adapter-react";
import { engineUrl } from "@/lib/engine";
import { handleForReadScope, ReferralHandleReads,
  type ReferralHandleSnapshot } from "@/lib/referral-handle-read";

const routes = [
  { href: "/", label: "Home" },
  { href: "/game", label: "Crash" },
  { href: "/vault", label: "Bankroll" },
  { href: "/fairness", label: "Verify" },
  { href: "/referrals", label: "Invite" },
  { href: "/docs", label: "Guide" },
] as const;

export function SiteHeader({ live = false }: { live?: boolean }) {
  const path = usePathname();
  const { publicKey, connected, wallet } = useWallet();
  const walletAddress = connected ? publicKey?.toBase58() || null : null;
  const [menuOpen, setMenuOpen] = useState(false);
  const menuButton = useRef<HTMLButtonElement>(null);
  const navigation = useRef<HTMLElement>(null);
  const [handleSnapshot, setHandleSnapshot] = useState<ReferralHandleSnapshot | null>(null);
  const network = process.env.NEXT_PUBLIC_SOLANA_NETWORK || "devnet";
  const handleScope = useMemo(() => Object.freeze({ owner: walletAddress,
    serviceUrl: engineUrl || null, adapter: wallet?.adapter, network }),
  [walletAddress, wallet?.adapter, network]);
  const handle = handleForReadScope(handleSnapshot, handleScope);

  useEffect(() => { setMenuOpen(false); }, [path]);
  useEffect(() => {
    if (!menuOpen) return;
    // The mobile disclosure follows the links in DOM order. Move focus into
    // the open navigation so Tab reaches those links before page content.
    navigation.current?.querySelector<HTMLAnchorElement>("a")?.focus();
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setMenuOpen(false); menuButton.current?.focus();
      }
    };
    const closeOutside = (event: Event) => {
      const target = event.target;
      if (target instanceof Node && !navigation.current?.contains(target) &&
          !menuButton.current?.contains(target)) setMenuOpen(false);
    };
    window.addEventListener("keydown", closeOnEscape);
    document.addEventListener("pointerdown", closeOutside);
    document.addEventListener("focusin", closeOutside);
    return () => {
      window.removeEventListener("keydown", closeOnEscape);
      document.removeEventListener("pointerdown", closeOutside);
      document.removeEventListener("focusin", closeOutside);
    };
  }, [menuOpen]);

  useEffect(() => {
    setHandleSnapshot(null);
    if (!handleScope.owner || !handleScope.serviceUrl) return;
    const reads = new ReferralHandleReads();
    const refresh = () => {
      void reads.refresh(handleScope, async (signal) => {
        const response = await fetch(handleScope.serviceUrl +
          "/api/referrals/handle?wallet=" + encodeURIComponent(handleScope.owner!),
        { cache: "no-store", signal });
        if (!response.ok) throw new Error("Handle lookup is unavailable.");
        return await response.json();
      }).then((snapshot) => {
        if (snapshot && reads.isCurrent(snapshot)) setHandleSnapshot(snapshot);
      }).catch(() => {});
    };
    refresh();
    window.addEventListener("parabola:handle-change", refresh);
    return () => { reads.invalidate(); window.removeEventListener("parabola:handle-change", refresh); };
  }, [handleScope]);

  return (
    <header className="site-header">
      <div className="site-header-inner">
        <Link href="/" className="site-brand" aria-label="Parabola home" onClick={() => setMenuOpen(false)}>
          <span className="brand-symbol" aria-hidden="true"><span /><span /><span /></span>
          <span>PARABOLA</span>
        </Link>
        <nav ref={navigation} id="main-navigation" className={`site-nav ${menuOpen ? "is-open" : ""}`} aria-label="Main navigation">
          {routes.map((route) => (
            <Link key={route.href} href={route.href} className={path === route.href ? "is-active" : ""} aria-current={path === route.href ? "page" : undefined} onClick={() => { setMenuOpen(false); if (menuOpen && path === route.href) menuButton.current?.focus(); }}>
              {route.label}
            </Link>
          ))}
        </nav>
        <div className="site-header-actions">
          <span className="site-network"><i className={live ? "online" : ""} />{network.toUpperCase()}</span>
          {handle && <Link href="/referrals" className="site-handle" title={`Referral handle @${handle}`}>@{handle}</Link>}
          <WalletMultiButton className="wallet-button" />
          <button ref={menuButton} type="button" className="site-menu-button" aria-label={menuOpen ? "Close navigation" : "Open navigation"} aria-controls="main-navigation" aria-expanded={menuOpen} onClick={() => setMenuOpen(!menuOpen)}>{menuOpen ? <X size={20} aria-hidden="true" /> : <Menu size={20} aria-hidden="true" />}</button>
        </div>
      </div>
    </header>
  );
}

export function PrototypeNotice() {
  return <div className="prototype-banner"><CircleHelp size={16} aria-hidden="true" /><strong>UNAUDITED · TEST SOL</strong><span>Verifiable math does not guarantee unbiased outcomes or timely execution. <Link href="/fairness#trust-limits">Limits</Link></span></div>;
}

export function SiteFooter({ compact = false }: { compact?: boolean }) {
  return <footer className="site-footer"><div><span className="footer-mark" aria-hidden="true">P/</span><strong>PARABOLA</strong></div>{!compact && <p>Bets and vault shares can lose test SOL. <Link href="/docs">Guide <ArrowUpRight size={13} aria-hidden="true" /></Link> · <Link href="/fairness#trust-limits">Risk &amp; proof <ArrowUpRight size={13} aria-hidden="true" /></Link></p>}</footer>;
}
