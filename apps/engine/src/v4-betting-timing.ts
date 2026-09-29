import { V4_BET_CLICK_LEAD_SLOTS, V4_PILOT_ENGINE_LEAD_SLOTS }
  from "../../../packages/fairness/src/index.ts";

/** The V4 pilot uses the longest engine lead accepted by its controller.
 * Opening transaction latency consumes part of this budget. A shorter lead
 * can leave the UI with no usable click window while the round says BETTING. */
export function assertV4PilotBettingLead(leadSlots: number): number {
  if (leadSlots !== V4_PILOT_ENGINE_LEAD_SLOTS) {
    throw new Error(`V4 pilot requires ENGINE_LEAD_SLOTS=${V4_PILOT_ENGINE_LEAD_SLOTS} ` +
      `(browser closes clicks ${V4_BET_CLICK_LEAD_SLOTS} slots before takeoff)`);
  }
  return leadSlots;
}
