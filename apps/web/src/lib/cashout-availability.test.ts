import assert from "node:assert/strict";
import test from "node:test";
import { isCashoutWindowOpen } from "./cashout-availability.ts";

const bet = { roundState: 0, requestedBps: 0, startSlot: "100", endSlot: "120" };

test("on-chain window permits cashout while the engine is offline", () => {
  const engine = { live: false };
  assert.equal(engine.live, false);
  assert.equal(isCashoutWindowOpen(bet, "111"), true);
  assert.equal(isCashoutWindowOpen(bet, null), true);
});

test("slot boundaries and prior request close cashout", () => {
  assert.equal(isCashoutWindowOpen(bet, "100"), false);
  assert.equal(isCashoutWindowOpen(bet, "120"), true);
  assert.equal(isCashoutWindowOpen(bet, "121"), false);
  assert.equal(isCashoutWindowOpen({ ...bet, requestedBps: 12_000 }, "111"), false);
  assert.equal(isCashoutWindowOpen({ ...bet, roundState: 1 }, "111"), false);
});

test("cashout cap closes the wallet action when the slot quote passes it", () => {
  const capped = { ...bet, maxCashoutBps: 10_403 }; // elapsed 2: 10,212; elapsed 3: 10,327
  assert.equal(isCashoutWindowOpen(capped, "103"), true);
  assert.equal(isCashoutWindowOpen({ ...capped, maxCashoutBps: 10_327 }, "103"), true);
  assert.equal(isCashoutWindowOpen({ ...capped, maxCashoutBps: 10_326 }, "103"), false);
});
