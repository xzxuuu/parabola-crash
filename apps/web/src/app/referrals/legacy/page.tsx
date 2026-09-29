import type { Metadata } from "next";
import { ReferralsPage } from "@/components/referrals-page";

export const metadata: Metadata = { title: "Legacy Devnet Invite Activity — PARABOLA" };

export default function Page() {
  return <ReferralsPage view="legacy" />;
}
