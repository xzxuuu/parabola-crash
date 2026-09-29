/** Warn on same-tab route departure while a queue or slot-bound action needs
 * attention. The root layout keeps the in-memory signer and exact V4 flow. */
export function shouldWarnBeforeLeavingGame(input: {
  atRisk: boolean;
  currentUrl: string;
  destinationUrl: string;
  target?: string | null;
  download?: boolean;
  modified?: boolean;
  button?: number;
}): boolean {
  if (!input.atRisk || input.download || input.modified ||
      input.button !== undefined && input.button !== 0 ||
      input.target && input.target !== "_self") return false;
  try {
    const current = new URL(input.currentUrl);
    const destination = new URL(input.destinationUrl, current);
    // Full navigations trigger beforeunload; intercept only client-side routes
    // to avoid showing two prompts for one click.
    return destination.origin === current.origin &&
      destination.pathname !== current.pathname;
  } catch { return false; }
}
