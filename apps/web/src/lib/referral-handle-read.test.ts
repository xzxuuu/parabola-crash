import assert from "node:assert/strict";
import test from "node:test";
import { handleForReadScope, ReferralHandleReads,
  type ReferralHandleReadScope } from "./referral-handle-read.ts";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((finish) => { resolve = finish; });
  return { promise, resolve };
}
const alice = Object.freeze({ owner: "wallet-alice", serviceUrl: "https://invite.example" });

test("a retained handle is hidden on wallet, adapter, service, or connected-scope change before cleanup", async () => {
  const reads = new ReferralHandleReads();
  const snapshot = await reads.refresh(alice, async () =>
    ({ wallet: alice.owner, handle: "alice" }));
  assert.equal(handleForReadScope(snapshot, alice), "alice");
  for (const changedScope of [
    { ...alice, owner: "wallet-bob" },
    { ...alice, owner: null },
    { ...alice, adapter: {} },
    { ...alice, serviceUrl: "https://other.example" },
  ]) {
    assert.equal(handleForReadScope(snapshot, changedScope), null);
  }
});

test("the newest handle-change read wins when an older body completes last", async () => {
  const reads = new ReferralHandleReads();
  const older = deferred<unknown>();
  let olderSignal: AbortSignal | undefined;
  const first = reads.refresh(alice, (signal) => {
    olderSignal = signal;
    return older.promise;
  });
  const newest = await reads.refresh(alice, async () =>
    ({ wallet: alice.owner, handle: "alice-new" }));
  assert.equal(olderSignal?.aborted, true);
  older.resolve({ wallet: alice.owner, handle: "alice-old" });
  assert.equal(await first, null);
  assert.ok(newest && reads.isCurrent(newest));
  assert.equal(handleForReadScope(newest, alice), "alice-new");
});

test("a late initial unclaimed response cannot overwrite a successful local claim", async () => {
  const reads = new ReferralHandleReads();
  const initial = deferred<unknown>();
  const pending = reads.refresh(alice, () => initial.promise);
  let displayed = "alice-claimed";
  reads.invalidate();
  initial.resolve({ wallet: alice.owner, handle: null });
  const snapshot = await pending;
  if (snapshot && reads.isCurrent(snapshot)) displayed = snapshot.handle ?? "";
  assert.equal(snapshot, null);
  assert.equal(displayed, "alice-claimed");
});

test("cleanup and newer reads invalidate an already-completed result before publication", async () => {
  const reads = new ReferralHandleReads();
  const snapshot = await reads.refresh(alice, async () =>
    ({ wallet: alice.owner, handle: "alice" }));
  assert.ok(snapshot && reads.isCurrent(snapshot));
  reads.invalidate();
  assert.equal(reads.isCurrent(snapshot), false);
  const newer = await reads.refresh(alice, async () =>
    ({ wallet: alice.owner, handle: null }));
  assert.equal(reads.isCurrent(snapshot), false);
  assert.ok(newer && reads.isCurrent(newer));
  assert.equal(handleForReadScope(newer, alice), null);
});

test("a stalled handle body is bounded and a subsequent refresh can recover", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const reads = new ReferralHandleReads();
  const stalled = deferred<unknown>();
  let signal: AbortSignal | undefined;
  const pending = reads.refresh(alice, (readSignal) => {
    signal = readSignal;
    return stalled.promise;
  });
  t.mock.timers.tick(12_000);
  await assert.rejects(pending, /temporarily unavailable/);
  assert.equal(signal?.aborted, true);
  stalled.resolve({ wallet: alice.owner, handle: "stale" });
  const recovered = await reads.refresh(alice, async () =>
    ({ wallet: alice.owner, handle: "recovered" }));
  assert.equal(handleForReadScope(recovered, alice), "recovered");
});

test("only the matching wallet and canonical bounded handle or explicit null are accepted", async () => {
  const reads = new ReferralHandleReads();
  for (const invalid of [
    null, {}, { wallet: "wallet-bob", handle: "bob" },
    { wallet: alice.owner }, { wallet: alice.owner, handle: "ab" },
    { wallet: alice.owner, handle: "a".repeat(25) },
    { wallet: alice.owner, handle: "Alice" },
    { wallet: alice.owner, handle: "alice--bob" },
    { wallet: alice.owner, handle: 42 },
  ]) {
    await assert.rejects(reads.refresh(alice, async () => invalid),
      /did not match this wallet/);
  }
  const unclaimed = await reads.refresh(alice, async () =>
    ({ wallet: alice.owner, handle: null }));
  assert.ok(unclaimed && reads.isCurrent(unclaimed));
  assert.equal(unclaimed.handle, null);
});

test("a disconnected or unconfigured scope does not start a handle read", async () => {
  const reads = new ReferralHandleReads();
  let dispatched = 0;
  for (const scope of [{ ...alice, owner: null },
    { ...alice, serviceUrl: null }] satisfies ReferralHandleReadScope[]) {
    assert.equal(await reads.refresh(scope, async () => { dispatched++; return {}; }), null);
  }
  assert.equal(dispatched, 0);
});
