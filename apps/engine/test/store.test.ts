import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { publicRound } from "../src/api.ts";
import { EngineStore, sha256 } from "../src/store.ts";

test("reverse chain survives restart, links reveals, and never exposes an unrevealed seed", () => {
  const dir = mkdtempSync(join(tmpdir(), "crash-engine-"));
  const path = join(dir, "engine.sqlite");
  const key = randomBytes(32);
  try {
    let store = new EngineStore(path, key);
    const chain = store.provisionChain(4);
    const prepared = store.reserveRound("7", chain.anchor);
    assert.equal(prepared.phase, "prepared");
    assert.equal(publicRound(prepared), null);
    const firstSeed = store.getSecretSeed("7");
    assert.equal(sha256(firstSeed).toString("hex"), chain.anchor);
    store.close();

    store = new EngineStore(path, key);
    assert.equal(store.getActiveRound()?.id, "7");
    store.recordOpen("7", "100", "140", "round-pda", "open-tx");
    assert.equal(publicRound(store.getRound("7"))?.serverSeed, null);
    store.recordLive("7");
    store.recordEntropy("7", "ab".repeat(32), "entropy-tx");
    store.recordSettling("7");
    store.recordReveal("7", firstSeed.toString("hex"), 20_000, "reveal-tx");
    assert.equal(publicRound(store.getRound("7"))?.serverSeed, firstSeed.toString("hex"));
    assert.equal(store.reserveRound("8", firstSeed.toString("hex")).chainIndex, 1);
    firstSeed.fill(0);
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("wrong chain commitment and replacement are rejected", () => {
  const store = new EngineStore(":memory:", randomBytes(32));
  try {
    store.provisionChain(3);
    assert.throws(() => store.provisionChain(3), /already provisioned/);
    assert.throws(() => store.reserveRound("1", "00".repeat(32)), /does not match/);
    assert.equal(store.getActiveRound(), null);
    assert.equal(store.getChain()?.nextIndex, 0);
  } finally {
    store.close();
  }
});

test("operator lease excludes a second live process and can be recovered after expiry", () => {
  const store = new EngineStore(":memory:", randomBytes(32));
  try {
    store.acquireLease("operator", "first", 10_000, 100);
    assert.throws(() => store.acquireLease("operator", "second", 10_000, 200), /another engine/);
    assert.equal(store.renewLease("operator", "first", 10_000, 300), true);
    assert.equal(store.ownsLease("operator", "first", 400), true);
    store.acquireLease("operator", "second", 10_000, 10_301);
    assert.equal(store.ownsLease("operator", "first", 10_302), false);
    assert.equal(store.ownsLease("operator", "second", 10_302), true);
  } finally {
    store.close();
  }
});

test("startup rejects a wrong decryption key before an active seed is needed", () => {
  const dir = mkdtempSync(join(tmpdir(), "crash-engine-key-"));
  const path = join(dir, "engine.sqlite");
  const key = randomBytes(32);
  const wrongKey = randomBytes(32);
  try {
    const store = new EngineStore(path, key);
    const chain = store.provisionChain(2);
    assert.doesNotThrow(() => store.assertRequiredSeedAvailable());
    store.reserveRound("0", chain.anchor);
    store.close();

    const reopened = new EngineStore(path, wrongKey);
    try {
      assert.throws(() => reopened.assertRequiredSeedAvailable(), /authenticate|decrypt/i);
    } finally {
      reopened.close();
    }
  } finally {
    key.fill(0);
    wrongKey.fill(0);
    rmSync(dir, { recursive: true, force: true });
  }
});
