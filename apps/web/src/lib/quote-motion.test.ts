import assert from "node:assert/strict";
import test from "node:test";
import { advanceVisualElapsed, curveBpsAtElapsed, estimatedFlightElapsed, measuredSlotMs, nearestScheduledElapsed } from "./quote-motion.ts";

test("continuous visual curve matches the exact on-chain polynomial at whole slots", () => {
  assert.equal(curveBpsAtElapsed(0, 120), 10_000);
  assert.equal(curveBpsAtElapsed(1, 120), 10_103);
  assert.equal(curveBpsAtElapsed(20, 120), 13_200);
  assert.equal(curveBpsAtElapsed(120, 120), 65_200);
  assert.ok(curveBpsAtElapsed(20.5, 120) > curveBpsAtElapsed(20, 120));
  assert.ok(curveBpsAtElapsed(20.5, 120) < curveBpsAtElapsed(21, 120));
});

test("visual estimate bridges a normal engine poll but stops on a stale feed", () => {
  assert.equal(estimatedFlightElapsed(20, 200, 400, 120), 20.5);
  assert.equal(estimatedFlightElapsed(20, 3_000, 400, 120), 27.5);
  assert.equal(estimatedFlightElapsed(20, 10_000, 400, 120), 30);
  assert.equal(estimatedFlightElapsed(119.5, 10_000, 400, 120), 120);
  assert.equal(estimatedFlightElapsed(20, -100, 400, 120), 20);
});

test("smoothing never reverses or jumps to a late observed tick in one frame", () => {
  assert.equal(advanceVisualElapsed(20, 21, 16, 400), 20.068);
  assert.equal(advanceVisualElapsed(20.8, 20.4, 16, 400), 20.8);
  assert.equal(advanceVisualElapsed(20, 21, 400, 400), 21);
  assert.equal(measuredSlotMs(400, 800, 2), 400);
  assert.ok(measuredSlotMs(400, 10_000, 1) <= 650);
});

test("revealed crash level maps to the nearest scheduled slot with edge cases bounded", () => {
  assert.equal(nearestScheduledElapsed(10_000, 120), 0);
  assert.equal(nearestScheduledElapsed(10_103, 120), 1);
  assert.equal(nearestScheduledElapsed(13_200, 120), 20);
  assert.equal(nearestScheduledElapsed(13_250, 120), 20);
  assert.equal(nearestScheduledElapsed(1_000_000, 120), 120);
});
