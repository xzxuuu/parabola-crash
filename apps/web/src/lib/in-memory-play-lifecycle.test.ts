import assert from "node:assert/strict";
import test from "node:test";
import { InMemoryPlayLifecycle } from "./in-memory-play-lifecycle.ts";
import { matchesPlayLiveScope } from "./play-live-scope.ts";

const scope = { owner: "owner-a", programId: "program-a",
  network: "devnet", rpcEndpoint: "http://localhost/api/solana-rpc" };
class Session {
  disposed = 0;
  activated = false;
  private ownerText: string;
  private programText: string;
  readonly genesisHash: string;
  owner = { toBase58: () => this.ownerText };
  programId = { toBase58: () => this.programText };
  constructor(ownerText = scope.owner, programText = scope.programId,
    genesisHash = "devnet-genesis") {
    this.ownerText = ownerText;
    this.programText = programText;
    this.genesisHash = genesisHash;
  }
  dispose() { this.disposed += 1; }
  activate() { this.activated = true; }
  deactivate() { this.activated = false; }
}
class Flow {
  disposed = 0;
  placementState = "attempted";
  cashoutState = "clicked";
  submissions = 1;
  clicks = 1;
  dispose() { this.disposed += 1; }
}
function fixture() {
  const memory = new InMemoryPlayLifecycle<Session, Flow>(scope);
  const session = new Session();
  const flow = new Flow();
  const lease = memory.lease();
  memory.adoptSession(session, lease);
  memory.adoptFlow(flow, 653n, session, lease);
  return { memory, session, flow, lease };
}

test("client route detach retains the exact one-shot attempt, ticket state, and shared action lock", () => {
  const { memory, session, flow } = fixture();
  memory.actionLock.current = true;
  memory.setBusy("cashout");
  const unsubscribe = memory.subscribe(() => {});
  unsubscribe(); // The old Game UI goes away; the layout owns the resources.
  const returnedUi = { session: memory.session.current,
    flow: memory.flow.current, round: memory.flowRound.current,
    busy: memory.busy.current, locked: memory.actionLock.current };
  assert.equal(returnedUi.session, session);
  assert.equal(returnedUi.flow, flow);
  assert.equal(returnedUi.round, 653n);
  assert.equal(returnedUi.busy, "cashout");
  assert.equal(returnedUi.locked, true);
  assert.equal(flow.cashoutState, "clicked");
  assert.equal(flow.placementState, "attempted");
  assert.equal(flow.submissions, 1);
  assert.equal(flow.clicks, 1);
  assert.equal(session.disposed, 0);
  assert.equal(flow.disposed, 0);
});

test("scope disposal destroys signing authority and rejects late async adoption", () => {
  const { memory, session, flow, lease } = fixture();
  const epoch = memory.refreshEpoch.current;
  memory.dispose();
  assert.equal(session.disposed, 1);
  assert.equal(flow.disposed, 1);
  assert.equal(memory.session.current, null);
  assert.equal(memory.flow.current, null);
  assert.equal(memory.flowRound.current, null);
  assert.equal(memory.isCurrent(lease), false);
  assert.ok(memory.refreshEpoch.current > epoch);
  const lateSession = new Session();
  assert.throws(() => memory.adoptSession(lateSession, lease), /context changed/);
  assert.equal(lateSession.disposed, 1);
  const lateFlow = new Flow();
  assert.throws(() => memory.adoptFlow(lateFlow, 654n, session, lease), /No new bet was sent/);
  assert.equal(lateFlow.disposed, 1);
  assert.throws(() => memory.assertCurrent(lease), /wallet or network changed/);
});

test("a retained signer requires the same reviewed program and genesis", () => {
  for (const [program, genesis] of [["program-b", "devnet-genesis"],
    ["program-a", "other-genesis"]]) {
    const { memory, session, flow, lease } = fixture();
    memory.retainForReview("program-a", "devnet-genesis");
    assert.equal(memory.session.current, session);
    assert.equal(memory.flow.current, flow);
    memory.retainForReview(program!, genesis!);
    assert.equal(memory.session.current, null);
    assert.equal(session.disposed, 1);
    assert.equal(flow.disposed, 1);
    assert.equal(memory.isCurrent(lease), false);
  }
});

