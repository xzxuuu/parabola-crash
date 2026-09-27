import assert from "node:assert/strict";
import test from "node:test";
import { formatSol, parseMultiplierBps } from "./format.ts";

test("cashout cap input is parsed as exact basis points without rounding", () => {
  assert.equal(parseMultiplierBps("1.0103"), 10_103);
  assert.equal(parseMultiplierBps("31.0000"), 310_000);
  assert.equal(parseMultiplierBps("1.01035"), null);
  assert.equal(parseMultiplierBps("1e2"), null);
});

test("large lamport balances retain the final lamport", () => {
  assert.equal(formatSol("9007199254740993", 9), "9,007,199.254740993");
});
