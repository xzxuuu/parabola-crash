export function formatMultiplier(bps?: number | null, digits = 2) {
  if (bps === undefined || bps === null || !Number.isFinite(bps)) return "—";
  return `${(bps / 10_000).toFixed(digits)}×`;
}

/** Parse a UI multiplier into exact integer basis points; never round an entered decimal. */
export function parseMultiplierBps(input: string): number | null {
  const match = /^(0|[1-9]\d*)(?:\.(\d{1,4}))?$/.exec(input.trim());
  if (!match) return null;
  const value = BigInt(match[1]) * 10_000n + BigInt((match[2] || "").padEnd(4, "0"));
  return value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : null;
}

export function formatSol(lamports?: number | bigint | string | null, digits = 3) {
  if (lamports === undefined || lamports === null) return "—";
  try {
    const value = BigInt(lamports);
    const whole = value / 1_000_000_000n;
    const fraction = (value % 1_000_000_000n).toString().padStart(9, "0").slice(0, digits);
    return `${whole.toLocaleString("en-US")}${digits > 0 ? `.${fraction}` : ""}`;
  } catch { return "—"; }
}

export function shortAddress(address?: string | null, width = 4) {
  if (!address) return "—";
  return `${address.slice(0, width)}…${address.slice(-width)}`;
}

export function formatTime(value?: number | string | null) {
  if (!value) return "—";
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? "—"
    : date.toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
}
