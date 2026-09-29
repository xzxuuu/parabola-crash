import assert from "node:assert/strict";
import test from "node:test";
import { V4SponsorRecovery, V4_RESTART_HALT,
  V4_UNBOUND_PERSISTENCE_HALT }
  from "../src/referral-v4-sponsor-recovery.ts";
import { V4_UNBOUND_RETRY_HALT }
  from "../src/referral-v4-sponsor-lifecycle.ts";
import type { V4SponsorLedger }
  from "../src/referral-v4-sponsor-ledger.ts";
import type { V4SponsorSerialWorker }
  from "../src/referral-v4-sponsor-serial-worker.ts";
import type { V4SponsorWorkerLock }
  from "../src/referral-v4-sponsor-worker-lock.ts";

function fixture(status: "signed" | "reserved_unsigned",
  options: { retryError?: boolean; halt?: string; height?: number;
    unbound?: boolean; cashout?: boolean; proofErrorOnce?: boolean;
    retryHalt?: string; twoPending?: boolean } = {}) {
  let proofErrorPending = options.proofErrorOnce === true;
  const state = { halt: options.halt ?? V4_RESTART_HALT,
    pending: [{ close_key: "close-1", status },
      ...(options.twoPending ? [{ close_key: "close-2", status }] : [])],
    calls: [] as string[] };
  const ledger = {
    journalPath: "/private/journal.sqlite",
    haltReason: () => state.halt,
    halt: (reason: string) => { state.halt = reason; },
    clearHaltAfterReconciliation: () => {
      assert.equal(state.pending.length, 0);
      state.calls.push("clear"); state.halt = "";
    },
    db: { prepare: (sql: string) => ({ get: () => {
      if (sql.includes(options.unbound ? "v4_sponsor_intents"
        : options.cashout ? "v4_sponsor_cashout_intents"
          : "v4_sponsor_close_intents")) {
        return state.pending[0] && { key: state.pending[0].close_key,
          status: state.pending[0].status,
          last_valid_block_height: "400",
          ...(options.unbound ? { route_kind: "unbound" } : {}) };
      }
      return undefined;
    } }) },
  } as unknown as V4SponsorLedger;
  const worker = {
    retryUnboundPlacement: async () => {
      state.calls.push("retry unbound saved bytes");
      if (options.retryError) throw Error("receipt absent after expiry");
      state.pending.shift();
      return { kind: "finalized_success", intentKey: "close-1" };
    },
    proveAndResolveUnboundPlacementAbsent: async () => {
      state.calls.push("prove unbound absence"); state.pending.shift();
      state.halt = "V4 sponsor absence proof in progress; pending intent remains held";
    },
    retryClose: async () => {
      state.calls.push("retry saved bytes");
      if (options.retryHalt) state.halt = options.retryHalt;
      if (options.retryError) throw Error("receipt absent after expiry");
      state.pending.shift();
      return { kind: "finalized_success", closeKey: "close-1" };
    },
    proveAndResolveCloseAbsent: async () => {
      state.halt = "V4 sponsor close absence proof in progress; pending close held";
      state.calls.push("prove absence");
      if (proofErrorPending) {
        proofErrorPending = false;
        throw Error("archival provider temporarily unavailable");
      }
      state.pending.shift();
    },
    retryCashout: async () => {
      state.calls.push("retry cashout saved bytes");
      if (options.retryError) throw Error("receipt absent after expiry");
      state.pending.shift();
      return { kind: "finalized_success", cashoutKey: "close-1" };
    },
    proveAndResolveCashoutAbsent: async () => {
      state.halt = "V4 sponsor cashout absence proof in progress; pending cashout held";
      state.calls.push("prove cashout absence");
      if (proofErrorPending) {
        proofErrorPending = false;
        throw Error("archival provider temporarily unavailable");
      }
      state.pending.shift();
    },
  } as unknown as V4SponsorSerialWorker;
  const lock = {
    runExclusive: async (_path: string, action: () => void) => action(),
    assertExclusive: () => {},
  } as unknown as V4SponsorWorkerLock;
  const rpc = { getBlockHeight: async () => options.height ?? 500 };
  return { recovery: new V4SponsorRecovery(ledger, worker, lock,
    [rpc, rpc]), state };
}

