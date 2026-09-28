import assert from "node:assert/strict";
import test from "node:test";
import { OperatorLeaseHeartbeat } from "../src/operator-lease-heartbeat.ts";

test("V4 startup lease can span a slow preflight and cannot recover after loss", () => {
  let now = 0;
  let expiresAt = 10_000;
  let lostCalls = 0;
  const heartbeat = new OperatorLeaseHeartbeat({
    ownsLease: (name, holder) => name === "operator" && holder === "candidate" &&
      now < expiresAt,
    renewLease: (name, holder, ttlMs) => {
      if (name !== "operator" || holder !== "candidate" || now >= expiresAt) {
        return false;
      }
      expiresAt = now + ttlMs;
      return true;
    },
  }, "candidate", () => { lostCalls += 1; });
  try {
    heartbeat.start();
    now = 8_000;
    heartbeat.renewNow();
    now = 16_000; // The original lease has expired during startup.
    assert.equal(heartbeat.held(), true);
    heartbeat.renewNow();
    now = 26_001;
    heartbeat.renewNow();
    assert.equal(heartbeat.held(), false);
    assert.equal(lostCalls, 1);
    expiresAt = 50_000; // A later database change must not revive this worker.
    assert.equal(heartbeat.held(), false);
    heartbeat.renewNow();
    assert.equal(lostCalls, 1);
  } finally { heartbeat.stop(); }
});

test("V4 lease heartbeat treats a database renewal error as terminal", () => {
  let lostError: unknown;
  const heartbeat = new OperatorLeaseHeartbeat({
    ownsLease: () => true,
    renewLease: () => { throw new Error("database unavailable"); },
  }, "candidate", (error) => { lostError = error; });
  try {
    heartbeat.start();
    heartbeat.renewNow();
    assert.match(String(lostError), /database unavailable/);
    assert.equal(heartbeat.held(), false);
  } finally { heartbeat.stop(); }
});
