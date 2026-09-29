import assert from "node:assert/strict";
import test from "node:test";
import { newestObservedSlot } from "./observed-slot.ts";

test("the newer live slot governs the displayed bet and cashout cutoff", () => {
  assert.deepEqual(newestObservedSlot("100", "135", true),
    { slot: "135", source: "engine" });
  assert.deepEqual(newestObservedSlot("136", "135", true),
    { slot: "136", source: "RPC" });
  assert.deepEqual(newestObservedSlot("136", "135", false),
    { slot: "136", source: "RPC" });
  assert.deepEqual(newestObservedSlot(null, "135", false),
    { slot: null, source: null });
  assert.deepEqual(newestObservedSlot("9007199254740993",
    "9007199254740992", true),
  { slot: "9007199254740993", source: "RPC" });
  assert.deepEqual(newestObservedSlot("invalid", "135", true),
    { slot: "135", source: "engine" });
  assert.deepEqual(newestObservedSlot("9".repeat(1_000), "135", true),
    { slot: "135", source: "engine" });
});