test("restart recovery retries the saved signed close and clears only after finality", async () => {
  const f = fixture("signed");
  const result = await f.recovery.runOnce("receipt");
  assert.deepEqual(result, { kind: "resolved", family: "close",
    key: "close-1", outcome: "finalized_success" });
  assert.deepEqual(f.state.calls, ["retry saved bytes", "clear"]);
});

test("unsigned restart liability needs an archival proof and never reaches signer", async () => {
  const f = fixture("reserved_unsigned");
  assert.deepEqual(await f.recovery.runOnce("receipt"), {
    kind: "needs_absence", family: "close", key: "close-1" });
  assert.deepEqual(f.state.calls, []);
  assert.equal((await f.recovery.runOnce("absence")).kind, "resolved");
  assert.deepEqual(f.state.calls, ["prove absence", "clear"]);
});

test("unbound post-sign persistence halt requires checked absence and never retries unsigned bytes", async () => {
  const f = fixture("reserved_unsigned", { unbound: true,
    halt: V4_UNBOUND_PERSISTENCE_HALT });
  assert.deepEqual(await f.recovery.runOnce("receipt"), {
    kind: "needs_absence", family: "placement", key: "close-1" });
  assert.deepEqual(f.state.calls, []);
  assert.deepEqual(await f.recovery.runOnce("absence"), {
    kind: "resolved", family: "placement", key: "close-1",
    outcome: "proven_absent" });
  assert.deepEqual(f.state.calls, ["prove unbound absence", "clear"]);
});

test("signed unbound sender evidence halt can recover only its saved bytes", async () => {
  const f = fixture("signed", { unbound: true,
    halt: V4_UNBOUND_RETRY_HALT });
  assert.deepEqual(await f.recovery.runOnce("receipt"), {
    kind: "resolved", family: "placement", key: "close-1",
    outcome: "finalized_success" });
  assert.deepEqual(f.state.calls, ["retry unbound saved bytes", "clear"]);
});

test("stale unresolved placement halt recovers a finalized signed wager", async () => {
  const f = fixture("signed", { unbound: true,
    halt: "stale unresolved intent; reconcile finalized chain status before signing" });
  assert.deepEqual(await f.recovery.runOnce("receipt"), {
    kind: "resolved", family: "placement", key: "close-1",
    outcome: "finalized_success" });
  assert.deepEqual(f.state.calls, ["retry unbound saved bytes", "clear"]);
});

test("ambiguous placement receipt halt permits only checked absence after expiry", async () => {
  const f = fixture("signed", { unbound: true,
    halt: "V4 sponsor finalized placement receipt is ambiguous; manual reconciliation required" });
  assert.deepEqual(await f.recovery.runOnce("absence"), {
    kind: "resolved", family: "placement", key: "close-1",
    outcome: "proven_absent" });
  assert.deepEqual(f.state.calls, ["prove unbound absence", "clear"]);
});

test("expired saved close uses archival absence and a prior manual halt cannot be cleared", async () => {
  const expired = fixture("signed", { retryError: true });
  assert.equal((await expired.recovery.runOnce("receipt")).kind, "resolved");
  assert.deepEqual(expired.state.calls,
    ["retry saved bytes", "prove absence", "clear"]);
  const manuallyHalted = fixture("signed", { halt: "provider disagreement" });
  await assert.rejects(manuallyHalted.recovery.runOnce("absence"),
    /exact restart or absence-proof halt/);
  assert.deepEqual(manuallyHalted.state.calls, []);
});

test("an early absence request leaves the restart halt and liability untouched", async () => {
  const f = fixture("reserved_unsigned", { height: 400 });
  assert.equal((await f.recovery.runOnce("absence")).kind, "needs_absence");
  assert.equal(f.state.halt, V4_RESTART_HALT);
  assert.equal(f.state.pending.length, 1);
  assert.deepEqual(f.state.calls, []);
});

test("failed close absence can resume under its exact persisted proof halt", async () => {
  const f = fixture("reserved_unsigned", { proofErrorOnce: true });
  await assert.rejects(f.recovery.runOnce("absence"),
    /archival provider temporarily unavailable/);
  assert.equal(f.state.halt,
    "V4 sponsor close absence proof in progress; pending close held");
  assert.equal(f.state.pending.length, 1);
  assert.deepEqual(await f.recovery.runOnce("absence"), {
    kind: "resolved", family: "close", key: "close-1",
    outcome: "proven_absent" });
  assert.deepEqual(f.state.calls, ["prove absence", "prove absence", "clear"]);
});

