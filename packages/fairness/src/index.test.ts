import assert from "node:assert/strict";
import { test } from "node:test";
import {
  crashBpsFromDigest,
  crashPointBps,
  hex,
  roundDigest,
  seedCommitment,
  top52Bits,
  multiplierAtSlot,
  verifyBetOutcome,
  verifyBetSettlement,
  verifyRoundProof,
} from "./index.ts";

const seed = new Uint8Array(32).fill(7);
const slotHash = new Uint8Array(32).fill(11);

test("matches a fixed cross-language proof vector", async () => {
  const commitment = hex(await seedCommitment(seed));
  const digest = hex(await roundDigest(seed, slotHash, 42n));
  const crashBps = await crashPointBps(seed, slotHash, 42n);
  assert.equal(commitment, "4bb06f8e4e3a7715d201d573d0aa423762e55dabd61a2c02278fa56cc6d294e0");
  assert.equal(digest, "992dca95b59cb4c6ed5d105d8f65917d1aac87400b160b3c6203a69bf9303942");
  assert.equal(crashBps, 24648);
  assert.deepEqual(await verifyRoundProof({ roundId: 42n, seed, slotHash, commitment, crashBps, nextCommitment: seed }), {
    ok: true,
    computedCrashBps: crashBps,
    computedCommitment: commitment,
    digest,
    errors: [],
  });
});

test("rejects a changed seed, slot hash, outcome, or broken chain", async () => {
  const commitment = hex(await seedCommitment(seed));
  const crashBps = await crashPointBps(seed, slotHash, 42n);
  const tampered = await verifyRoundProof({
    roundId: 42n,
    seed: new Uint8Array(32).fill(8),
    slotHash,
    commitment,
    crashBps,
    nextCommitment: seed,
  });
  assert.equal(tampered.ok, false);
  assert.match(tampered.errors.join(" "), /commitment/);
  assert.equal((await verifyRoundProof({ roundId: 42n, seed, slotHash: new Uint8Array(32).fill(12), commitment, crashBps })).ok, false);
  assert.equal((await verifyRoundProof({ roundId: 42n, seed, slotHash, commitment, crashBps: 99999 })).ok, false);
});

test("math clamps lower and upper tails and compares cashout", () => {
  assert.equal(top52Bits(new Uint8Array(32)), 0n);
  assert.equal(crashBpsFromDigest(new Uint8Array(32)), 10_000);
  const maxDigest = new Uint8Array(32).fill(255);
  assert.equal(top52Bits(maxDigest), (1n << 52n) - 1n);
  assert.equal(crashBpsFromDigest(maxDigest), 1_000_000);
  assert.equal(verifyBetOutcome(20_000, 20_000), "win");
  assert.equal(verifyBetOutcome(20_001, 20_000), "loss");
  assert.equal(verifyBetOutcome(null, 20_000), "loss");
  assert.equal(multiplierAtSlot(100, 101, 200), 10_103);
  assert.equal(multiplierAtSlot(100, 110, 200), 11_300);
  assert.equal(multiplierAtSlot(100, 700, 700), 1_000_000);
  assert.throws(() => multiplierAtSlot(100, 100, 200));
  assert.throws(() => multiplierAtSlot(100, 201, 200));
});

test("recomputes wallet cashout and bond-backed timeout claims from account fields", () => {
  const base = {
    startSlot: "100",
    endSlot: "130",
    stakeLamports: "50000000",
    maxCashoutBps: 15_000,
    maxPayoutLamports: "75000000",
    requestedBps: 10_212,
    cashoutSlot: "102",
    settled: true,
  } as const;
  const win = verifyBetSettlement({ ...base, roundState: "revealed", crashBps: 20_000, payoutLamports: "51060000" });
  assert.deepEqual(win, { ok: true, expectedPayoutLamports: "51060000", errors: [] });
  const loss = verifyBetSettlement({ ...base, roundState: "revealed", crashBps: 10_000, payoutLamports: "0" });
  assert.equal(loss.ok, true);
  const timeout = verifyBetSettlement({ ...base, roundState: "cancelled", payoutLamports: "51060000" });
  assert.equal(timeout.ok, true);
  const refundedStake = verifyBetSettlement({ ...base, requestedBps: 0, cashoutSlot: 0, roundState: "cancelled", payoutLamports: "50000000" });
  assert.equal(refundedStake.ok, true);
  const forgedPrice = verifyBetSettlement({ ...base, requestedBps: 10_213, roundState: "revealed", crashBps: 20_000, payoutLamports: "51065000" });
  assert.equal(forgedPrice.ok, false);
  assert.match(forgedPrice.errors.join(" "), /recorded slot/);
  const divertedPayout = verifyBetSettlement({ ...base, roundState: "cancelled", payoutLamports: "50000000" });
  assert.equal(divertedPayout.ok, false);
  assert.match(divertedPayout.errors.join(" "), /payout differs/);
});
