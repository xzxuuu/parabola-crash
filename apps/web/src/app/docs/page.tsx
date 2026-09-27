import type { Metadata } from "next";
import { DocsPage } from "@/components/docs-page";

export const metadata: Metadata = {
  title: "Guide & FAQ — PARABOLA",
  description: "How PARABOLA Crash, the bankroll vault, on-chain verification, and the Devnet invite pilot work.",
};

export default function Page() {
  return <DocsPage />;
}