test("a committed proof can clear its exact halt after a crash before clear", async () => {
  const f = fixture("reserved_unsigned", {
    halt: "V4 sponsor close absence proof in progress; pending close held" });
  f.state.pending = [];
  assert.deepEqual(await f.recovery.runOnce("absence"), { kind: "ready" });
  assert.deepEqual(f.state.calls, ["clear"]);
});

test("a resumed proof restores the restart halt while another liability remains", async () => {
  const f = fixture("reserved_unsigned", { twoPending: true,
    halt: "V4 sponsor close absence proof in progress; pending close held" });
  assert.deepEqual(await f.recovery.runOnce("absence"), {
    kind: "resolved", family: "close", key: "close-1",
    outcome: "proven_absent" });
  assert.equal(f.state.halt, V4_RESTART_HALT);
  assert.equal(f.state.pending[0]?.close_key, "close-2");
  assert.equal((await f.recovery.runOnce("absence")).kind, "resolved");
  assert.deepEqual(f.state.calls, ["prove absence", "prove absence", "clear"]);
});

test("cashout absence resumes without re-signing after a provider failure", async () => {
  const f = fixture("reserved_unsigned", { cashout: true,
    proofErrorOnce: true });
  await assert.rejects(f.recovery.runOnce("absence"),
    /archival provider temporarily unavailable/);
  assert.equal(f.state.halt,
    "V4 sponsor cashout absence proof in progress; pending cashout held");
  assert.equal((await f.recovery.runOnce("absence")).kind, "resolved");
  assert.deepEqual(f.state.calls,
    ["prove cashout absence", "prove cashout absence", "clear"]);
});

test("a completed proof halt moves to another pending family without opening admission", async () => {
  const nextFamily = fixture("signed", {
    halt: "V4 sponsor cashout absence proof in progress; pending cashout held" });
  assert.deepEqual(await nextFamily.recovery.runOnce("receipt"), {
    kind: "resolved", family: "close", key: "close-1",
    outcome: "finalized_success" });
  assert.deepEqual(nextFamily.state.calls, ["retry saved bytes", "clear"]);
});

test("a new manual halt cannot be replaced by an absence proof", async () => {
  const manual = fixture("signed", { retryError: true,
    retryHalt: "provider disagreement requires manual review" });
  await assert.rejects(manual.recovery.runOnce("receipt"),
    /halt changed during receipt review/);
  assert.deepEqual(manual.state.calls, ["retry saved bytes"]);
  assert.equal(manual.state.halt, "provider disagreement requires manual review");
});

test("unbound restart routes signed receipts and expired unknowns to separate workers", async () => {
  const signed = fixture("signed", { unbound: true });
  assert.deepEqual(await signed.recovery.runOnce("receipt"), {
    kind: "resolved", family: "placement", key: "close-1",
    outcome: "finalized_success" });
  assert.deepEqual(signed.state.calls, ["retry unbound saved bytes", "clear"]);
  const expired = fixture("signed", { unbound: true, retryError: true });
  assert.deepEqual(await expired.recovery.runOnce("receipt"), {
    kind: "resolved", family: "placement", key: "close-1",
    outcome: "proven_absent" });
  assert.deepEqual(expired.state.calls,
    ["retry unbound saved bytes", "prove unbound absence", "clear"]);
});

test("unsigned unbound restart waits for expiry and archival absence", async () => {
  const f = fixture("reserved_unsigned", { unbound: true, height: 400 });
  assert.equal((await f.recovery.runOnce("receipt")).kind, "needs_absence");
  assert.equal((await f.recovery.runOnce("absence")).kind, "needs_absence");
  assert.equal(f.state.pending.length, 1);
  assert.deepEqual(f.state.calls, []);
  const ready = fixture("reserved_unsigned", { unbound: true });
  assert.equal((await ready.recovery.runOnce("absence")).kind, "resolved");
  assert.deepEqual(ready.state.calls, ["prove unbound absence", "clear"]);
});
