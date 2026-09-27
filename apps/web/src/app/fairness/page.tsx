import { FairnessVerifier } from "@/components/fairness-verifier";
import type { Metadata } from "next";

export const metadata: Metadata = { title: "Fairness Verifier — PARABOLA" };

export default function Page() {
  return <FairnessVerifier />;
}
