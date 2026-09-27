export type CountdownPhase = "betting" | "intermission";

export interface RoundCountdownInput {
  phase: CountdownPhase;
  startSlot?: string | null;
  currentSlot?: string | null;
  nextRoundEarliestSlot?: string | null;
  serverTime?: string | null;
  connected?: boolean;
  nowMs?: number | null;
}

export interface RoundCountdownView {
  display: string;
  compactDisplay: string;
  detail: string;
  status: "counting" | "closing" | "opening" | "syncing" | "offline";
  slotsLeft: bigint | null;
}

const ESTIMATED_SLOT_MS = 400;

function clockText(seconds: number): string {
  const minutes = Math.floor(seconds / 60);
  const remainder = seconds % 60;
  return `${String(minutes).padStart(2, "0")}:${String(remainder).padStart(2, "0")}`;
}

/**
 * Slots determine the real cutoff. The wall-clock countdown is only an
 * approximation so it must never be used to decide whether a bet is valid.
 */
export function roundCountdownView(input: RoundCountdownInput): RoundCountdownView {
  if (input.connected === false) {
    return { display: "WAITING", compactDisplay: "Waiting", detail: "Waiting for a fresh engine slot.", status: "offline", slotsLeft: null };
  }

  const target = input.phase === "betting" ? input.startSlot : input.nextRoundEarliestSlot;
  if (!target || !input.currentSlot || !/^\d+$/.test(target) || !/^\d+$/.test(input.currentSlot)) {
    return input.phase === "betting"
      ? { display: "SYNCING", compactDisplay: "Syncing", detail: "Reading the on-chain betting cutoff slot.", status: "syncing", slotsLeft: null }
      : { display: "PENDING", compactDisplay: "Preparing", detail: "Preparing the next on-chain round; opening time is not yet known.", status: "opening", slotsLeft: null };
  }

  const slotsLeft = BigInt(target) - BigInt(input.currentSlot);
  if (slotsLeft <= 0n) {
    return input.phase === "betting"
      ? { display: "CLOSED", compactDisplay: "Closed", detail: `Bet approval must have executed before start slot ${target}. Waiting for the live flight.`, status: "closing", slotsLeft: 0n }
      : { display: "PENDING", compactDisplay: "Preparing", detail: `Earliest opening slot ${target} has passed. Waiting for a confirmed next-round commitment.`, status: "opening", slotsLeft: 0n };
  }

  // Approximate 400 ms slots, bounded to a safe Number before multiplying.
  // The serverTime belongs to the observed slot; a future timestamp is ignored.
  const observedAt = input.serverTime ? Date.parse(input.serverTime) : NaN;
  const elapsedMs = input.nowMs !== null && input.nowMs !== undefined && Number.isFinite(observedAt)
    ? Math.max(0, input.nowMs - observedAt) : 0;
  const seconds = Math.max(1, Math.ceil((Math.min(Number(slotsLeft), 1_000_000) * ESTIMATED_SLOT_MS - elapsedMs) / 1000));
  const slotWord = slotsLeft === 1n ? "slot" : "slots";
  const detail = input.phase === "betting"
    ? `${slotsLeft} observed ${slotWord} until start slot ${target}. Your bet must execute on-chain before that slot; the time is approximate.`
    : `${slotsLeft} observed ${slotWord} until the earliest possible next opening at slot ${target}. Actual opening can take longer; the time is approximate.`;
  return {
    display: `~${clockText(seconds)}`,
    compactDisplay: seconds < 60 ? `~${seconds}s` : `~${clockText(seconds)}`,
    detail,
    status: "counting",
    slotsLeft,
  };
}
