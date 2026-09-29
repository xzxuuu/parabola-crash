import assert from "node:assert/strict";
import test from "node:test";
import { landingFeedPresentation, type LandingFeedInput } from "./landing-feed.ts";

const flight: LandingFeedInput = { connectionStatus: "live", feedFresh: true,
  state: { status: "ok", currentSlot: "120", multiplierBps: 13_200,
    round: { id: "668", phase: "live", startSlot: "100", endSlot: "200" } } };

test("fresh engine transport with no round does not invent a sealed result or quote", () => {
  const result = landingFeedPresentation({ ...flight,
    state: { ...flight.state!, round: null } });
  assert.equal(result.usable, true);
  assert.equal(result.live, false);
  assert.equal(result.phase, null);
  assert.equal(result.roundLabel, "—");
  assert.equal(result.reading, "—");
  assert.equal(result.readingLabel, "NO ACTIVE ROUND");
});

test("stale, degraded, or lost transport hides previously retained round and numerical values", () => {
  for (const change of [
    { connectionStatus: "offline" }, { connectionStatus: "reconnecting" },
    { connectionStatus: "connecting" }, { connectionStatus: "unconfigured" },
    { feedFresh: false }, { state: { ...flight.state!, status: "degraded" } },
    { state: null },
  ] satisfies Partial<LandingFeedInput>[]) {
    const result = landingFeedPresentation({ ...flight, ...change });
    assert.equal(result.usable, false);
    assert.equal(result.live, false);
    assert.equal(result.phase, null);
    assert.equal(result.roundLabel, "—");
    assert.equal(result.reading, "—");
    assert.equal(result.readingLabel, "WAITING FOR FEED");
  }
  assert.equal(landingFeedPresentation({ ...flight, feedFresh: false }).statusLabel, "DEGRADED");
  assert.equal(landingFeedPresentation({ ...flight, connectionStatus: "reconnecting" }).statusLabel, "RECONNECTING");
});

test("only an observed slot inside the reported flight window can display a live quote", () => {
  for (const slot of ["99", "100", "201", null, "-1", "1.5", "18446744073709551616"]) {
    const result = landingFeedPresentation({ ...flight,
      state: { ...flight.state!, currentSlot: slot } });
    assert.equal(result.usable, true);
    assert.equal(result.live, false);
    assert.equal(result.phase, null);
    assert.equal(result.reading, "—");
    assert.equal(result.readingLabel, "WAITING FOR ROUND UPDATE");
  }
  for (const slot of ["101", "120", "200"]) {
    const result = landingFeedPresentation({ ...flight,
      state: { ...flight.state!, currentSlot: slot } });
    assert.equal(result.live, true);
    assert.equal(result.phase, "live");
    assert.equal(result.reading, "1.32×", "display only the reported number; never recalculate it from slot");
  }
});

test("missing or malformed slot windows cannot make a retained live phase current", () => {
  for (const window of [
    { startSlot: undefined }, { endSlot: undefined },
    { startSlot: "200", endSlot: "100" }, { startSlot: "100", endSlot: "100" },
    { startSlot: "not-a-slot" },
  ]) {
    const result = landingFeedPresentation({ ...flight,
      state: { ...flight.state!, round: { ...flight.state!.round!, ...window } } });
    assert.equal(result.live, false);
    assert.equal(result.phase, null);
    assert.equal(result.reading, "—");
  }
});

test("invalid or normalized fallback live multipliers remain unavailable without using sealed crash fields", () => {
  for (const multiplierBps of [null, undefined, NaN, Infinity, 10_000, 10_102, 10_103.5, 1_000_001]) {
    const result = landingFeedPresentation({ ...flight,
      state: { ...flight.state!, multiplierBps,
        round: { ...flight.state!.round!, crashMultiplierBps: 50_000 } } });
    assert.equal(result.live, true);
    assert.equal(result.reading, "—");
    assert.equal(result.readingLabel, "QUOTE UNAVAILABLE");
  }
});

test("a reported revealed result remains advisory and does not depend on the expired flight window", () => {
  const result = landingFeedPresentation({ ...flight,
    state: { status: "ok", currentSlot: null,
      round: { id: "668", phase: "revealed", crashMultiplierBps: 24_500 } } });
  assert.equal(result.usable, true);
  assert.equal(result.live, false);
  assert.equal(result.phase, "revealed");
  assert.equal(result.reading, "2.45×");
  assert.equal(result.readingLabel, "REPORTED RESULT · VERIFY");
  for (const crashMultiplierBps of [null, undefined, NaN, Infinity, 0, 9_999, 10_000.5, 1_000_001]) {
    const invalid = landingFeedPresentation({ ...flight,
      state: { ...flight.state!, round: { id: "668", phase: "revealed", crashMultiplierBps } } });
    assert.equal(invalid.phase, "revealed");
    assert.equal(invalid.reading, "—");
    assert.equal(invalid.readingLabel, "RESULT UNAVAILABLE");
  }
});

test("sealed and refunded phases never display stray quote or crash numbers", () => {
  for (const phase of ["betting", "settling", "refunded"] as const) {
    const result = landingFeedPresentation({ ...flight,
      state: { status: "ok", currentSlot: null, multiplierBps: 80_000,
        round: { id: "668", phase, crashMultiplierBps: 50_000 } } });
    assert.equal(result.usable, true);
    assert.equal(result.live, false);
    assert.equal(result.phase, phase);
    assert.equal(result.reading, phase === "refunded" ? "REFUNDED" : "SEALED");
    assert.equal(result.readingLabel, phase === "refunded" ? "NO CRASH RESULT" : "RESULT SEALED");
  }
});

test("malformed round identity cannot label an advisory reading as a known round", () => {
  for (const id of ["", "-1", "1.2", "not-a-round", "18446744073709551616"]) {
    const result = landingFeedPresentation({ ...flight,
      state: { ...flight.state!, round: { ...flight.state!.round!, id } } });
    assert.equal(result.roundLabel, "—");
    assert.equal(result.phase, null);
    assert.equal(result.reading, "—");
  }
});