test("session replacement cannot discard an unresolved signed attempt", () => {
  const { memory, session, flow, lease } = fixture();
  const replacement = new Session();
  assert.throws(() => memory.adoptSession(replacement, lease), /previous bet is unresolved/);
  assert.equal(replacement.disposed, 1);
  assert.equal(memory.session.current, session);
  assert.equal(memory.flow.current, flow);
  assert.equal(flow.disposed, 0);
  assert.equal(session.disposed, 0);
  memory.releaseFlow(new Flow());
  assert.equal(memory.flow.current, flow);
  memory.releaseFlow(flow);
  assert.equal(flow.disposed, 1);
  assert.equal(memory.flow.current, null);
  const next = new Session();
  memory.adoptSession(next, lease);
  assert.equal(memory.session.current, next);
  assert.equal(session.disposed, 1);
});

test("a different owner, program, or disconnected scope cannot adopt authority", () => {
  for (const candidate of [new Session("owner-b"),
    new Session("owner-a", "program-b")]) {
    const memory = new InMemoryPlayLifecycle<Session, Flow>(scope);
    assert.throws(() => memory.adoptSession(candidate, memory.lease()), /context changed/);
    assert.equal(candidate.disposed, 1);
    assert.equal(memory.session.current, null);
  }
  const disconnected = new InMemoryPlayLifecycle<Session, Flow>({ ...scope,
    owner: null });
  assert.equal(disconnected.isCurrent(disconnected.lease()), false);
});

test("new route subscribers observe late action and ticket progress, with no action dispatch", () => {
  const { memory, flow } = fixture();
  let oldUiUpdates = 0;
  const oldUi = memory.subscribe(() => { oldUiUpdates += 1; });
  oldUi();
  let returnedUiUpdates = 0;
  const newUi = memory.subscribe(() => { returnedUiUpdates += 1; });
  const before = memory.snapshot();
  memory.setBusy(null);
  memory.notify();
  assert.equal(oldUiUpdates, 0);
  assert.equal(returnedUiUpdates, 2);
  assert.ok(memory.snapshot() > before);
  assert.equal(flow.submissions, 1);
  assert.equal(flow.clicks, 1);
  newUi();
});

test("React effect replay cannot revive disposed keys or old context leases", () => {
  const { memory, lease, session } = fixture();
  memory.dispose();
  memory.resume();
  assert.equal(memory.isCurrent(lease), false);
  assert.equal(memory.isCurrent(memory.lease()), true);
  assert.equal(memory.session.current, null);
  assert.equal(session.disposed, 1);
  const late = new Session();
  assert.throws(() => memory.adoptSession(late, lease), /context changed/);
  const next = new Session();
  memory.adoptSession(next, memory.lease());
  assert.equal(memory.session.current, next);
});

test("a detached route's late slot-read failure cannot deactivate the returned route's signer", async () => {
  const { memory, session, lease } = fixture();
  const oldEpoch = ++memory.refreshEpoch.current;
  let failOldSlotRead: (error: Error) => void = () => {};
  const slotRead = new Promise<void>((_resolve, reject) => {
    failOldSlotRead = reject;
  });
  const oldRefresh = slotRead.catch(() => {
    if (memory.canApplyObservation(lease, oldEpoch, session)) session.deactivate();
  });
  memory.refreshEpoch.current += 1; // Game UI detaches.
  const returnedEpoch = ++memory.refreshEpoch.current;
  assert.equal(memory.canApplyObservation(lease, returnedEpoch, session), true);
  session.activate();
  failOldSlotRead(new Error("old RPC slot request failed"));
  await oldRefresh;
  assert.equal(session.activated, true);
  assert.equal(memory.canApplyObservation(lease, oldEpoch, session), false);
  // A current failed read still revokes local readiness; only stale work is ignored.
  if (memory.canApplyObservation(lease, returnedEpoch, session)) session.deactivate();
  assert.equal(session.activated, false);
});

