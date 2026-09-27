import { Dashboard } from "@/components/dashboard";
import type { Metadata } from "next";

export const metadata: Metadata = { title: "Crash Game — PARABOLA" };

export default function Page() {
  return <Dashboard mode="game" />;
}
