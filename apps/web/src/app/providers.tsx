"use client";

import { Suspense, useEffect, useMemo } from "react";
import { ConnectionProvider, WalletProvider } from "@solana/wallet-adapter-react";
import { WalletModalProvider } from "@solana/wallet-adapter-react-ui";
import { usePathname, useSearchParams } from "next/navigation";
import { capturePendingReferralFromUrl } from "@/lib/referral-invite";
import { V4PlayMemoryProvider } from "@/components/v4-play-memory-provider";

function ReferralUrlCapture() {
  const pathname = usePathname();
  const search = useSearchParams();
  const ref = search.get("ref");
  useEffect(() => {
    if (ref) {
      capturePendingReferralFromUrl(window.location.href);
    }
  }, [pathname, ref]);
  return null;
}

export function Providers({ children }: { children: React.ReactNode }) {
  // web3.js requires an absolute HTTP URL. Browser requests still stay on this origin.
  // Server rendering only constructs the Connection; network work starts in effects.
  const endpoint = typeof window === "undefined"
    ? "http://localhost/api/solana-rpc"
    : `${window.location.origin}/api/solana-rpc`;
  const wallets = useMemo(() => [], []);
  return (
    <ConnectionProvider endpoint={endpoint}>
      <WalletProvider wallets={wallets} autoConnect>
        <WalletModalProvider>
          <Suspense fallback={null}><ReferralUrlCapture /></Suspense>
          <V4PlayMemoryProvider>{children}</V4PlayMemoryProvider>
        </WalletModalProvider>
      </WalletProvider>
    </ConnectionProvider>
  );
}
