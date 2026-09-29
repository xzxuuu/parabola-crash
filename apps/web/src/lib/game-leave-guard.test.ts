import assert from "node:assert/strict";
import test from "node:test";
import { shouldWarnBeforeLeavingGame } from "./game-leave-guard.ts";

const base = { atRisk: true, currentUrl: "http://localhost:3000/game",
  destinationUrl: "/fairness?round=12" };

test("active cashout or pending bet warns before same-tab page departure", () => {
  assert.equal(shouldWarnBeforeLeavingGame(base), true);
  assert.equal(shouldWarnBeforeLeavingGame({ ...base,
    destinationUrl: "https://explorer.solana.com/address/abc" }), false);
  assert.equal(shouldWarnBeforeLeavingGame({ ...base,
    destinationUrl: "/game#cashout" }), false);
  assert.equal(shouldWarnBeforeLeavingGame({ ...base, atRisk: false }), false);
});

test("proof links in a new tab and deliberate modified clicks stay available", () => {
  assert.equal(shouldWarnBeforeLeavingGame({ ...base, target: "_blank" }), false);
  assert.equal(shouldWarnBeforeLeavingGame({ ...base, modified: true }), false);
  assert.equal(shouldWarnBeforeLeavingGame({ ...base, download: true }), false);
  assert.equal(shouldWarnBeforeLeavingGame({ ...base, button: 1 }), false);
});
