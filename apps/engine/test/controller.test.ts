import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
import { crashPointBps } from "../../../packages/fairness/src/index.ts";
import type { ChainBet, ChainGateway, ChainRound, ChainVault } from "../src/chain.ts";
import { EngineController, DEFAULT_SETTINGS as PRODUCTION_SETTINGS,
  type MixedV4SettlementRuntime } from "../src/controller.ts";
import { EngineStore } from "../src/store.ts";

// Legacy timing tests exercise the state machine without waiting for the
// production empty-flight cooldown; dedicated budget tests below cover it.
const DEFAULT_SETTINGS = { ...PRODUCTION_SETTINGS, emptyRoundPauseMs: 0 };

class FakeChain implements ChainGateway {
  slot = 100n;
  vaultReadCalls = 0;
  failVaultRead: Error | null = null;
  nextRoundEarliestSlot = 100n;
  exitGuardPresent = true;
  rounds = new Map<string, ChainRound>();
  finalizedRounds = new Map<string, ChainRound | null>();
  roundReadMinimums: Array<string | undefined> = [];
  pending = new Map<string, ChainBet[]>();
  scanCalls = 0;
  scannedRoundIds: string[] = [];
  scanMinimums: Array<string | undefined> = [];
  failScan: Error | null = null;
  guardMinContextSlot: string | undefined;
  failCapture: Error | null = null;
  missingSlotHash = false;
  failReveal = false;
  captureCalls = 0;
  cancelCalls = 0;
  vault: ChainVault;
  constructor(commitment: string) {
    this.vault = {
      address: "vault-pda", nextSeedCommitment: commitment, nextRoundId: "0", activeRoundId: null,
      vaultLamports: "100000000000", shareSupply: "100000000000", totalBetLamports: "0", stakerNavLamports: "90000000000",
      operatorBondLamports: "10000000000", slot: "100", chainRequiresRotation: false,
    };
  }
  async readVault() {
    this.vaultReadCalls++;
    if (this.failVaultRead) throw this.failVaultRead;
    return { ...this.vault, slot: this.slot.toString() };
  }
  async readExitGuard(minContextSlot?: string) {
    this.guardMinContextSlot = minContextSlot;
    return this.exitGuardPresent ? { address: "exit-guard-pda", nextRoundEarliestSlot: this.nextRoundEarliestSlot.toString() } : null;
  }
  async readRound(id: string, commitment: "confirmed" | "finalized" = "confirmed", minContextSlot?: string) {
    if (commitment === "finalized" && this.finalizedRounds.has(id)) return this.finalizedRounds.get(id) ?? null;
    if (commitment === "confirmed") this.roundReadMinimums.push(minContextSlot);
    const round = this.rounds.get(id);
    return round ? { ...round, contextSlot: commitment === "confirmed" ? this.slot.toString() : undefined } : null;
  }
  async openRound(id: string, startSlot: string, duration: number) {
    assert.equal(this.vault.activeRoundId, null);
    assert.ok(this.slot >= this.nextRoundEarliestSlot, "ExitGuard cooldown must pass before opening");
    const round: ChainRound = {
      address: `round-${id}`, id, commitment: this.vault.nextSeedCommitment, startSlot,
      endSlot: (BigInt(startSlot) + BigInt(duration)).toString(), status: "open", entropySlotHash: null,
      seedHex: null, crashMultiplierBps: null, totalStakes: "0", outstandingBets: "0",
    };
    this.rounds.set(id, round);
    this.vault.activeRoundId = id;
    this.vault.nextRoundId = (BigInt(id) + 1n).toString();
    return "open-signature";
  }
  async captureEntropy(id: string) {
    this.captureCalls++;
    assert.ok(this.slot > BigInt(this.rounds.get(id)!.endSlot) + 1n, "entropy must remain unavailable through the cashout window");
    assert.ok(this.slot <= BigInt(this.rounds.get(id)!.endSlot) + 451n, "entropy capture must stay inside the on-chain window");
    if (this.missingSlotHash) throw new Error('transaction failed on-chain: {"InstructionError":[0,{"Custom":6030}]}');
    if (this.failCapture) throw this.failCapture;
    this.rounds.get(id)!.entropySlotHash = "0b".repeat(32);
    return "entropy-signature";
  }
  async revealRound(id: string, seed: Uint8Array) {
    if (this.failReveal) throw new Error("simulated reveal failure");
    const round = this.rounds.get(id)!;
    round.status = "revealed";
    round.seedHex = Buffer.from(seed).toString("hex");
    round.crashMultiplierBps = await crashPointBps(seed, round.entropySlotHash!, id);
    this.vault.activeRoundId = null;
    this.vault.nextSeedCommitment = round.seedHex;
    return "reveal-signature";
  }
  async expireRound(id: string) {
    this.cancelCalls++;
    assert.ok(this.slot > BigInt(this.rounds.get(id)!.endSlot) + 611n, "cancellation must follow capture and reveal windows");
    this.rounds.get(id)!.status = "cancelled";
    this.vault.activeRoundId = null;
    this.vault.chainRequiresRotation = true;
    return "cancel-signature";
  }
  addPendingBet(id: string) {
    const bet = { address: `bet-${id}`, roundId: id, player: "player", nonce: "1" };
    this.pending.set(id, [bet]);
    this.rounds.get(id)!.outstandingBets = "1";
    this.rounds.get(id)!.totalStakes = "10000000";
  }
  async listUnsettledBets(id: string, limit: number, minContextSlot?: string) {
    this.scanCalls++;
    this.scannedRoundIds.push(id);
    this.scanMinimums.push(minContextSlot);
    if (this.failScan) throw this.failScan;
    return (this.pending.get(id) ?? []).slice(0, limit);
  }
  async settleBet(id: string, _player?: string, _nonce?: string) {
    this.pending.set(id, []);
    this.rounds.get(id)!.outstandingBets = "0";
    this.nextRoundEarliestSlot = this.slot + 50n;
    return "settle-signature";
  }
  async refundBet(id: string, _player?: string, _nonce?: string) { return this.settleBet(id, _player, _nonce); }
  async settleBets(id: string, _bets?: ChainBet[]) { return this.settleBet(id); }
  async refundBets(id: string, _bets?: ChainBet[]) { return this.refundBet(id); }
}

