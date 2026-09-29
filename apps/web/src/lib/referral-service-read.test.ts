import assert from "node:assert/strict";
import test from "node:test";
import { readReferralService } from "./referral-service-read.ts";

test("a stalled invite read reaches unavailable and permits a fresh retry", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const lifetime = new AbortController();
  let signal: AbortSignal | undefined;
  const pending = readReferralService((readSignal) => {
    signal = readSignal;
    return new Promise(() => {});
  }, lifetime.signal);
  t.mock.timers.tick(11_999);
  assert.equal(signal?.aborted, false);
  t.mock.timers.tick(1);
  await assert.rejects(pending, /temporarily unavailable/);
  assert.equal(signal?.aborted, true);
  assert.equal(lifetime.signal.aborted, false);
  assert.equal(await readReferralService(async () => "checked", lifetime.signal), "checked");
});

test("page cleanup aborts the invite read without dispatching an already-cancelled read", async () => {
  const lifetime = new AbortController();
  let readSignal: AbortSignal | undefined;
  const pending = readReferralService((signal) => {
    readSignal = signal;
    return new Promise(() => {});
  }, lifetime.signal);
  lifetime.abort();
  await assert.rejects(pending, /temporarily unavailable/);
  assert.equal(readSignal?.aborted, true);
  let reads = 0;
  await assert.rejects(readReferralService(async () => { reads++; return "unreachable"; },
    lifetime.signal));
  assert.equal(reads, 0);
});

test("a response body stalled after headers is bounded and its late result is discarded", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const lifetime = new AbortController();
  let finishBody!: (value: string) => void;
  const pending = readReferralService(async () => {
    return await new Promise<string>((resolve) => { finishBody = resolve; });
  }, lifetime.signal);
  t.mock.timers.tick(12_000);
  await assert.rejects(pending, /temporarily unavailable/);
  finishBody("late enabled response");
  await Promise.resolve();
  assert.equal(lifetime.signal.aborted, false);
});
