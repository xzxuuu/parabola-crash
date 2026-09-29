import assert from "node:assert/strict";
import test from "node:test";
import { currentClaimLamports, formatShareReturn, formatSignedSol, houseCoverageLabel, normalizeBankrollMetrics } from "./bankroll-metrics.ts";

test("signed bankroll amounts render losses and gains without floating point rounding", () => {
  assert.equal(formatSignedSol("-1234567890", 9), "−1.234567890 SOL");
  assert.equal(formatSignedSol("1234567890", 4), "+1.2345 SOL");
  assert.equal(formatShareReturn("50000"), "+5.0000%");
  assert.equal(formatShareReturn("-100001"), "−10.0001%");
});

test("current claim is a redeemable share value, not a personal return", () => {
  assert.equal(currentClaimLamports("250", "1200", "1000"), "300");
  assert.equal(currentClaimLamports(null, "1200", "1000"), null);
  assert.equal(currentClaimLamports("1001", "1200", "1000"), null);
});

test("unavailable historical earnings cannot be normalized into a zero profit", () => {
  const base = {
    source: "confirmed-solana-accounts", programId: "program", vaultAddress: "vault", asOfSlot: "7",
    share: { navLamports: "1000", supply: "1000", pricePpm: "1000000", returnPpm: "0", pendingSettlement: false, basis: "initial-one-lamport-per-share" },
    house: {
      status: "unavailable", windowLimit: 100, allHistory: false, latestOpenedRoundId: "7", pendingNewestRoundId: null,
      newestIncludedRoundId: null, oldestIncludedRoundId: null,
      rounds: [], netToSharesLamports: null, playerStakesLamports: null, playerPayoutsLamports: null,
      protocolFeesLamports: null, operatorBondSlashedLamports: null, reason: "archival data needed",
    },
  };
  const unavailable = normalizeBankrollMetrics(base);
  assert.equal(unavailable.house.netToSharesLamports, null);
  assert.equal(houseCoverageLabel(unavailable.house), "VERIFICATION UNAVAILABLE");
  assert.throws(() => normalizeBankrollMetrics({ ...base, house: { ...base.house, netToSharesLamports: "0" } }), /invalid|unavailable/);
  assert.throws(() => normalizeBankrollMetrics({ ...base, house: { ...base.house, reason: { message: "provider detail" } } }), /invalid/);
  assert.throws(() => normalizeBankrollMetrics({ ...base, house: { ...base.house, reason: "" } }), /invalid/);
});

test("verified house range must be contiguous and honest about lifetime coverage", () => {
  const base = {
    source: "confirmed-solana-accounts", programId: "program", vaultAddress: "vault", asOfSlot: "7",
    share: { navLamports: "1000", supply: "1000", pricePpm: "1000000", returnPpm: "0", pendingSettlement: false, basis: "initial-one-lamport-per-share" },
    house: {
      status: "complete", windowLimit: 100, allHistory: true, latestOpenedRoundId: "2", pendingNewestRoundId: null,
      newestIncludedRoundId: "2", oldestIncludedRoundId: "0", netToSharesLamports: "100",
      playerStakesLamports: "200", playerPayoutsLamports: "95", protocolFeesLamports: "5",
      operatorBondSlashedLamports: "0",
      rounds: [2, 1, 0].map((id) => ({ roundId: String(id), roundAddress: `round-${id}`, betCount: 0 })),
    },
  };
  assert.equal(normalizeBankrollMetrics(base).house.allHistory, true);
  assert.equal(houseCoverageLabel(normalizeBankrollMetrics(base).house), "ALL SETTLED ROUNDS #0–#2");
  assert.throws(() => normalizeBankrollMetrics({ ...base, house: { ...base.house, rounds: [base.house.rounds[0], base.house.rounds[2]] } }), /contiguous|range/);
  assert.throws(() => normalizeBankrollMetrics({ ...base, house: { ...base.house, oldestIncludedRoundId: "1" } }), /range/);
  assert.throws(() => normalizeBankrollMetrics({ ...base, house: { ...base.house, allHistory: true, truncatedReason: "older account missing" } }), /truncated/);
  assert.throws(() => normalizeBankrollMetrics({ ...base, house: { ...base.house, operatorBondSlashedLamports: "1" } }), /reconcile/);
  const partial = { ...base.house, allHistory: false, oldestIncludedRoundId: "1", rounds: base.house.rounds.slice(0, 2), truncatedReason: "round 0 bet accounts are incomplete" };
  const partialResult = normalizeBankrollMetrics({ ...base, house: partial });
  assert.equal(partialResult.house.truncatedReason, partial.truncatedReason);
  assert.equal(houseCoverageLabel(partialResult.house), "VERIFIED ROUNDS #1–#2 · PARTIAL HISTORY");
  const pending = { ...partial, latestOpenedRoundId: "3", pendingNewestRoundId: "3", truncatedReason: undefined };
  assert.equal(normalizeBankrollMetrics({ ...base, house: pending }).house.pendingNewestRoundId, "3");
  assert.throws(() => normalizeBankrollMetrics({ ...base, house: { ...pending, pendingNewestRoundId: "4" } }), /pending/);
});
