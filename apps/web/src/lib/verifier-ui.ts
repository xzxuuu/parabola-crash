export type VerificationMode = "round" | "bet";

export function roundProofState(state: number, entropyCaptured: boolean):
  "revealed" | "cancelled" | "pending" {
  if (state === 2) return "cancelled";
  if (state === 1 && entropyCaptured) return "revealed";
  return "pending";
}

export function verificationModeFromSearch(search: string): VerificationMode {
  return new URLSearchParams(search).get("bet")?.trim() ? "bet" : "round";
}

/** Async RPC responses may arrive out of order; only the last request may paint. */
export class LatestVerificationRequest {
  private revision = 0;
  private scope: unknown;
  begin(scope?: unknown): number { this.scope = scope; return ++this.revision; }
  isCurrent(revision: number, scope?: unknown): boolean {
    return revision === this.revision && scope === this.scope;
  }
  invalidate(): void { this.revision += 1; }
}

/** Hide old values during render, before a changed route or RPC effect runs. */
export function verificationStateForScope<T>(snapshot: { scope: unknown; value: T },
  scope: unknown): T | null {
  return snapshot.scope === scope ? snapshot.value : null;
}

export async function copyVerificationText(
  clipboard: Pick<Clipboard, "writeText"> | undefined, value: string,
): Promise<boolean> {
  try {
    if (!clipboard) return false;
    await clipboard.writeText(value);
    return true;
  } catch { return false; }
}
