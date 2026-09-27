import assert from "node:assert/strict";
import test from "node:test";
import { multiplierAtSlot } from "@crash/fairness";
import { cashoutWindow, cashoutWindowPhase, slotsUntilCashoutCutoff, sponsoredCashoutWindow } from "./cashout-window.ts";

test("2x cap expires at flight slot 43 of a 120-slot round", () => {
  const window = cashoutWindow("100", "220", 20_000);
  assert.deepEqual(window, { firstSlot: "101", lastSlot: "143", lastQuoteBps: 19_847, eligibleFlightSlots: "43", totalFlightSlots: "120" });
  assert.ok(multiplierAtSlot("100", window!.lastSlot, "220") <= 20_000);
  assert.ok(multiplierAtSlot("100", "144", "220") > 20_000);
  assert.equal(slotsUntilCashoutCutoff(window!, "135"), "8");
  assert.equal(slotsUntilCashoutCutoff(window!, "143"), "0");
  assert.equal(slotsUntilCashoutCutoff(window!, "144"), "0");
  assert.equal(cashoutWindowPhase(window!, "100"), "before");
  assert.equal(cashoutWindowPhase(window!, "143"), "open");
  assert.equal(cashoutWindowPhase(window!, "144"), "closed");
});

test("minimum cap lasts one slot and a reachable end cap lasts the full flight", () => {
  assert.equal(cashoutWindow("100", "220", 10_103)?.lastSlot, "101");
  const endCap = multiplierAtSlot("100", "220", "220");
  assert.equal(cashoutWindow("100", "220", endCap)?.lastSlot, "220");
  assert.equal(cashoutWindow("100", "220", endCap - 1)?.lastSlot, "219");
  assert.equal(cashoutWindow("100", "220", 1_000_001), null);
});

test("slot strings preserve precision above JavaScript's safe integer range", () => {
  const start = 9_007_199_254_740_993n;
  const window = cashoutWindow(start.toString(), (start + 120n).toString(), 20_000);
  assert.equal(window?.lastSlot, (start + 43n).toString());
  assert.equal(slotsUntilCashoutCutoff(window!, (start + 40n).toString()), "3");
});

test("sponsored cutoff includes the relay's two-slot cap and session margin", () => {
  const window = cashoutWindow("100", "220", 20_000)!;
  assert.equal(window.lastSlot, "143");
  assert.equal(sponsoredCashoutWindow(window, "400")?.lastSlot, "141");
  assert.equal(sponsoredCashoutWindow(window, "140")?.lastSlot, "138");
  assert.equal(cashoutWindowPhase(sponsoredCashoutWindow(window, "400")!, "141"), "open");
  assert.equal(cashoutWindowPhase(sponsoredCashoutWindow(window, "400")!, "142"), "closed");
  const oneSlot = cashoutWindow("100", "220", 10_103)!;
  assert.equal(sponsoredCashoutWindow(oneSlot, "400"), null);
});