test("a live wallet mismatch invalidates an old lease before provider cleanup", () => {
  const wallet = { connected: true, owner: scope.owner };
  const memory = new InMemoryPlayLifecycle<Session, Flow>(scope,
    () => wallet.connected && wallet.owner === scope.owner);
  const session = new Session();
  const flow = new Flow();
  const lease = memory.lease();
  memory.adoptSession(session, lease);
  memory.adoptFlow(flow, 668n, session, lease);
  wallet.owner = "owner-b";
  assert.throws(() => memory.assertCurrent(lease), /wallet or network changed/);
  assert.equal(session.disposed, 1);
  assert.equal(flow.disposed, 1);
  assert.equal(memory.session.current, null);
  assert.equal(memory.flow.current, null);
  assert.equal(memory.isCurrent(lease), false);
});

test("disconnect and reconnect cannot revive the old signer or captured lease", () => {
  let connected = true;
  const memory = new InMemoryPlayLifecycle<Session, Flow>(scope, () => connected);
  const session = new Session();
  const oldLease = memory.lease();
  memory.adoptSession(session, oldLease);
  connected = false;
  assert.equal(memory.isCurrent(oldLease), false);
  assert.equal(session.disposed, 1);
  connected = true;
  assert.equal(memory.isCurrent(oldLease), false);
  assert.equal(memory.session.current, null);
  const newlyAuthorized = new Session();
  const newLease = memory.lease();
  memory.adoptSession(newlyAuthorized, newLease);
  assert.equal(memory.session.current, newlyAuthorized);
  assert.equal(memory.isCurrent(newLease), true);
});

test("a throwing live wallet observation fails closed without reviving resources", () => {
  let broken = false;
  const memory = new InMemoryPlayLifecycle<Session, Flow>(scope, () => {
    if (broken) throw new Error("unavailable wallet observation");
    return true;
  });
  const session = new Session();
  const lease = memory.lease();
  memory.adoptSession(session, lease);
  broken = true;
  assert.equal(memory.isCurrent(lease), false);
  assert.equal(memory.isCurrent(lease), false);
  assert.equal(session.disposed, 1);
  assert.equal(memory.session.current, null);
});

test("same-owner adapter selection retires the old scope while its adapter is still connected", () => {
  const adapter = { connected: true, publicKey: { toBase58: () => scope.owner } };
  const connection = { rpcEndpoint: scope.rpcEndpoint };
  const expected = { owner: scope.owner, adapter, connection, rpcEndpoint: scope.rpcEndpoint };
  const current = { owner: scope.owner, adapter, connection };
  const memory = new InMemoryPlayLifecycle<Session, Flow>(scope,
    () => matchesPlayLiveScope(expected, current));
  const session = new Session();
  const lease = memory.lease();
  memory.adoptSession(session, lease);
  current.adapter = { ...adapter }; // New wallet adapter, same owner address.
  assert.equal(adapter.connected, true);
  assert.throws(() => memory.assertCurrent(lease), /wallet or network changed/);
  assert.equal(session.disposed, 1);
  assert.equal(memory.session.current, null);
});

test("a changed live connection or RPC endpoint rejects old context leases", () => {
  for (const replacement of [false, true]) {
    const adapter = { connected: true, publicKey: { toBase58: () => scope.owner } };
    const connection = { rpcEndpoint: scope.rpcEndpoint };
    const expected = { owner: scope.owner, adapter, connection, rpcEndpoint: scope.rpcEndpoint };
    const current = { owner: scope.owner, adapter, connection };
    const memory = new InMemoryPlayLifecycle<Session, Flow>(scope,
      () => matchesPlayLiveScope(expected, current));
    const session = new Session();
    const lease = memory.lease();
    memory.adoptSession(session, lease);
    if (replacement) current.connection = { ...connection };
    else connection.rpcEndpoint = "http://localhost/changed-rpc";
    assert.equal(memory.isCurrent(lease), false);
    assert.equal(session.disposed, 1);
    assert.equal(memory.session.current, null);
  }
});

