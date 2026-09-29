export type VerificationMode = "round" | "bet";

export function verificationModeFromSearch(search: string): VerificationMode {
  return new URLSearchParams(search).get("bet")?.trim() ? "bet" : "round";
}

/** Async RPC responses may arrive out of order; only the last request may paint. */
export class LatestVerificationRequest {
  private revision = 0;
  begin(): number { return ++this.revision; }
  isCurrent(revision: number): boolean { return revision === this.revision; }
  invalidate(): void { this.revision += 1; }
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
