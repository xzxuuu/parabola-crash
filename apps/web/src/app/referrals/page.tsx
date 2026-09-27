import type { Metadata } from "next";
import { ReferralsPage } from "@/components/referrals-page";

export const metadata: Metadata = { title: "Wallet Referrals — PARABOLA" };

export default function Page() {
  return <ReferralsPage />;
}
