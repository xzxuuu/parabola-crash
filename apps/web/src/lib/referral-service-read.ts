/** A read-only service check must stop waiting even if its response body stalls.
 * The caller's lifetime signal remains separate, so a deadline permits retry. */
export async function readReferralService<T>(read: (signal: AbortSignal) => Promise<T>,
  lifetime: AbortSignal, timeoutMs = 12_000): Promise<T> {
  const controller = new AbortController();
  const cancel = () => controller.abort();
  let rejectAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    rejectAbort = () => reject(new Error("Invite service is temporarily unavailable."));
    controller.signal.addEventListener("abort", rejectAbort, { once: true });
  });
  lifetime.addEventListener("abort", cancel, { once: true });
  const deadline = setTimeout(cancel, timeoutMs);
  try {
    if (lifetime.aborted) controller.abort();
    if (controller.signal.aborted) return await aborted;
    return await Promise.race([read(controller.signal), aborted]);
  } finally {
    clearTimeout(deadline);
    lifetime.removeEventListener("abort", cancel);
    if (rejectAbort) controller.signal.removeEventListener("abort", rejectAbort);
  }
}
