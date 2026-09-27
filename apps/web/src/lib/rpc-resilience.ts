/** web3.js retries HTTP 429 internally; this adds one bounded recovery attempt. */
export function isRateLimitError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /(?:\b429\b|too many requests|rate[ -]?limit(?:ed|ing)?)/i.test(message);
}

export async function retryRateLimited<T>(
  action: () => Promise<T>,
  options: {
    attempts?: number;
    initialDelayMs?: number;
    cancelled?: () => boolean;
    sleep?: (ms: number) => Promise<void>;
  } = {},
): Promise<T> {
  const attempts = options.attempts ?? 2;
  const initialDelayMs = options.initialDelayMs ?? 2_500;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  if (!Number.isInteger(attempts) || attempts < 1 || attempts > 3) throw new RangeError("attempts must be between 1 and 3");
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (options.cancelled?.()) throw new Error("RPC check cancelled.");
    try { return await action(); }
    catch (error) {
      if (!isRateLimitError(error) || attempt === attempts - 1 || options.cancelled?.()) throw error;
      await sleep(initialDelayMs * 2 ** attempt);
    }
  }
  throw new Error("RPC retry limit reached.");
}

/** A wallet action reads the RPC slot even when the public engine feed is healthy. */
export function needsRpcCashoutSlot(input: { hasOpenBet: boolean }): boolean {
  return input.hasOpenBet;
}