test("a failing reentrant notification cannot interrupt live-scope key disposal", () => {
  let connected = true;
  const memory = new InMemoryPlayLifecycle<Session, Flow>(scope, () => connected);
  class ObservedFlow extends Flow {
    override dispose() { super.dispose(); memory.notify(); }
  }
  const session = new Session();
  const flow = new ObservedFlow();
  const lease = memory.lease();
  memory.adoptSession(session, lease);
  memory.adoptFlow(flow, 668n, session, lease);
  memory.subscribe(() => { throw new Error("unavailable UI observer"); });
  const observedLeaseStates: boolean[] = [];
  memory.subscribe(() => {
    observedLeaseStates.push(memory.isCurrent(lease));
  });
  connected = false;
  assert.equal(memory.isCurrent(lease), false);
  assert.equal(session.disposed, 1);
  assert.equal(flow.disposed, 1);
  assert.equal(memory.session.current, null);
  assert.equal(memory.flow.current, null);
  assert.ok(observedLeaseStates.length > 0);
  assert.ok(observedLeaseStates.every((state) => state === false));
});

test("resource disposal reentry cannot dispose the same flow or signer twice", () => {
  const memory = new InMemoryPlayLifecycle<Session, Flow>(scope);
  class ReentrantFlow extends Flow {
    override dispose() { super.dispose(); memory.clearResources(); }
  }
  class ReentrantSession extends Session {
    override dispose() { super.dispose(); memory.clearResources(); }
  }
  const session = new ReentrantSession();
  const flow = new ReentrantFlow();
  const lease = memory.lease();
  memory.adoptSession(session, lease);
  memory.adoptFlow(flow, 668n, session, lease);
  memory.clearResources();
  assert.equal(flow.disposed, 1);
  assert.equal(session.disposed, 1);
  assert.equal(memory.flow.current, null);
  assert.equal(memory.session.current, null);
  assert.equal(memory.isCurrent(lease), false);
});

test("a throwing flow disposer still clears the signer and invalidates its lease", () => {
  const memory = new InMemoryPlayLifecycle<Session, Flow>(scope);
  class BrokenFlow extends Flow {
    override dispose() { super.dispose(); throw new Error("flow teardown failed"); }
  }
  const session = new Session();
  const flow = new BrokenFlow();
  const lease = memory.lease();
  memory.adoptSession(session, lease);
  memory.adoptFlow(flow, 668n, session, lease);
  memory.actionLock.current = true;
  memory.setBusy("cashout");
  assert.throws(() => memory.dispose(), /flow teardown failed/);
  assert.equal(flow.disposed, 1);
  assert.equal(session.disposed, 1);
  assert.equal(memory.flow.current, null);
  assert.equal(memory.session.current, null);
  assert.equal(memory.isCurrent(lease), false);
  assert.equal(memory.actionLock.current, false);
  assert.equal(memory.busy.current, null);
});

test("settled flow release detaches before reentry and retains the authorized signer", () => {
  const memory = new InMemoryPlayLifecycle<Session, Flow>(scope);
  class ReentrantFlow extends Flow {
    override dispose() { super.dispose(); memory.releaseFlow(this); }
  }
  const session = new Session();
  const flow = new ReentrantFlow();
  const lease = memory.lease();
  memory.adoptSession(session, lease);
  memory.adoptFlow(flow, 668n, session, lease);
  memory.releaseFlow(flow);
  assert.equal(flow.disposed, 1);
  assert.equal(session.disposed, 0);
  assert.equal(memory.flow.current, null);
  assert.equal(memory.session.current, session);
  assert.equal(memory.isCurrent(lease), true);
});
