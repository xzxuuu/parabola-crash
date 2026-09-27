import assert from "node:assert/strict";
import test from "node:test";
import { isRateLimitError, needsRpcCashoutSlot, retryRateLimited } from "./rpc-resilience.ts";

test("readiness retries only transient 429 errors with a bounded backoff", async () => {
  const waits: number[] = [];
  let calls = 0;
  const result = await retryRateLimited(async () => {
    calls += 1;
    if (calls < 3) throw new Error("429 Too Many Requests");
    return "ready";
  }, { attempts: 3, initialDelayMs: 10, sleep: async (ms) => { waits.push(ms); } });
  assert.equal(result, "ready");
  assert.equal(calls, 3);
  assert.deepEqual(waits, [10, 20]);
  assert.equal(isRateLimitError(new Error("rate limit exceeded")), true);
  assert.equal(isRateLimitError(new Error("account missing")), false);
  await assert.rejects(retryRateLimited(async () => { throw new Error("program missing"); }, {
    sleep: async () => { assert.fail("a non-429 error must not retry"); },
  }), /program missing/);
});

test("browser reads the RPC slot for an unresolved cashout even with a healthy engine", () => {
  assert.equal(needsRpcCashoutSlot({ hasOpenBet: true }), true);
  assert.equal(needsRpcCashoutSlot({ hasOpenBet: false }), false);
});
