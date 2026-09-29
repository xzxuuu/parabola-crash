import assert from "node:assert/strict";
import test from "node:test";
import { decideOneShotBetQueue, type OneShotBetQueue }
  from "./v4-bet-queue.ts";

const queue: OneShotBetQueue = { roundId: 666n, expiresAtMs: 10_000,
  stakeLamports: 10_000_000n, capBps: 65_200,
  contextKey: "wallet-a:delegate-a:unbound:release-a" };
const base = { queue, nowMs: 1_000, active: true,
  currentRoundId: 665n, phase: "revealed", canPlace: false,
  clickSlotsLeft: null, termsMatch: true,
  contextKey: queue.contextKey };

test("a queued bet waits for its exact next round and submits only while eligible", () => {
  assert.equal(decideOneShotBetQueue(base), "wait");
  assert.equal(decideOneShotBetQueue({ ...base,
    currentRoundId: 666n, phase: "prepared" }), "wait");
  assert.equal(decideOneShotBetQueue({ ...base,
    currentRoundId: 666n, phase: "betting",
    clickSlotsLeft: 50n }), "wait");
  assert.equal(decideOneShotBetQueue({ ...base,
    currentRoundId: 666n, phase: "betting", canPlace: true,
    clickSlotsLeft: 50n }), "submit");
});

test("a queue cancels on cutoff, missed round, expiry, or hidden play mode", () => {
  assert.equal(decideOneShotBetQueue({ ...base, termsMatch: false }), "cancel");
  assert.equal(decideOneShotBetQueue({ ...base,
    currentRoundId: 666n, phase: "betting",
    clickSlotsLeft: 0n }), "cancel");
  assert.equal(decideOneShotBetQueue({ ...base,
    currentRoundId: 666n, phase: "live" }), "cancel");
  assert.equal(decideOneShotBetQueue({ ...base,
    currentRoundId: 667n, phase: "betting", canPlace: true }), "cancel");
  assert.equal(decideOneShotBetQueue({ ...base, nowMs: 10_000 }), "cancel");
  assert.equal(decideOneShotBetQueue({ ...base, nowMs: 10_000,
    currentRoundId: 666n, phase: "betting", canPlace: true,
    clickSlotsLeft: 50n }), "cancel");
  assert.equal(decideOneShotBetQueue({ ...base, active: false }), "cancel");
});

test("a queued wager cannot cross wallet, session, route, or release changes", () => {
  for (const contextKey of [null,
    "wallet-b:delegate-a:unbound:release-a",
    "wallet-a:delegate-b:unbound:release-a",
    "wallet-a:delegate-a:referral:release-a",
    "wallet-a:delegate-a:unbound:release-b"]) {
    assert.equal(decideOneShotBetQueue({ ...base,
      currentRoundId: 666n, phase: "betting", canPlace: true,
      clickSlotsLeft: 50n, contextKey }), "cancel");
  }
});
