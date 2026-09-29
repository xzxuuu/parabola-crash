import assert from "node:assert/strict";
import test from "node:test";
import { DEVNET_GENESIS_HASH, MAINNET_GENESIS_HASH } from "./cluster.ts";
import { claimReferralHandle, ReferralHandleRequest,
  type ReferralHandleScope } from "./referral-handle-claim.ts";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}
function fixture() {
  const adapter = { connected: true, publicKey: { toBase58: () => "owner-a" } };
  let scope: ReferralHandleScope = { owner: "owner-a", adapter, connection: {},
    programId: "program", network: "devnet", origin: "https://pilot.example" };
  const requests = new ReferralHandleRequest(() => scope);
  const request = requests.begin();
  const nonce = "a".repeat(32);
  const expiresAt = 1_100_000;
  const message = ["PARABOLA referral handle v1", "Origin: " + scope.origin,
    "Program: program", "Network: devnet", "Action: claim-handle", "Wallet: owner-a",
    "Handle: joe", "Nonce: " + nonce, "Expires: " + expiresAt,
    "This signature does not move funds or authorize a wager."].join("\n");
  const challenge = { handle: "joe", nonce, expiresAt, message };
  const result = { wallet: "owner-a", handle: "joe", invitePath: "/?ref=joe", status: "claimed" };
  let signs = 0, posts = 0;
  const args = { request, requests, handle: "joe", now: () => 1_000_000,
    readChallenge: async () => challenge,
    getGenesisHash: async () => DEVNET_GENESIS_HASH,
    signMessage: async (bytes: Uint8Array) => {
      signs++;
      assert.equal(new TextDecoder().decode(bytes), message);
      return new Uint8Array([1, 2, 3]);
    },
    postClaim: async (body: { wallet: string; handle: string; nonce: string; signature: string }) => {
      posts++;
      assert.deepEqual(body, { wallet: "owner-a", handle: "joe", nonce, signature: "AQID" });
      return result;
    } };
  return { adapter, requests, request, challenge, result, args,
    counts: () => ({ signs, posts }),
    scope: () => scope,
    change: (next: Partial<ReferralHandleScope>) => { scope = { ...scope, ...next }; } };
}

test("a checked handle challenge signs and posts its exact wallet/site message once", async () => {
  const f = fixture();
  assert.equal(await claimReferralHandle(f.args), "joe");
  assert.deepEqual(f.counts(), { signs: 1, posts: 1 });
  assert.equal(f.requests.finish(f.request), true);
  assert.equal(f.requests.finish(f.request), false);
});

test("wallet or site context changes during a challenge prevent the wallet prompt", async () => {
  for (const change of ["owner", "adapter", "connection", "network", "programId", "origin"] as const) {
    const f = fixture();
    const challenge = deferred<Record<string, unknown>>();
    const claim = claimReferralHandle({ ...f.args, readChallenge: () => challenge.promise });
    if (change === "owner") f.change({ owner: "owner-b" });
    else if (change === "adapter") f.change({ adapter: { ...f.adapter } });
    else if (change === "connection") f.change({ connection: {} });
    else f.change({ [change]: "changed" });
    challenge.resolve(f.challenge);
    await assert.rejects(claim, /wallet or network changed/, change);
    assert.deepEqual(f.counts(), { signs: 0, posts: 0 }, change);
    assert.equal(f.requests.finish(f.request), true, "stale request can release only its own loading state");
  }
});

test("live adapter changes before React cleanup prevent signing and cannot revive the old request", async () => {
  for (const change of ["disconnect", "owner", "getter"] as const) {
    const f = fixture();
    const challenge = deferred<Record<string, unknown>>();
    const claim = claimReferralHandle({ ...f.args, readChallenge: () => challenge.promise });
    if (change === "disconnect") f.adapter.connected = false;
    else if (change === "owner") f.adapter.publicKey = { toBase58: () => "owner-b" };
    else Object.defineProperty(f.adapter, "publicKey", { configurable: true,
      get() { throw new Error("unavailable"); } });
    challenge.resolve(f.challenge);
    await assert.rejects(claim, /wallet or network changed/);
    f.adapter.connected = true;
    Object.defineProperty(f.adapter, "publicKey", { configurable: true,
      value: { toBase58: () => "owner-a" }, writable: true });
    assert.equal(f.requests.isCurrent(f.request), false);
    assert.deepEqual(f.counts(), { signs: 0, posts: 0 });
  }
});

