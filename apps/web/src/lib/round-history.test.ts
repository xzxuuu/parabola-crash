import test from "node:test";
import assert from "node:assert/strict";
import { mergeRoundHistory } from "./round-history.ts";

test("initial history remains visible when an unrelated live tick overtakes its HTTP request", () => {
  assert.deepEqual(mergeRoundHistory([], [{ id: "188", phase: "live" }, { id: "187", phase: "revealed" }]),
    [{ id: "188", phase: "live" }, { id: "187", phase: "revealed" }]);
});

test("an older response cannot replace a live reveal with a betting snapshot", () => {
  assert.deepEqual(mergeRoundHistory([{ id: "188", phase: "revealed" }],
    [{ id: "188", phase: "live" }, { id: "187", phase: "revealed" }]),
    [{ id: "188", phase: "revealed" }, { id: "187", phase: "revealed" }]);
});

test("newer fetched final rounds replace earlier open state in numeric round order", () => {
  assert.deepEqual(mergeRoundHistory([{ id: "9", phase: "live" }],
    [{ id: "10", phase: "revealed" }, { id: "9", phase: "revealed" }]),
    [{ id: "10", phase: "revealed" }, { id: "9", phase: "revealed" }]);
});
