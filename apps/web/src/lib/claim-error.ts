/** Anchor code 6038 (0x1796) is BetAlreadySettled in the tracked program IDL. */
export function isBetAlreadySettledError(error: unknown): boolean {
  const parts: string[] = [];
  if (error instanceof Error) parts.push(error.message);
  else parts.push(String(error));
  if (error && typeof error === "object") {
    const value = error as { logs?: unknown; error?: { errorCode?: { code?: unknown; number?: unknown } } };
    if (Array.isArray(value.logs)) parts.push(value.logs.join(" "));
    if (value.error?.errorCode?.code === "BetAlreadySettled" || value.error?.errorCode?.number === 6038) return true;
  }
  return /BetAlreadySettled|(?:custom program error:\s*0x1796)|(?:error code:\s*6038)/i.test(parts.join(" "));
}