test("a wallet change while message signing is pending prevents the claim POST", async () => {
  const f = fixture();
  const signature = deferred<Uint8Array>();
  const prompted = deferred<void>();
  const claim = claimReferralHandle({ ...f.args, signMessage: () => {
    prompted.resolve();
    return signature.promise;
  } });
  await prompted.promise;
  f.change({ owner: "owner-b" });
  signature.resolve(new Uint8Array([1, 2, 3]));
  await assert.rejects(claim, /wallet or network changed/);
  assert.equal(f.counts().posts, 0);
});

test("an observed transient adapter mismatch cannot revive signing but late failure releases its own loading state", async () => {
  const f = fixture();
  const signature = deferred<Uint8Array>();
  const prompted = deferred<void>();
  const claim = claimReferralHandle({ ...f.args, signMessage: () => {
    prompted.resolve();
    return signature.promise;
  } });
  await prompted.promise;
  f.adapter.connected = false;
  assert.equal(f.requests.isCurrent(f.request), false);
  // No React scope effect or newer request: owner and adapter return to the
  // same values before the already-pending wallet promise reports failure.
  f.adapter.connected = true;
  signature.reject(new Error("Wallet approval ended."));
  await assert.rejects(claim, /Wallet approval ended/);
  assert.equal(f.requests.isCurrent(f.request), false);
  assert.equal(f.requests.finish(f.request), true);
  assert.equal(f.requests.finish(f.request), false);
  assert.equal(f.counts().posts, 0);
  const retry = f.requests.begin();
  assert.equal(f.requests.isCurrent(retry), true);
  assert.equal(f.requests.finish(retry), true);
});

test("transient scope rejection followed by a newer request protects the newer loading owner", () => {
  const f = fixture();
  f.adapter.connected = false;
  assert.equal(f.requests.isCurrent(f.request), false);
  f.adapter.connected = true;
  const newer = f.requests.begin();
  assert.equal(f.requests.finish(f.request), false);
  assert.equal(f.requests.isCurrent(newer), true);
  assert.equal(f.requests.finish(newer), true);
});

test("a dispatched claim may finish remotely but cannot paint or unlock a newer wallet request", async () => {
  const f = fixture();
  const response = deferred<Record<string, unknown>>();
  const posted = deferred<void>();
  let serverClaims = 0;
  const claim = claimReferralHandle({ ...f.args, postClaim: () => {
    serverClaims++;
    posted.resolve();
    return response.promise;
  } });
  await posted.promise;
  f.requests.invalidate();
  f.change({ owner: "owner-b", adapter: { connected: true,
    publicKey: { toBase58: () => "owner-b" } } });
  const newer = f.requests.begin();
  response.resolve(f.result);
  await assert.rejects(claim, /wallet or network changed/);
  assert.equal(serverClaims, 1, "no retry or cancellation of the dispatched claim");
  assert.equal(f.requests.finish(f.request), false, "old finally cannot clear new busy state");
  assert.equal(f.requests.isCurrent(newer), true);
  assert.equal(f.requests.finish(newer), true);
});

test("wrong-network and substituted challenges cannot reach signing or claim submission", async () => {
  for (const mutation of ["mainnet", "expiry", "message", "handle", "nonce"] as const) {
    const f = fixture();
    const challenge = { ...f.challenge };
    if (mutation === "expiry") challenge.expiresAt = 999_999;
    else if (mutation === "message") challenge.message += "\nchanged";
    else if (mutation === "handle") challenge.handle = "other";
    else if (mutation === "nonce") challenge.nonce = "short";
    await assert.rejects(claimReferralHandle({ ...f.args,
      readChallenge: async () => challenge,
      getGenesisHash: async () => mutation === "mainnet" ? MAINNET_GENESIS_HASH : DEVNET_GENESIS_HASH }));
    assert.deepEqual(f.counts(), { signs: 0, posts: 0 });
  }
});
