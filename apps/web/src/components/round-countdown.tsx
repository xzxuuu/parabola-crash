"use client";

import { useEffect, useState } from "react";
import { roundCountdownView, type RoundCountdownInput, type RoundCountdownView } from "@/lib/round-countdown";

export type RoundCountdownProps = Omit<RoundCountdownInput, "nowMs"> & {
  compact?: boolean;
  className?: string;
};

export function useRoundCountdown(input: Omit<RoundCountdownInput, "nowMs">): RoundCountdownView {
  const [nowMs, setNowMs] = useState<number | null>(null);
  useEffect(() => {
    const update = () => setNowMs(Date.now());
    update();
    const timer = window.setInterval(update, 250);
    return () => window.clearInterval(timer);
  }, []);
  return roundCountdownView({ ...input, nowMs });
}

export function RoundCountdown({ compact = false, className, ...input }: RoundCountdownProps) {
  const view = useRoundCountdown(input);
  return (
    <span className={className} role="timer" aria-live="off" aria-label={view.detail} title={view.detail} data-countdown-status={view.status}>
      {compact ? view.compactDisplay : view.display}
    </span>
  );
}
