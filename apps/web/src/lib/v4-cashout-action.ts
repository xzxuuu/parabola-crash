export type V4CashoutAction = "closed" | "session" | "wallet" | "pending";

/** The primary button always selects the currently usable cashout path.
 * A single-use session click never silently falls through to a wallet send. */
export function chooseV4CashoutAction(input: {
  flightOpen: boolean;
  currentFlow: boolean;
  ticketState: string;
  delegateReady: boolean;
}): V4CashoutAction {
  if (input.currentFlow && input.ticketState === "clicked") return "pending";
  if (!input.flightOpen) return "closed";
  return input.currentFlow && input.ticketState === "ready" && input.delegateReady
    ? "session" : "wallet";
}
