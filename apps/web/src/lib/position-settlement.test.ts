import test from "node:test";
import assert from "node:assert/strict";
import { positionSettlement } from "./position-settlement.ts";

test("a recorded request remains pending until the crash point is revealed", () => {
  assert.deepEqual(positionSettlement({ roundState: 0, requestedBps: 15_000, crashBps: null, stakeLamports: "10000000" }),
    { status: "unrevealed", payoutLamports: null });
});

test("revealed cashouts use the inclusive crash comparison and integer payout", () => {
  assert.deepEqual(positionSettlement({ roundState: 1, requestedBps: 15_000, crashBps: 15_000, stakeLamports: "10000001" }),
    { status: "win", payoutLamports: "15000001" });
  assert.deepEqual(positionSettlement({ roundState: 1, requestedBps: 15_001, crashBps: 15_000, stakeLamports: "10000000" }),
    { status: "loss", payoutLamports: "0" });
});

test("cancelled rounds refund the stake or recorded cashout quote", () => {
  assert.deepEqual(positionSettlement({ roundState: 2, requestedBps: 0, crashBps: null, stakeLamports: "10000000" }),
    { status: "refund", payoutLamports: "10000000" });
  assert.deepEqual(positionSettlement({ roundState: 2, requestedBps: 12_345, crashBps: null, stakeLamports: "10000000" }),
    { status: "refund", payoutLamports: "12345000" });
});