test("V4 round opening requires the four-generation scan preflight", async () => {
  const store = new EngineStore(":memory:", randomBytes(32));
  try {
    const chain = new FakeChain(store.provisionChain(2).anchor);
    const checked: Array<[string, string]> = [];
    const mixed: MixedV4SettlementRuntime = {
      async assertUnopenedRoundScans(id, minimum) {
        checked.push([id, minimum]);
        throw new Error("provider rejected PlayBetV4 scan");
      },
      async runOnce() { throw new Error("settlement should not start"); },
    };
    const controller = new EngineController(store, chain, DEFAULT_SETTINGS, mixed);
    await controller.poll();
    assert.deepEqual(checked, [["0", "100"]]);
    assert.equal(chain.rounds.size, 0);
    assert.equal(chain.scanCalls, 0, "the V2-only scanner must not stand in for V4 preflight");
    assert.match(controller.snapshot().error ?? "", /settlement account scans are unavailable/);
  } finally { store.close(); }
});

test("V4 settlement retains a zero-count round until its journal is reconciled", async () => {
  const store = new EngineStore(":memory:", randomBytes(32));
  try {
    const chain = new FakeChain(store.provisionChain(2).anchor);
    const calls: Array<[string, string | undefined]> = [];
    const results: Array<Awaited<ReturnType<MixedV4SettlementRuntime["runOnce"]>>> = [
      { kind: "pending", roundId: "0", signature: "pending-signature" },
      { kind: "finalized_success", roundId: "0", signature: "pending-signature" },
      { kind: "empty", roundId: "0" },
    ];
    const mixed: MixedV4SettlementRuntime = {
      async assertUnopenedRoundScans() {},
      async runOnce(id, minimum) {
        calls.push([id, minimum]);
        return results.shift() ?? { kind: "empty", roundId: id };
      },
    };
    const controller = new EngineController(store, chain, DEFAULT_SETTINGS, mixed);
    await controller.poll();
    chain.slot = 252n;
    await controller.poll();
    assert.equal(store.getRound("0")?.phase, "revealed");
    // Confirmed Round zero does not prove a persisted signature finalized.
    assert.equal(chain.rounds.get("0")?.outstandingBets, "0");
    await controller.pollSettlement();
    assert.equal(store.getRound("0")?.settlementComplete, false);
    await controller.pollSettlement();
    assert.equal(store.getRound("0")?.settlementComplete, false);
    await controller.pollSettlement();
    assert.equal(store.getRound("0")?.settlementComplete, true);
    assert.deepEqual(calls, [["0", "252"], ["0", "252"], ["0", "252"]]);
    assert.equal(chain.scanCalls, 0, "the V2-only settlement path must remain unused");
  } finally { store.close(); }
});

test("V4 settlement retries a transient provider timeout without an operator restart", async () => {
  const store = new EngineStore(":memory:", randomBytes(32));
  try {
    const chain = new FakeChain(store.provisionChain(2).anchor);
    let attempts = 0;
    const mixed: MixedV4SettlementRuntime = {
      async assertUnopenedRoundScans() {},
      async runOnce(id) {
        attempts++;
        if (attempts === 1) throw new Error("simulated provider timeout");
        return { kind: "empty" as const, roundId: id };
      },
    };
    const controller = new EngineController(store, chain, DEFAULT_SETTINGS, mixed);
    await controller.poll();
    chain.slot = 252n;
    await controller.poll();
    assert.equal(store.getRound("0")?.phase, "revealed");
    await controller.pollSettlement();
    assert.equal(store.getRound("0")?.settlementComplete, false);
    assert.equal(controller.snapshot().status, "degraded");
    await controller.pollSettlement();
    assert.equal(store.getRound("0")?.settlementComplete, true);
    assert.equal(attempts, 2);
    await controller.poll();
    assert.equal(controller.snapshot().status, "ok");
  } finally { store.close(); }
});

test("V4 finalized settlement failure does not advance the round", async () => {
  const store = new EngineStore(":memory:", randomBytes(32));
  try {
    const chain = new FakeChain(store.provisionChain(2).anchor);
    const mixed: MixedV4SettlementRuntime = {
      async assertUnopenedRoundScans() {},
      async runOnce(id) { return { kind: "finalized_failure" as const,
        roundId: id, signature: "failed-signature" }; },
    };
    const controller = new EngineController(store, chain, DEFAULT_SETTINGS, mixed);
    await controller.poll();
    chain.slot = 252n;
    await controller.poll();
    await controller.pollSettlement();
    assert.equal(store.getRound("0")?.settlementComplete, false);
    assert.equal(controller.snapshot().status, "degraded");
    await controller.poll();
    assert.equal(store.getRound("1"), null);
  } finally { store.close(); }
});

