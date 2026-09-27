import test from "node:test";
import assert from "node:assert/strict";
import { verifySettledPayout } from "./settlement-receipt.ts";

test("a settled win is shown only when the persisted payout matches the round math", () => {
  assert.deepEqual(verifySettledPayout({ settled: true, roundState: 1, crashBps: 15_000,
    stakeLamports: "10000001", requestedBps: 15_000, payoutLamports: "15000001" }),
  { result: "win", payoutLamports: "15000001", expectedPayoutLamports: "15000001" });
  assert.deepEqual(verifySettledPayout({ settled: true, roundState: 1, crashBps: 15_000,
    stakeLamports: "10000001", requestedBps: 15_000, payoutLamports: "15000000" })?.result, "mismatch");
});

test("a settled loss and a cancelled-round refund have distinct receipts", () => {
  assert.equal(verifySettledPayout({ settled: true, roundState: 1, crashBps: 12_000,
    stakeLamports: "10000000", requestedBps: 15_000, payoutLamports: "0" })?.result, "loss");
  assert.equal(verifySettledPayout({ settled: true, roundState: 2, crashBps: null,
    stakeLamports: "10000000", requestedBps: 0, payoutLamports: "10000000" })?.result, "refund");
});

test("an unresolved bet cannot be presented as a paid receipt", () => {
  assert.equal(verifySettledPayout({ settled: false, roundState: 1, crashBps: 15_000,
    stakeLamports: "10000000", requestedBps: 12_000, payoutLamports: "12000000" }), null);
  assert.equal(verifySettledPayout({ settled: true, roundState: 0, crashBps: null,
    stakeLamports: "10000000", requestedBps: 12_000, payoutLamports: "12000000" }), null);
});
