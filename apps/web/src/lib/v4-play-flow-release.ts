/** A missing journal entry is not a terminal placement result. The sponsor
 * can still be checking a request while the browser observes `none`, and the
 * signed transaction can land after that read. Keep the flow so its cashout
 * ticket can be prepared when the position appears on-chain. */
export function shouldReleaseV4PlayFlow(input: {
  journalKind: string;
  positionKind: "missing" | "present";
  outcome?: string;
}): boolean {
  if (input.positionKind === "present") {
    return input.outcome === "won" || input.outcome === "lost" ||
      input.outcome === "refunded";
  }
  return input.journalKind === "finalized_failure" ||
    input.journalKind === "proven_absent" ||
    input.journalKind === "rent_recovered";
}