test("idle rotation backs off RPC reads while a prepared round always bypasses the gate", async () => {
  const store = new EngineStore(":memory:", randomBytes(32));
  try {
    const { anchor } = store.provisionChain(2);
    const chain = new FakeChain(anchor);
    const controller = new EngineController(store, chain, { ...DEFAULT_SETTINGS, interRoundPauseMs: 0 });
    chain.vault.chainRequiresRotation = true;
    await controller.poll();
    await controller.poll();
    assert.equal(chain.vaultReadCalls, 1, "rotation wait must not hammer public RPC");
    assert.match(controller.snapshot().error ?? "", /rotation/);

    // A local prepared round can require urgent confirmation, so it must
    // never inherit a backoff set while the engine was idle.
    chain.vault.chainRequiresRotation = false;
    store.reserveRound("0", anchor);
    await controller.poll();
    assert.equal(chain.vaultReadCalls, 2);
    assert.equal(store.getRound("0")?.phase, "betting");
    chain.slot = 252n;
    await controller.poll();
    assert.equal(store.getRound("0")?.phase, "revealed", "entropy capture and reveal keep their normal cadence");
  } finally { store.close(); }
});

test("an idle 429 read backs off, and preparing a round resumes immediately", async () => {
  const store = new EngineStore(":memory:", randomBytes(32));
  try {
    const { anchor } = store.provisionChain(2);
    const chain = new FakeChain(anchor);
    const controller = new EngineController(store, chain, { ...DEFAULT_SETTINGS, interRoundPauseMs: 0 });
    chain.failVaultRead = new Error("429 Connection rate limits exceeded request id 1");
    await controller.poll();
    chain.failVaultRead = new Error("429 Connection rate limits exceeded request id 2");
    await controller.poll();
    assert.equal(chain.vaultReadCalls, 1);
    chain.failVaultRead = null;
    store.reserveRound("0", anchor);
    await controller.poll();
    assert.equal(chain.vaultReadCalls, 2);
    assert.equal(store.getRound("0")?.phase, "betting");
  } finally { store.close(); }
});

test("round reconciliation and bet scans use the confirmed account context", async () => {
  const store = new EngineStore(":memory:", randomBytes(32));
  try {
    const chain = new FakeChain(store.provisionChain(2).anchor);
    const controller = new EngineController(store, chain);
    await controller.poll();
    assert.ok(chain.roundReadMinimums.length > 0);
    assert.ok(chain.roundReadMinimums.every((slot) => slot === "100"));
    assert.deepEqual(chain.scanMinimums, ["100"], "opening preflight must follow the vault read");

    chain.slot = 252n;
    await controller.poll();
    chain.addPendingBet("0");
    await controller.pollSettlement();
    assert.equal(chain.scanMinimums.at(-1), "252", "settlement scan must follow the closed Round read");
  } finally { store.close(); }
});

test("a frozen confirmed vault slot halts round mutations until context advances", async () => {
  const store = new EngineStore(":memory:", randomBytes(32));
  try {
    const chain = new FakeChain(store.provisionChain(2).anchor);
    const controller = new EngineController(store, chain);
    await controller.poll();
    chain.slot = 252n;
    chain.failCapture = new Error("simulated transport timeout");
    await controller.poll();
    assert.equal(chain.captureCalls, 1);
    assert.equal(store.getRound("0")?.phase, "settling");
    chain.failCapture = null;
    Object.assign(controller, { lastVaultAt: performance.now() - 10_001 });
    await controller.poll();
    assert.equal(controller.snapshot().status, "degraded");
    assert.equal(store.getRound("0")?.phase, "settling");
    assert.equal(chain.captureCalls, 1, "a frozen context must not trigger another capture");

    chain.slot = 253n;
    await controller.poll();
    assert.equal(store.getRound("0")?.phase, "revealed");
    assert.equal(controller.snapshot().status, "ok");
  } finally { store.close(); }
});

test("planned idle backoff keeps the cooldown reason visible without hiding real stale RPC", () => {
  const store = new EngineStore(":memory:", randomBytes(32));
  try {
    const chain = new FakeChain(store.provisionChain(2).anchor);
    const controller = new EngineController(store, chain);
    const now = 20_000;
    Object.assign(controller, {
      status: "degraded",
      lastVaultAt: now - 10_001,
      idlePollNotBefore: now + 2_000,
      lastError: "new rounds are cooling down after an empty flight",
    });
    assert.equal(controller.snapshot(now).error,
      "new rounds are cooling down after an empty flight");
    assert.equal(controller.snapshot(now + 2_001).error,
      "new rounds are cooling down after an empty flight");
    assert.equal(controller.snapshot(now + 12_001).error,
      "confirmed RPC state is stale");
    Object.assign(controller, {
      idlePollNotBefore: now + 2_000,
      lastError: "RPC unavailable",
    });
    assert.equal(controller.snapshot(now).error,
      "confirmed RPC state is stale");
  } finally { store.close(); }
});

