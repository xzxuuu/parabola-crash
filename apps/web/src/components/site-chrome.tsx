"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { ArrowUpRight, CircleHelp, Menu, X } from "lucide-react";
import { WalletMultiButton } from "@solana/wallet-adapter-react-ui";
import { useWallet } from "@solana/wallet-adapter-react";
import { engineUrl } from "@/lib/engine";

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
  const walletAddress = useWallet().publicKey?.toBase58() || null;
  const [menuOpen, setMenuOpen] = useState(false);
  const menuButton = useRef<HTMLButtonElement>(null);
  const [handle, setHandle] = useState<string | null>(null);
  const network = process.env.NEXT_PUBLIC_SOLANA_NETWORK || "devnet";

  useEffect(() => { setMenuOpen(false); }, [path]);
  useEffect(() => {
    if (!menuOpen) return;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") { setMenuOpen(false); menuButton.current?.focus(); }
    };
    window.addEventListener("keydown", closeOnEscape);
    return () => window.removeEventListener("keydown", closeOnEscape);
  }, [menuOpen]);

  useEffect(() => {
    setHandle(null);
    if (!walletAddress || !engineUrl) return;
    const controller = new AbortController();
    const refresh = () => {
      void fetch(engineUrl + "/api/referrals/handle?wallet=" + encodeURIComponent(walletAddress), { cache: "no-store", signal: controller.signal })
        .then((response) => response.ok ? response.json() : null)
        .then((value: { wallet?: string; handle?: string | null } | null) => {
          if (!controller.signal.aborted && value?.wallet === walletAddress &&
            typeof value.handle === "string" && /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(value.handle)) {
            setHandle(value.handle);
          }
        }).catch(() => {});
    };
    refresh();
    window.addEventListener("parabola:handle-change", refresh);
    return () => { controller.abort(); window.removeEventListener("parabola:handle-change", refresh); };
  }, [walletAddress]);

  return (
    <header className="site-header">
      <div className="site-header-inner">
        <Link href="/" className="site-brand" aria-label="Parabola home" onClick={() => setMenuOpen(false)}>
          <span className="brand-symbol"><span /><span /><span /></span>
          <span>PARABOLA</span>
        </Link>
        <nav id="main-navigation" className={`site-nav ${menuOpen ? "is-open" : ""}`} aria-label="Main navigation">
          {routes.map((route) => (
            <Link key={route.href} href={route.href} className={path === route.href || route.href === "/referrals" && path.startsWith("/referrals/") ? "is-active" : ""} aria-current={path === route.href || route.href === "/referrals" && path.startsWith("/referrals/") ? "page" : undefined} onClick={() => setMenuOpen(false)}>
              {route.label}
            </Link>
          ))}
        </nav>
        <div className="site-header-actions">
          <span className="site-network"><i className={live ? "online" : ""} />{network.toUpperCase()}</span>
          {handle && <Link href="/referrals" className="site-handle" title={`Referral handle @${handle}`}>@{handle}</Link>}
          <WalletMultiButton className="wallet-button" />
          <button ref={menuButton} type="button" className="site-menu-button" aria-label={menuOpen ? "Close navigation" : "Open navigation"} aria-controls="main-navigation" aria-expanded={menuOpen} onClick={() => setMenuOpen(!menuOpen)}>{menuOpen ? <X size={20} /> : <Menu size={20} />}</button>
        </div>
      </div>
    </header>
  );
}

export function PrototypeNotice() {
  return <div className="prototype-banner"><CircleHelp size={16} /><strong>UNAUDITED · TEST ONLY</strong><span>Verifiable math does not guarantee unbiased outcomes or timely execution. <Link href="/fairness#trust-limits">Limits</Link></span></div>;
}

export function SiteFooter() {
  return <footer className="site-footer"><div><span className="footer-mark">P/</span><strong>PARABOLA</strong></div><p>Bets and vault shares can lose SOL. <Link href="/docs">Guide <ArrowUpRight size={13} /></Link> · <Link href="/fairness#trust-limits">Risk &amp; proof <ArrowUpRight size={13} /></Link></p></footer>;
}
