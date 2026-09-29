import type { Metadata } from "next";
import "./globals.css";
import "@solana/wallet-adapter-react-ui/styles.css";
import "./vaporwave.css";
import { Providers } from "./providers";

export const metadata: Metadata = {
  title: "PARABOLA — On-chain crash and bankroll",
  description:
    "An unaudited Devnet test-SOL crash pilot with a shared bankroll. Explore the game, manage vault shares, and verify revealed outcomes on-chain.",
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en">
      <body>
        <a className="skip-link" href="#main-content">Skip to content</a>
        <Providers>{children}</Providers>
      </body>
    </html>
  );
}