test("round opens, captures future-slot entropy, reveals a verified proof, then links next commitment", async () => {
  const store = new EngineStore(":memory:", randomBytes(32));
  try {
    const { anchor } = store.provisionChain(3);
    const chain = new FakeChain(anchor);
    const events: Array<{ type: string; data: unknown }> = [];
    const controller = new EngineController(store, chain, { ...DEFAULT_SETTINGS, leadSlots: 50, durationSlots: 100, interRoundPauseMs: 0 });
    controller.setBroadcaster((type, data) => events.push({ type, data }));
    await controller.poll();
    assert.equal(store.getRound("0")?.phase, "betting");
    assert.equal(chain.guardMinContextSlot, "100", "guard read must be at least as fresh as the vault account");
    assert.equal(controller.snapshot().round?.serverSeed, null);
    chain.slot = 151n;
    await controller.poll();
    assert.equal(store.getRound("0")?.phase, "live");
    assert.equal(store.getRound("0")?.entropySlotHash, null);
    chain.slot = 251n;
    await controller.poll();
    assert.equal(store.getRound("0")?.phase, "settling");
    assert.equal(store.getRound("0")?.entropySlotHash, null);
    assert.equal(controller.snapshot().round?.serverSeed, null);
    chain.slot = 252n;
    await controller.poll();
    assert.equal(store.getRound("0")?.phase, "revealed");
    assert.equal(store.getRound("0")?.entropySlotHash, "0b".repeat(32));
    chain.addPendingBet("0");
    const first = store.getRound("0")!;
    assert.equal(first.phase, "revealed");
    assert.equal(first.crashMultiplierBps, await crashPointBps(first.seedHex!, first.entropySlotHash!, "0"));
    assert.ok(events.some((event) => event.type === "reveal"));
    await controller.poll();
    assert.equal(store.getRound("1"), null, "new round waits for all prior bet settlements");
    assert.equal(controller.snapshot().status, "ok", "expected settlement backlog does not degrade service");
    await controller.pollSettlement();
    assert.equal(chain.rounds.get("0")?.outstandingBets, "0");
    await controller.pollSettlement();
    assert.equal(store.getRound("0")?.settlementComplete, true);
    await controller.poll();
    assert.equal(store.getRound("1"), null, "ExitGuard cooldown keeps the engine idle");
    assert.equal(controller.snapshot().nextRoundEarliestSlot, "302");
    assert.equal(controller.snapshot().status, "ok", "cooldown is an expected ready state");
    chain.slot = 302n;
    await controller.poll();
    assert.equal(store.getRound("1")?.commitment, first.seedHex);
    assert.equal(controller.snapshot().status, "ok");
  } finally {
    store.close();
  }
});

test("optional no-viewer pause delays only the next round, then resumes when a viewer arrives", async () => {
  const store = new EngineStore(":memory:", randomBytes(32));
  try {
    const chain = new FakeChain(store.provisionChain(3).anchor);
    const controller = new EngineController(store, chain, {
      ...DEFAULT_SETTINGS, interRoundPauseMs: 0, noViewerInterRoundPauseMs: 60_000,
    });
    let viewers = 0;
    controller.setViewerCountProvider(() => viewers);

    await controller.poll();
    assert.equal(store.getRound("0")?.phase, "betting", "the first round has no preceding inter-round gap");
    chain.addPendingBet("0");
    chain.slot = 252n;
    await controller.poll();
    assert.equal(store.getRound("0")?.phase, "revealed", "no viewers cannot delay a live round's reveal");
    await controller.pollSettlement();
    assert.equal(chain.rounds.get("0")?.outstandingBets, "0", "settlement runs independently of viewers");
    await controller.pollSettlement();
    assert.equal(store.getRound("0")?.settlementComplete, true);

    chain.slot = 302n;
    await controller.poll();
    assert.equal(store.getRound("1"), null, "the longer gap prevents a new empty round after cooldown");
    viewers = 1;
    await controller.poll();
    assert.equal(store.getRound("1")?.phase, "betting", "a viewer restores the normal pause immediately");
  } finally { store.close(); }
});

test("the no-viewer pause is opt-in and cannot be shorter than the normal pause", async () => {
  const store = new EngineStore(":memory:", randomBytes(32));
  try {
    const chain = new FakeChain(store.provisionChain(3).anchor);
    assert.throws(() => new EngineController(store, chain, {
      ...DEFAULT_SETTINGS, noViewerInterRoundPauseMs: DEFAULT_SETTINGS.interRoundPauseMs - 1,
    }), /outside protocol bounds/);
    assert.throws(() => new EngineController(store, chain, {
      ...DEFAULT_SETTINGS, noViewerInterRoundPauseMs: 3_600_001,
    }), /outside protocol bounds/);

    const controller = new EngineController(store, chain, { ...DEFAULT_SETTINGS, interRoundPauseMs: 0 });
    await controller.poll();
    chain.slot = 252n;
    await controller.poll();
    await controller.pollSettlement();
    chain.slot = 302n;
    await controller.poll();
    assert.equal(store.getRound("1")?.phase, "betting", "unset idle pause keeps the existing schedule at zero viewers");
  } finally { store.close(); }
});

test("optional viewer gate holds initial and successor opens without delaying an active round or settlement", async () => {
  const store = new EngineStore(":memory:", randomBytes(32));
  try {
    const chain = new FakeChain(store.provisionChain(3).anchor);
    const controller = new EngineController(store, chain, {
      ...DEFAULT_SETTINGS, interRoundPauseMs: 0, noViewerInterRoundPauseMs: 60_000,
      requireViewerToOpenRound: true,
    });
    let viewers = 0;
    controller.setViewerCountProvider(() => viewers);
    await controller.poll();
    assert.equal(store.getRound("0"), null, "initial empty round does not consume operator rent");

    viewers = 1;
    await controller.poll();
    assert.equal(store.getRound("0")?.phase, "betting", "the first viewer wakes the initial round");
    chain.addPendingBet("0");
    viewers = 0;
    chain.slot = 252n;
    await controller.poll();
    assert.equal(store.getRound("0")?.phase, "revealed", "disconnect cannot delay reveal");
    await controller.pollSettlement();
    await controller.pollSettlement();
    assert.equal(store.getRound("0")?.settlementComplete, true, "disconnect cannot delay settlement");
    chain.slot = 302n;
    await controller.poll();
    assert.equal(store.getRound("1"), null, "no-viewer gate blocks another empty round after cooldown");
    viewers = 1;
    await controller.poll();
    assert.equal(store.getRound("1")?.phase, "betting", "a new viewer restores the normal gap");
  } finally { store.close(); }
});

