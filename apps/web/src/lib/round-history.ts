type HistoryRound = { id: string; phase: string };

function finalRound(phase: string): boolean {
  return phase === "revealed" || phase === "refunded";
}

/** Keep a live reveal if a slower HTTP response still describes it as open. */
export function mergeRoundHistory<T extends HistoryRound>(current: T[], fetched: T[], limit = 20): T[] {
  const byId = new Map<string, T>(fetched.map((round) => [round.id, round]));
  for (const round of current) {
    const incoming = byId.get(round.id);
    if (!incoming || finalRound(round.phase) && !finalRound(incoming.phase)) byId.set(round.id, round);
  }
  return [...byId.values()].sort((a, b) => {
    const left = BigInt(a.id);
    const right = BigInt(b.id);
    return left === right ? 0 : left > right ? -1 : 1;
  }).slice(0, limit);
}
