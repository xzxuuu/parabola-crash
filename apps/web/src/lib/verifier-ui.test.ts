import assert from "node:assert/strict";
import test from "node:test";
import { copyVerificationText, LatestVerificationRequest,
  roundProofState, verificationModeFromSearch, verificationStateForScope } from "./verifier-ui.ts";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

test("cancelled rounds remain inspectable without claiming a revealed crash", () => {
  assert.equal(roundProofState(2, false), "cancelled");
  assert.equal(roundProofState(2, true), "cancelled");
  assert.equal(roundProofState(1, true), "revealed");
  assert.equal(roundProofState(1, false), "pending");
  assert.equal(roundProofState(0, false), "pending");
});

test("bet deep links select bet verification while ordinary links select rounds", () => {
  assert.equal(verificationModeFromSearch("?round=24"), "round");
  assert.equal(verificationModeFromSearch("?round=24&bet=Account123"), "bet");
  assert.equal(verificationModeFromSearch("?bet=%20"), "round");
});

test("only the newest verification request can publish a result", () => {
  const gate = new LatestVerificationRequest();
  const first = gate.begin();
  const second = gate.begin();
  assert.equal(gate.isCurrent(first), false);
  assert.equal(gate.isCurrent(second), true);
  gate.invalidate();
  assert.equal(gate.isCurrent(second), false);
});

test("query, history and RPC scope changes hide completed proof/error/loading before cleanup", () => {
  const connection = { endpoint: "same-proxy" };
  const original = { connection, search: "round=665" };
  const snapshots = ["round proof matches", "round is unavailable", true]
    .map((value) => ({ scope: original, value }));
  for (const changed of [
    { connection, search: "round=668" },
    { connection, search: "bet=retained-account" },
    { connection: { endpoint: "same-proxy" }, search: "round=665" },
  ]) {
    for (const snapshot of snapshots) assert.equal(verificationStateForScope(snapshot, changed), null);
  }
  for (const snapshot of snapshots) assert.equal(verificationStateForScope(snapshot, original), snapshot.value);
});

test("a late proof read cannot paint after query/history navigation or connection change", async () => {
  for (const kind of ["query", "history", "connection"] as const) {
    const gate = new LatestVerificationRequest();
    const connection = { endpoint: "same-proxy" };
    const original = { connection, search: "round=665" };
    let current = original;
    const response = deferred<string>();
    let reads = 0;
    let snapshot: { scope: unknown; value: string } | null = null;
    const revision = gate.begin(original);
    reads++;
    const pending = response.promise.then((value) => {
      if (gate.isCurrent(revision, current)) snapshot = { scope: original, value };
    });
    current = kind === "connection"
      ? { connection: { endpoint: "same-proxy" }, search: "round=665" }
      : { connection, search: "round=668" };
    if (kind === "history") current = { connection, search: "round=665" };
    response.resolve("old proof matches");
    await pending;
    assert.equal(snapshot, null, kind);
    assert.equal(reads, 1, "checking stale scope never starts another request");
  }
});

test("old deferred errors and finally cannot replace a newer proof or clear its loading state", async () => {
  const gate = new LatestVerificationRequest();
  const firstScope = { connection: {}, search: "round=665" };
  let scope = firstScope;
  const response = deferred<string>();
  let error: string | null = null;
  let loading = true;
  const first = gate.begin(firstScope);
  const pending = response.promise.catch((failure: Error) => {
    if (gate.isCurrent(first, scope)) error = failure.message;
  }).finally(() => { if (gate.isCurrent(first, scope)) loading = false; });
  scope = { connection: {}, search: "round=668" };
  const newer = gate.begin(scope);
  response.reject(new Error("old provider failed"));
  await pending;
  assert.equal(error, null);
  assert.equal(loading, true);
  assert.equal(gate.isCurrent(newer, scope), true);
  assert.equal(gate.isCurrent(newer), false, "scoped results require their exact current context");
});

test("a late clipboard result cannot report an old invite copied or replace newer feedback", async () => {
  const gate = new LatestVerificationRequest();
  const first = deferred<void>();
  const firstLink = "https://pilot.example/?ref=old-wallet";
  let currentLink = firstLink;
  let feedback = "";
  const revision = gate.begin(firstLink);
  const pending = copyVerificationText({ writeText: () => first.promise }, firstLink).then((copied) => {
    if (gate.isCurrent(revision, currentLink)) feedback = copied ? "copied" : "manual copy";
  });
  currentLink = "https://pilot.example/?ref=new-wallet";
  const newer = gate.begin(currentLink);
  feedback = "new link copied";
  first.reject(new Error("old copy denied"));
  await pending;
  assert.equal(feedback, "new link copied");
  assert.equal(gate.isCurrent(newer, currentLink), true);
});

test("completed clipboard feedback disappears on the first render of a different invite", () => {
  const originalLink = "https://pilot.example/?ref=old-wallet";
  const changedLink = "https://pilot.example/?ref=new-wallet";
  for (const value of [{ copied: true, failed: false }, { copied: false, failed: true }]) {
    const snapshot = { scope: originalLink, value };
    assert.equal(verificationStateForScope(snapshot, changedLink), null);
    assert.equal(verificationStateForScope(snapshot, ""), null);
    assert.equal(verificationStateForScope(snapshot, originalLink), value);
  }
});

test("clipboard denial reports failure without an unhandled rejection", async () => {
  assert.equal(await copyVerificationText(undefined, "proof"), false);
  assert.equal(await copyVerificationText({ writeText: async () => {
    throw new Error("clipboard denied");
  } }, "proof"), false);
  assert.equal(await copyVerificationText({ writeText: async () => {} }, "proof"), true);
});