test("a prepared round is completed even when the viewer gate is enabled and no viewer remains", async () => {
  const store = new EngineStore(":memory:", randomBytes(32));
  try {
    const { anchor } = store.provisionChain(2);
    store.reserveRound("0", anchor);
    const chain = new FakeChain(anchor);
    const controller = new EngineController(store, chain, {
      ...DEFAULT_SETTINGS, requireViewerToOpenRound: true,
    });
    controller.setViewerCountProvider(() => 0);
    await controller.poll();
    assert.equal(store.getRound("0")?.phase, "betting", "a previously reserved seed still opens safely");
  } finally { store.close(); }
});

test("a connected spectator cannot immediately fund another empty Round account", async () => {
  const store = new EngineStore(":memory:", randomBytes(32));
  try {
    const chain = new FakeChain(store.provisionChain(3).anchor);
    const controller = new EngineController(store, chain, {
      ...PRODUCTION_SETTINGS, interRoundPauseMs: 0, emptyRoundPauseMs: 60_000,
      maxRoundOpensPer24h: 3, requireViewerToOpenRound: true,
    });
    controller.setViewerCountProvider(() => 1);
    await controller.poll();
    chain.slot = 252n;
    await controller.poll();
    await controller.pollSettlement();
    chain.slot = 302n;
    await controller.poll();
    assert.equal(store.getRound("1"), null);
    assert.equal(store.countOpenedRoundsSince(Date.now() - 86_400_000), 1);
    assert.match(controller.snapshot().error || "", /cooling down after an empty flight/);

    // The cooldown is derived from persisted round state, not the viewer's
    // current socket or an in-memory timestamp that a restart would clear.
    const restarted = new EngineController(store, chain, {
      ...PRODUCTION_SETTINGS, interRoundPauseMs: 0, emptyRoundPauseMs: 60_000,
      maxRoundOpensPer24h: 3, requireViewerToOpenRound: true,
    });
    restarted.setViewerCountProvider(() => 1);
    await restarted.poll();
    assert.equal(store.getRound("1"), null);
    store.db.prepare("UPDATE rounds SET revealed_at = ? WHERE id = '0'").run(Date.now() - 60_001);
    // The idle RPC backoff is intentional; clear only the test clock gate.
    Object.assign(restarted, { idlePollNotBefore: 0 });
    await restarted.poll();
    assert.equal(store.getRound("1")?.phase, "betting");
  } finally { store.close(); }
});

test("rolling round budget blocks new opens without delaying reveal or settlement", async () => {
  const store = new EngineStore(":memory:", randomBytes(32));
  try {
    const chain = new FakeChain(store.provisionChain(3).anchor);
    const controller = new EngineController(store, chain, {
      ...PRODUCTION_SETTINGS, interRoundPauseMs: 0, emptyRoundPauseMs: 0,
      maxRoundOpensPer24h: 1,
    });
    await controller.poll();
    chain.addPendingBet("0");
    chain.slot = 252n;
    await controller.poll();
    assert.equal(store.getRound("0")?.phase, "revealed");
    await controller.pollSettlement();
    await controller.pollSettlement();
    assert.equal(store.getRound("0")?.settlementComplete, true);
    // Reservation time must not determine the spend window. Even if this
    // prepared seed was created before the window, its open would spend now.
    store.reserveRound("1", chain.vault.nextSeedCommitment);
    store.db.prepare("UPDATE rounds SET created_at = ? WHERE id IN ('0','1')").run(Date.now() - 90_000_000);
    assert.equal(store.countOpenedRoundsSince(Date.now() - 86_400_000), 1);
    chain.slot = 302n;
    await controller.poll();
    assert.equal(store.getRound("1")?.phase, "prepared");
    assert.match(controller.snapshot().error || "", /budget reached/);
    assert.equal(chain.rounds.get("0")?.outstandingBets, "0");
  } finally { store.close(); }
});

test("per-run opening bound stops new sends while reveal and settlement finish", async () => {
  const store = new EngineStore(":memory:", randomBytes(32));
  try {
    const chain = new FakeChain(store.provisionChain(3).anchor);
    const controller = new EngineController(store, chain, {
      ...DEFAULT_SETTINGS, interRoundPauseMs: 0, maxRoundOpenAttemptsPerRun: 1,
    });
    await controller.poll();
    chain.addPendingBet("0");
    chain.slot = 252n;
    await controller.poll();
    assert.equal(store.getRound("0")?.phase, "revealed");
    await controller.pollSettlement();
    await controller.pollSettlement();
    assert.equal(store.getRound("0")?.settlementComplete, true);
    chain.slot = 302n;
    await controller.poll();
    assert.equal(chain.rounds.size, 1);
    assert.equal(store.getRound("1"), null, "exhaustion cannot reserve another seed");
    assert.equal(controller.snapshot().error, "round opening attempt budget reached for this engine run");
    assert.equal(chain.rounds.get("0")?.outstandingBets, "0");
  } finally { store.close(); }
});

