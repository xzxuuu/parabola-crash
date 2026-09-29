import assert from "node:assert/strict";
import test from "node:test";
import { CrashProgramReadRequests, crashProgramValueForScope, isCrashProgramReadScopeCurrent,
  updateCrashProgramReadSnapshot, type CrashProgramReadScope,
  type CrashProgramReadSnapshot } from "./crash-program-read-scope.ts";

type Values = { balance: string | null; shares: string | null; quote: string | null };
const empty: Values = { balance: null, shares: null, quote: null };

function scope(owner = "owner-a", fields: Partial<CrashProgramReadScope> = {}): CrashProgramReadScope {
  return { owner, adapter: { connected: true, publicKey: { toBase58: () => owner } },
    connection: { rpcEndpoint: "https://public.invalid" }, rpcEndpoint: "https://public.invalid",
    programId: "program-a", anchorWallet: { publicKey: { toBase58: () => owner } }, ...fields };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

test("render hides all old wallet values before cleanup or a replacement read", () => {
  const old = scope();
  const snapshot = { scope: old, value: { balance: "100", shares: "20", quote: "30" } };
  assert.deepEqual(crashProgramValueForScope(snapshot, old), snapshot.value);
  const next = scope("owner-b");
  assert.equal(crashProgramValueForScope(snapshot, next), null);
  assert.equal(updateCrashProgramReadSnapshot(snapshot, old, next, empty, { balance: "999" }), snapshot);
  assert.deepEqual(updateCrashProgramReadSnapshot(snapshot, next, next, empty, { balance: "5" })?.value,
    { balance: "5", shares: null, quote: null });
});

test("same-owner adapter, connection, program, and signer changes cannot reuse reads or readiness", () => {
  const old = scope();
  const snapshot = { scope: old, value: empty };
  const changes: Partial<CrashProgramReadScope>[] = [
    { adapter: { connected: true, publicKey: { toBase58: () => "owner-a" } } },
    { connection: { rpcEndpoint: old.rpcEndpoint } },
    { programId: "program-b" }, { anchorWallet: { publicKey: { toBase58: () => "owner-a" } } },
  ];
  for (const change of changes) {
    const next = { ...old, ...change };
    assert.equal(crashProgramValueForScope(snapshot, next), null);
    assert.equal(isCrashProgramReadScopeCurrent(old, next), false);
  }
});

test("disconnect with a retained public key and observed reconnect retire the old scope", () => {
  const old = scope();
  const snapshot = { scope: old, value: empty };
  const disconnected = { ...old, owner: null };
  assert.equal(crashProgramValueForScope(snapshot, disconnected), null);
  assert.equal(isCrashProgramReadScopeCurrent(disconnected, disconnected), false);
  const reconnected = { ...old };
  assert.equal(crashProgramValueForScope(snapshot, reconnected), null);
});

test("live adapter and copied endpoint checks fail closed before the next render", () => {
  const connection = { rpcEndpoint: "https://first.invalid" };
  const adapter = { connected: true, publicKey: { toBase58: () => "owner-a" } };
  const current = scope("owner-a", { adapter, connection, rpcEndpoint: connection.rpcEndpoint });
  assert.equal(isCrashProgramReadScopeCurrent(current, current), true);
  connection.rpcEndpoint = "https://second.invalid";
  assert.equal(isCrashProgramReadScopeCurrent(current, current), false);
  const wrongSigner = scope("owner-a", { anchorWallet: { publicKey: { toBase58: () => "owner-b" } } });
  assert.equal(isCrashProgramReadScopeCurrent(wrongSigner, wrongSigner), false);
  connection.rpcEndpoint = current.rpcEndpoint;
  adapter.connected = false;
  assert.equal(isCrashProgramReadScopeCurrent(current, current), false);
  adapter.connected = true;
  adapter.publicKey = { toBase58: () => "owner-b" };
  assert.equal(isCrashProgramReadScopeCurrent(current, current), false);
  Object.defineProperty(adapter, "connected", { get: () => { throw new Error("unavailable"); } });
  assert.equal(isCrashProgramReadScopeCurrent(current, current), false);
});

test("deferred old refresh cannot publish or cancel the new scope's refresh", async () => {
  const requests = new CrashProgramReadRequests();
  const old = scope();
  let live = old;
  let snapshot: CrashProgramReadSnapshot<Values> | null = null;
  const balance = deferred<string>();
  const oldRequest = requests.begin(old, () => live)!;
  const oldResult = balance.promise.then((value) => {
    if (oldRequest.isCurrent()) snapshot = updateCrashProgramReadSnapshot(snapshot,
      old, live, empty, { balance: value });
  });
  live = { ...old, connection: { rpcEndpoint: old.rpcEndpoint } };
  const newRequest = requests.begin(live, () => live)!;
  const replacement = updateCrashProgramReadSnapshot(snapshot, live, live, empty, { balance: "5" });
  snapshot = replacement;
  assert.equal(requests.begin(old, () => live), null);
  assert.equal(newRequest.isCurrent(), true, "late old callback must not advance the refresh generation");
  balance.resolve("100");
  await oldResult;
  assert.equal(snapshot, replacement);
  assert.equal(newRequest.isCurrent(), true);
});

test("a replacement refresh or cleanup rejects a queued publication in the same scope", () => {
  const requests = new CrashProgramReadRequests();
  const current = scope();
  const old = requests.begin(current, () => current)!;
  const queuedUpdate = () => old.isCurrent();
  assert.equal(queuedUpdate(), true);
  const next = requests.begin(current, () => current)!;
  assert.equal(queuedUpdate(), false);
  assert.equal(next.isCurrent(), true);
  requests.invalidate();
  assert.equal(next.isCurrent(), false);
});

test("deferred old program initialization cannot restore readiness on an adapter change", async () => {
  for (const replacement of ["adapter", "connection"] as const) {
    const old = scope();
    let live = old;
    let bound: CrashProgramReadScope | null = null;
    const initialized = deferred<void>();
    const result = initialized.promise.then(() => {
      if (isCrashProgramReadScopeCurrent(old, live)) bound = old;
    });
    live = replacement === "adapter"
      ? { ...old, adapter: { connected: true, publicKey: { toBase58: () => "owner-a" } } }
      : { ...old, connection: { rpcEndpoint: old.rpcEndpoint } };
    initialized.resolve();
    await result;
    assert.equal(bound, null);
    assert.equal(isCrashProgramReadScopeCurrent(bound, live), false);
  }
});

test("new-scope program reads wait for matching initialization even when the owner is unchanged", () => {
  const old = scope();
  const next = { ...old, connection: { rpcEndpoint: old.rpcEndpoint } };
  assert.equal(isCrashProgramReadScopeCurrent(old, next), false);
  assert.equal(isCrashProgramReadScopeCurrent(next, next), true);
  assert.equal(crashProgramValueForScope({ scope: old, value: 123n }, next), null,
    "rent and quote inputs must not carry across RPC scopes");
});

test("a captured ready flag cannot authorize a new action after a live scope change", () => {
  const old = scope();
  let live = old;
  const capturedReady = isCrashProgramReadScopeCurrent(old, live);
  let actions = 0;
  const start = () => {
    if (!capturedReady || !isCrashProgramReadScopeCurrent(old, live)) {
      throw new Error("Current wallet and connection are required.");
    }
    actions += 1;
  };
  assert.equal(capturedReady, true);
  live = { ...old, connection: { rpcEndpoint: old.rpcEndpoint } };
  assert.throws(start, /Current wallet and connection/);
  assert.equal(actions, 0);
});
