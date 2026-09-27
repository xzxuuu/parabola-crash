import assert from "node:assert/strict";
import test from "node:test";
import { roundCountdownView } from "./round-countdown.ts";

test("betting countdown shows an approximate clock while preserving the exact slot cutoff", () => {
  const view = roundCountdownView({
    phase: "betting", startSlot: "1050", currentSlot: "1000", serverTime: "2026-01-01T00:00:00.000Z", nowMs: Date.parse("2026-01-01T00:00:02.000Z"), connected: true,
  });
  assert.equal(view.display, "~00:18");
  assert.equal(view.compactDisplay, "~18s");
  assert.equal(view.slotsLeft, 50n);
  assert.match(view.detail, /must execute on-chain before that slot/);
});

test("betting is closed at the start slot even if the engine has not changed phase", () => {
  const view = roundCountdownView({ phase: "betting", startSlot: "1050", currentSlot: "1050", connected: true });
  assert.equal(view.display, "CLOSED");
  assert.equal(view.status, "closing");
});

test("intermission countdown is for earliest opening, not a promised open time", () => {
  const counting = roundCountdownView({ phase: "intermission", currentSlot: "200", nextRoundEarliestSlot: "210", connected: true });
  assert.equal(counting.display, "~00:04");
  assert.match(counting.detail, /Actual opening can take longer/);
  const opening = roundCountdownView({ phase: "intermission", currentSlot: "210", nextRoundEarliestSlot: "210", connected: true });
  assert.equal(opening.display, "PENDING");
  assert.match(opening.detail, /Waiting for a confirmed next-round commitment/);
});

test("unknown and stale slots never display a fictitious countdown", () => {
  assert.equal(roundCountdownView({ phase: "betting", startSlot: "1050", currentSlot: null, connected: true }).display, "SYNCING");
  assert.equal(roundCountdownView({ phase: "intermission", currentSlot: "1000", connected: true }).display, "PENDING");
  assert.equal(roundCountdownView({ phase: "betting", startSlot: "1050", currentSlot: "1000", connected: false }).display, "WAITING");
});