test("a lost open acknowledgement consumes the bound but an observed open still recovers", async () => {
  const store = new EngineStore(":memory:", randomBytes(32));
  try {
    const chain = new FakeChain(store.provisionChain(2).anchor);
    let calls = 0;
    const original = chain.openRound.bind(chain);
    chain.openRound = async (...args) => {
      calls++;
      await original(...args);
      throw new Error("open acknowledgement lost");
    };
    const controller = new EngineController(store, chain, {
      ...DEFAULT_SETTINGS, interRoundPauseMs: 0, maxRoundOpenAttemptsPerRun: 1,
    });
    await controller.poll();
    assert.equal(store.getRound("0")?.phase, "prepared");
    await controller.poll();
    assert.equal(store.getRound("0")?.phase, "betting");
    assert.equal(calls, 1, "an observed open needs no replacement send");
    chain.slot = 252n;
    await controller.poll();
    assert.equal(store.getRound("0")?.phase, "revealed");
  } finally { store.close(); }
});

test("an unobserved failed open cannot obtain another send from an exhausted run", async () => {
  const store = new EngineStore(":memory:", randomBytes(32));
  try {
    const chain = new FakeChain(store.provisionChain(2).anchor);
    let calls = 0;
    chain.openRound = async () => { calls++; throw new Error("open result unknown"); };
    const controller = new EngineController(store, chain, {
      ...DEFAULT_SETTINGS, maxRoundOpenAttemptsPerRun: 1,
    });
    await controller.poll();
    await controller.poll();
    assert.equal(calls, 1);
    assert.equal(store.getRound("0")?.phase, "prepared");
    assert.equal(controller.snapshot().error, "round opening attempt budget reached for this engine run");
  } finally { store.close(); }
});

test("per-run opening bound rejects invalid limits", () => {
  const store = new EngineStore(":memory:", randomBytes(32));
  try {
    const chain = new FakeChain(store.provisionChain(2).anchor);
    for (const limit of [0, -1, 1.5, NaN, 100_001]) {
      assert.throws(() => new EngineController(store, chain, {
        ...DEFAULT_SETTINGS, maxRoundOpenAttemptsPerRun: limit,
      }), /outside protocol bounds/);
    }
  } finally { store.close(); }
});

test("missing ExitGuard fails closed before reserving a seed", async () => {
  const store = new EngineStore(":memory:", randomBytes(32));
  try {
    const chain = new FakeChain(store.provisionChain(2).anchor);
    chain.exitGuardPresent = false;
    const controller = new EngineController(store, chain);
    await controller.poll();
    assert.equal(store.getRound("0"), null);
    assert.equal(controller.snapshot().status, "degraded");
    assert.match(controller.snapshot().error ?? "", /exit guard/);
  } finally {
    store.close();
  }
});

test("a rejected bet scan blocks fresh and prepared rounds but does not interrupt an opened round", async () => {
  const store = new EngineStore(":memory:", randomBytes(32));
  try {
    const { anchor } = store.provisionChain(2);
    const chain = new FakeChain(anchor);
    chain.failScan = new Error("400 method unavailable on plan at https://rpc.example/v2/PRIVATE_TOKEN");
    const controller = new EngineController(store, chain, { ...DEFAULT_SETTINGS, interRoundPauseMs: 0 });

    await controller.poll();
    assert.equal(chain.scanCalls, 1);
    assert.deepEqual(chain.scannedRoundIds, ["0"]);
    assert.equal(store.getRound("0"), null, "a failed scan must not consume or reserve a seed");
    assert.equal(chain.rounds.has("0"), false, "a failed scan must not create a bettable round");
    assert.equal(controller.snapshot().status, "degraded");
    assert.match(controller.snapshot().error ?? "", /settlement account scans are unavailable/);
    assert.doesNotMatch(controller.snapshot().error ?? "", /PRIVATE_TOKEN|rpc\.example/);
    await controller.poll();
    assert.equal(chain.scanCalls, 1, "an idle plan rejection must back off instead of scanning every poll");

    // A prepared record can survive a process restart; it still cannot open
    // until this RPC passes the same preflight.
    store.reserveRound("0", anchor);
    await controller.poll();
    assert.equal(store.getRound("0")?.phase, "prepared");
    assert.equal(chain.rounds.has("0"), false);
    assert.equal(chain.scanCalls, 1, "the prepared path honors the bounded scan retry delay");

    chain.failScan = null;
    const recovered = new EngineController(store, chain, { ...DEFAULT_SETTINGS, interRoundPauseMs: 0 });
    await recovered.poll();
    assert.equal(chain.scanCalls, 2, "a recovered prepared round passes one scan before opening");
    assert.equal(store.getRound("0")?.phase, "betting");
    chain.failScan = new Error("scan rejected again");
    chain.slot = 151n;
    await recovered.poll();
    assert.equal(store.getRound("0")?.phase, "live", "an already-open round must reconcile without a new preflight");
    assert.equal(chain.scanCalls, 2);
  } finally { store.close(); }
});

test("a transient entropy RPC timeout after the old deadline can still recover the round", async () => {
  const store = new EngineStore(":memory:", randomBytes(32));
  try {
    const chain = new FakeChain(store.provisionChain(2).anchor);
    const controller = new EngineController(store, chain);
    await controller.poll();
    chain.slot = 327n; // end + 77, when the old controller would have cancelled.
    chain.failCapture = new Error("simulated RPC timeout");
    await controller.poll();
    assert.equal(store.getRound("0")?.phase, "settling");
    assert.equal(chain.cancelCalls, 0);
    assert.equal(chain.rounds.get("0")?.status, "open");
    chain.failCapture = null;
    chain.slot = 328n;
    await controller.poll();
    assert.equal(store.getRound("0")?.phase, "revealed");
    assert.equal(chain.cancelCalls, 0);
    assert.equal(controller.snapshot().status, "ok");
  } finally {
    store.close();
  }
});

