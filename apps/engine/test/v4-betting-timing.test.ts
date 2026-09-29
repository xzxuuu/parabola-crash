import assert from "node:assert/strict";
import test from "node:test";
import { V4_BET_CLICK_LEAD_SLOTS, V4_PILOT_ENGINE_LEAD_SLOTS }
  from "../../../packages/fairness/src/index.ts";
import { assertV4PilotBettingLead }
  from "../src/v4-betting-timing.ts";

test("V4 pilot rejects a lead that erases the browser betting window", () => {
  assert.equal(V4_BET_CLICK_LEAD_SLOTS, 80n);
  assert.equal(assertV4PilotBettingLead(V4_PILOT_ENGINE_LEAD_SLOTS), 140);
  for (const shortLead of [50, 75, 80, 110, 139]) {
    assert.throws(() => assertV4PilotBettingLead(shortLead),
      /V4 pilot requires ENGINE_LEAD_SLOTS=140/);
  }
});
