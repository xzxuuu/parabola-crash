import { Dashboard } from "@/components/dashboard";
import type { Metadata } from "next";

export const metadata: Metadata = { title: "Bankroll Vault — PARABOLA" };

export default function Page() {
  return <Dashboard mode="vault" />;
}