test("missing target hash backs off failed captures but retries the final valid slot", async () => {
  const store = new EngineStore(":memory:", randomBytes(32));
  try {
    const chain = new FakeChain(store.provisionChain(2).anchor);
    const controller = new EngineController(store, chain);
    await controller.poll();
    chain.missingSlotHash = true;
    chain.slot = 252n;
    await controller.poll();
    assert.equal(chain.captureCalls, 1);
    await controller.poll();
    chain.slot = 291n;
    await controller.poll();
    assert.equal(chain.captureCalls, 1, "missing target cannot trigger a failed transaction every poll");
    chain.slot = 292n;
    await controller.poll();
    assert.equal(chain.captureCalls, 2, "a fork change can be retried after 40 slots");
    chain.slot = 700n;
    await controller.poll();
    assert.equal(chain.captureCalls, 3);
    chain.missingSlotHash = false;
    chain.slot = 701n; // end + 451, the final valid capture slot.
    await controller.poll();
    assert.equal(chain.captureCalls, 4);
    assert.equal(store.getRound("0")?.phase, "revealed");
    assert.equal(chain.cancelCalls, 0);
  } finally {
    store.close();
  }
});

test("captured entropy keeps retrying reveal beyond the cancellation deadline", async () => {
  const store = new EngineStore(":memory:", randomBytes(32));
  try {
    const chain = new FakeChain(store.provisionChain(3).anchor);
    const controller = new EngineController(store, chain);
    await controller.poll();
    chain.slot = 151n;
    await controller.poll();
    chain.failReveal = true;
    chain.slot = 252n;
    await controller.poll();
    assert.equal(store.getRound("0")?.phase, "settling");
    chain.addPendingBet("0");
    chain.slot = 292n;
    await controller.poll();
    assert.equal(store.getRound("0")?.phase, "settling", "the old deadline cannot force a refund");
    chain.slot = 861n;
    await controller.poll();
    assert.equal(store.getRound("0")?.phase, "settling", "the reveal grace includes its final slot");
    chain.slot = 862n;
    await controller.poll();
    assert.equal(store.getRound("0")?.phase, "settling", "a transient reveal failure cannot make the engine slash itself");
    assert.equal(chain.cancelCalls, 0);
    assert.equal(controller.snapshot().status, "degraded");
    chain.failReveal = false;
    chain.slot = 863n;
    await controller.poll();
    assert.equal(store.getRound("0")?.phase, "revealed", "reveal remains valid while the on-chain round stays open");
    assert.equal(chain.cancelCalls, 0);
    await controller.pollSettlement();
    assert.equal(chain.rounds.get("0")?.outstandingBets, "0");
    assert.equal(controller.snapshot().status, "ok");
  } finally {
    store.close();
  }
});

test("an uncaptured hash expires before cancellation becomes permissionless", async () => {
  const store = new EngineStore(":memory:", randomBytes(32));
  try {
    const chain = new FakeChain(store.provisionChain(2).anchor);
    const controller = new EngineController(store, chain);
    await controller.poll();
    chain.missingSlotHash = true;
    chain.slot = 701n; // end + 451: the last valid attempt fails.
    await controller.poll();
    assert.equal(chain.captureCalls, 1);
    await controller.poll();
    assert.equal(chain.captureCalls, 1, "the last valid slot permits only one missing-hash attempt");
    chain.slot = 702n; // end + 452: one slot after the last valid capture.
    await controller.poll();
    assert.equal(store.getRound("0")?.phase, "settling");
    assert.equal(chain.captureCalls, 1, "the engine must not submit an already invalid capture");
    assert.equal(chain.cancelCalls, 0);
    assert.equal(controller.snapshot().status, "degraded");
    chain.slot = 861n;
    await controller.poll();
    assert.equal(chain.cancelCalls, 0);
    chain.slot = 862n;
    await controller.poll();
    assert.equal(store.getRound("0")?.phase, "refunded");
    assert.equal(chain.cancelCalls, 1);
  } finally {
    store.close();
  }
});

test("restart reconciles an on-chain reveal when local DB was still prepared", async () => {
  const store = new EngineStore(":memory:", randomBytes(32));
  try {
    const chain = new FakeChain(store.provisionChain(2).anchor);
    store.reserveRound("0", chain.vault.nextSeedCommitment);
    const seed = store.getSecretSeed("0");
    await chain.openRound("0", "150", 100);
    chain.rounds.get("0")!.entropySlotHash = "0b".repeat(32);
    await chain.revealRound("0", seed);
    seed.fill(0);
    chain.slot = 300n;
    const controller = new EngineController(store, chain);
    await controller.poll();
    assert.equal(store.getRound("0")?.phase, "revealed");
    assert.equal(controller.snapshot().status, "ok");
    assert.ok(chain.roundReadMinimums.length > 0);
    assert.ok(chain.roundReadMinimums.every((slot) => slot === "300"),
      "restart must compare the recovered round at or after the vault context");
  } finally {
    store.close();
  }
});

test("successor round waits for finalized reveal and halts on a confirmed rollback", async () => {
  const store = new EngineStore(":memory:", randomBytes(32));
  try {
    const chain = new FakeChain(store.provisionChain(3).anchor);
    const controller = new EngineController(store, chain, { ...DEFAULT_SETTINGS, interRoundPauseMs: 0 });
    await controller.poll();
    chain.slot = 252n;
    await controller.poll();
    assert.equal(store.getRound("0")?.phase, "revealed");
    await controller.pollSettlement();
    const revealed = chain.rounds.get("0")!;
    chain.finalizedRounds.set("0", {
      ...revealed, status: "open", entropySlotHash: null, seedHex: null, crashMultiplierBps: null,
    });
    chain.slot = 300n;
    await controller.poll();
    assert.equal(store.getRound("1"), null, "a merely confirmed reveal cannot authorize the next seed");
    assert.equal(controller.snapshot().status, "ok", "finalization lag is expected");
    chain.rounds.get("0")!.status = "open";
    await controller.poll();
    assert.equal(store.getRound("1"), null);
    assert.equal(controller.snapshot().status, "degraded", "confirmed rollback must stop round creation");
    chain.rounds.get("0")!.status = "revealed";
    chain.finalizedRounds.delete("0");
    await controller.poll();
    assert.equal(store.getRound("1")?.phase, "betting", "finalized matching reveal permits a successor");
  } finally { store.close(); }
});

