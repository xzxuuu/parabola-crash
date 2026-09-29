import type { ConnectionStatus, RoundPhase } from "./engine.ts";
import { formatMultiplier } from "./format.ts";

type LandingFeedRound = Readonly<{
  id: string;
  phase: RoundPhase;
  startSlot?: string;
  endSlot?: string;
  crashMultiplierBps?: number | null;
}>;
export type LandingFeedInput = Readonly<{
  connectionStatus: ConnectionStatus;
  feedFresh: boolean;
  state: Readonly<{
    status: "ok" | "degraded";
    round: LandingFeedRound | null;
    currentSlot?: string | null;
    multiplierBps?: number | null;
  }> | null;
}>;
export type LandingFeedPresentation = Readonly<{
  /** A fresh, healthy transport snapshot; it is still advisory engine data. */
  usable: boolean;
  /** The reported active flight also has a consistent observed slot window. */
  live: boolean;
  statusLabel: "CONNECTED" | "CONNECTING" | "RECONNECTING" | "DEGRADED" | "UNAVAILABLE";
  roundLabel: string;
  reading: string;
  readingLabel: string;
  phase: RoundPhase | null;
}>;

const U64_MAX = 0xffff_ffff_ffff_ffffn;
function unsigned(value: string | null | undefined): bigint | null {
  if (typeof value !== "string" || !/^(0|[1-9]\d{0,19})$/.test(value)) return null;
  const parsed = BigInt(value);
  return parsed <= U64_MAX ? parsed : null;
}
function multiplier(value: number | null | undefined, minimum = 10_000): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) &&
    value >= minimum && value <= 1_000_000;
}

/** Presentation only. Never project a quote, infer a reveal, or restore a stale
 * value. Freshness and transport policy remain owned by useEngine. */
export function landingFeedPresentation(input: LandingFeedInput): LandingFeedPresentation {
  const usable = input.connectionStatus === "live" && input.feedFresh && input.state?.status === "ok";
  const statusLabel = usable ? "CONNECTED"
    : input.connectionStatus === "connecting" ? "CONNECTING"
    : input.connectionStatus === "reconnecting" ? "RECONNECTING"
    : input.connectionStatus === "live" ? "DEGRADED" : "UNAVAILABLE";
  const base: LandingFeedPresentation = { usable, live: false, statusLabel,
    roundLabel: "—", reading: "—", readingLabel: "WAITING FOR FEED", phase: null };
  if (!usable) return base;
  const round = input.state?.round;
  if (!round) return { ...base, readingLabel: "NO ACTIVE ROUND" };
  if (unsigned(round.id) === null) return { ...base, readingLabel: "ROUND DATA UNAVAILABLE" };
  const known = { ...base, roundLabel: `#${round.id}` };
  if (round.phase === "revealed") {
    return { ...known, phase: "revealed",
      reading: multiplier(round.crashMultiplierBps) ? formatMultiplier(round.crashMultiplierBps) : "—",
      readingLabel: multiplier(round.crashMultiplierBps) ? "REPORTED RESULT · VERIFY" : "RESULT UNAVAILABLE" };
  }
  if (round.phase === "refunded") {
    return { ...known, phase: "refunded", reading: "REFUNDED", readingLabel: "NO CRASH RESULT" };
  }
  if (round.phase === "betting" || round.phase === "settling") {
    return { ...known, phase: round.phase, reading: "SEALED", readingLabel: "RESULT SEALED" };
  }
  if (round.phase !== "live") return { ...known, readingLabel: "ROUND DATA UNAVAILABLE" };
  const current = unsigned(input.state?.currentSlot);
  const start = unsigned(round.startSlot);
  const end = unsigned(round.endSlot);
  if (current === null || start === null || end === null || end <= start ||
      current <= start || current > end) {
    return { ...known, readingLabel: "WAITING FOR ROUND UPDATE" };
  }
  // The first executable flight slot is at 1.0103x. A normalized 1x fallback
  // is not a reported live quote and must not be presented as one.
  const quote = input.state?.multiplierBps;
  return { ...known, phase: "live", live: true,
    reading: multiplier(quote, 10_103) ? formatMultiplier(quote) : "—",
    readingLabel: multiplier(quote, 10_103) ? "LIVE QUOTE · RESULT UNKNOWN" : "QUOTE UNAVAILABLE" };
}