test("a stalled RPC poll makes the scheduled quote and readiness stale", async () => {
  const store = new EngineStore(":memory:", randomBytes(32));
  try {
    const chain = new FakeChain(store.provisionChain(2).anchor);
    const controller = new EngineController(store, chain);
    await controller.poll();
    chain.slot = 151n;
    await controller.poll();
    assert.equal(controller.snapshot().status, "ok");
    assert.ok(controller.snapshot().multiplierBps);

    const stale = controller.snapshot(performance.now() + 10_001);
    assert.equal(stale.status, "degraded");
    assert.equal(stale.multiplierBps, null);
    assert.match(stale.error ?? "", /stale/);
  } finally {
    store.close();
  }
});

test("public status never includes a credentialed RPC error", async () => {
  const store = new EngineStore(":memory:", randomBytes(32));
  try {
    const chain = new FakeChain(store.provisionChain(2).anchor);
    chain.readVault = async () => { throw new Error("request failed at https://rpc.example/?api-key=PRIVATE_TOKEN"); };
    const controller = new EngineController(store, chain);
    await controller.poll();
    const snapshot = controller.snapshot();
    assert.equal(snapshot.status, "degraded");
    assert.doesNotMatch(snapshot.error ?? "", /PRIVATE_TOKEN|rpc\.example/);
  } finally {
    store.close();
  }
});

test("public status reports operator funding without exposing its address or balance", async () => {
  const store = new EngineStore(":memory:", randomBytes(32));
  try {
    const chain = new FakeChain(store.provisionChain(2).anchor);
    chain.openRound = async () => {
      throw new Error("Operator fee payer PRIVATE_ADDRESS needs at least 2625520 lamports to open a round; confirmed balance is 900000 lamports. Top up the operator wallet.");
    };
    const controller = new EngineController(store, chain);
    await controller.poll();
    const snapshot = controller.snapshot();
    assert.equal(snapshot.status, "degraded");
    assert.equal(snapshot.error, "operator fee payer needs SOL for round rent and transaction fees");
    assert.doesNotMatch(snapshot.error ?? "", /PRIVATE_ADDRESS|2625520|900000/);
  } finally {
    store.close();
  }
});

test("settlement worker re-scans after a wallet claims a bet before the batch", async () => {
  const store = new EngineStore(":memory:", randomBytes(32));
  try {
    const chain = new FakeChain(store.provisionChain(2).anchor);
    const controller = new EngineController(store, chain);
    await controller.poll();
    chain.slot = 252n;
    await controller.poll();
    assert.equal(store.getRound("0")?.phase, "revealed");
    chain.pending.set("0", [
      { address: "bet-1", roundId: "0", player: "player", nonce: "1" },
      { address: "bet-2", roundId: "0", player: "player", nonce: "2" },
    ]);
    chain.rounds.get("0")!.outstandingBets = "2";
    chain.settleBets = async () => {
      chain.pending.set("0", chain.pending.get("0")!.slice(1));
      chain.rounds.get("0")!.outstandingBets = "1";
      throw new Error("first bet was claimed by its wallet");
    };
    chain.settleBet = async (id, _player, nonce) => {
      assert.equal(nonce, "2", "retry must use the current unsettled account");
      chain.pending.set(id, []);
      chain.rounds.get(id)!.outstandingBets = "0";
      return "settle-signature";
    };

    await controller.pollSettlement();
    assert.equal(chain.rounds.get("0")?.outstandingBets, "0");
    assert.equal(controller.snapshot().status, "ok");
    await controller.pollSettlement();
    assert.equal(store.getRound("0")?.settlementComplete, true);
  } finally {
    store.close();
  }
});

test("settlement worker reuses one bounded account scan across batches", async () => {
  const store = new EngineStore(":memory:", randomBytes(32));
  try {
    const chain = new FakeChain(store.provisionChain(2).anchor);
    const controller = new EngineController(store, chain);
    await controller.poll();
    chain.scanCalls = 0;
    chain.slot = 252n;
    await controller.poll();
    const allBets = Array.from({ length: 8 }, (_, index) => ({
      address: `bet-${index}`, roundId: "0", player: "player", nonce: String(index),
    }));
    chain.pending.set("0", allBets);
    chain.rounds.get("0")!.outstandingBets = "8";
    chain.settleBets = async (id, bets) => {
      const processed = new Set(bets!.map((bet) => bet.address));
      const remaining = chain.pending.get(id)!.filter((bet) => !processed.has(bet.address));
      chain.pending.set(id, remaining);
      chain.rounds.get(id)!.outstandingBets = String(remaining.length);
      return "batch-signature";
    };

    await controller.pollSettlement();
    await controller.pollSettlement();
    assert.equal(chain.scanCalls, 1, "the worker should not re-fetch all Bet accounts for every batch");
    assert.equal(chain.rounds.get("0")?.outstandingBets, "0");
    await controller.pollSettlement();
    assert.equal(store.getRound("0")?.settlementComplete, true);
  } finally {
    store.close();
  }
});
