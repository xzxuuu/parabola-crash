import { multiplierAtSlot, verifyRoundProof } from "../../../packages/fairness/src/index.ts";
import type { ApiState, EngineSnapshot, PublicRound, VaultSnapshot } from "./api.ts";
import { publicRound } from "./api.ts";
import type { ChainBet, ChainGateway, ChainRound, ChainVault } from "./chain.ts";
import type { MixedV4SettlementResult } from "./mixed-v4-settlement-executor.ts";
import type { EngineStore, RoundRecord } from "./store.ts";

type Broadcast = (type: "round" | "tick" | "reveal" | "status", data: unknown) => void;

/** Optional reviewed V4 runtime boundary. The live V2 entry point does not
 * instantiate this path until the complete V4 cutover is approved. */
export interface MixedV4SettlementRuntime {
  assertUnopenedRoundScans(roundId: string, minContextSlot: string): Promise<void>;
  runOnce(roundId: string, minContextSlot?: string): Promise<MixedV4SettlementResult>;
}

export interface EngineSettings {
  leadSlots: number;
  durationSlots: number;
  pollMs: number;
  interRoundPauseMs: number;
  noViewerInterRoundPauseMs: number | null;
  requireViewerToOpenRound: boolean;
  /** Counts all confirmed opens, including rounds with wagers, in a rolling 24 hours. */
  maxRoundOpensPer24h: number;
  /** Optional rehearsal bound. Debited before each open send, including a lost acknowledgement. */
  maxRoundOpenAttemptsPerRun?: number;
  /** Limits spectator-driven empty rounds even while a viewer remains connected. */
  emptyRoundPauseMs: number;
}

export const DEFAULT_SETTINGS: EngineSettings = {
  leadSlots: 50,
  durationSlots: 100,
  pollMs: 400,
  interRoundPauseMs: 8_000,
  noViewerInterRoundPauseMs: null,
  requireViewerToOpenRound: false,
  maxRoundOpensPer24h: 48,
  emptyRoundPauseMs: 600_000,
};

const IDLE_RPC_BACKOFF_MS = 12_000;
const ENTROPY_CAPTURE_WINDOW_SLOTS = 450n;
const REVEAL_GRACE_SLOTS = 160n;
const MISSING_SLOT_HASH_RETRY_SLOTS = 40n;

class BetScanPreflightError extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super(`settlement account scan preflight failed: ${reason}`);
    this.reason = reason;
  }
}

function rpcRateLimited(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /\b429\b|rate limits? exceeded|too many requests/i.test(message);
}

function slotHashMissing(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  // The gateway reports the on-chain Anchor error as InstructionError Custom 6030.
  return /\bSlotHashMissing\b|Target slot hash is unavailable|"Custom"\s*:\s*6030\b/i.test(message);
}

function publicError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (error instanceof BetScanPreflightError) return "settlement account scans are unavailable; new rounds cannot open";
  if (/Operator fee payer .* needs at least \d+ lamports to open a round/.test(message)) {
    return "operator fee payer needs SOL for round rent and transaction fees";
  }
  if (/process round opening attempt budget reached/.test(message)) return "round opening attempt budget reached for this engine run";
  if (/round opening budget reached/.test(message)) return "round opening budget reached for the last 24 hours";
  if (/empty round cooldown/.test(message)) return "new rounds are cooling down after an empty flight";
  if (/seed-chain rotation|requires admin.*rotation/i.test(message)) return "vault requires admin seed-chain rotation";
  if (/vault is paused/i.test(message)) return "vault is paused";
  if (/needs staker liquidity and an operator bond/i.test(message)) return "vault needs liquidity and an operator bond";
  if (/seed chain exhausted/i.test(message)) return "seed chain exhausted; admin rotation required";
  if (/settlement worker must recover/i.test(message)) return "settlement worker is recovering";
  if (/exit guard is not initialized/i.test(message)) return "exit guard is not initialized";
  return "engine operation unavailable; inspect operator logs";
}

function operatorDiagnostic(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (rpcRateLimited(error)) return "Solana RPC request rate limited (429)";
  const endpoint = process.env.ENGINE_RPC_URL;
  return (endpoint ? message.replaceAll(endpoint, "[RPC endpoint]") : message)
    .replace(/https?:\/\/[^\s"']+/g, "[URL]");
}

export class EngineController implements ApiState {
  private readonly store: EngineStore;
  private readonly gateway: ChainGateway;
  private readonly settings: EngineSettings;
  private readonly mixedSettlement: MixedV4SettlementRuntime | null;
  private currentSlot: string | null = null;
  private status: "ok" | "degraded" = "degraded";
  private lastError: string | undefined = "Awaiting first confirmed RPC read";
  private timer: NodeJS.Timeout | null = null;
  private settlementTimer: NodeJS.Timeout | null = null;
  private polling = false;
  private settling = false;
  private settlementError: string | null = null;
  private lastPollDiagnostic: string | null = null;
  private settlementBacklogBets = "0";
  private settlementRoundId: string | null = null;
  private settlementQueue: { roundId: string; bets: ChainBet[] } | null = null;
  private nextRoundEarliestSlot: string | null = null;
  private broadcast: Broadcast = () => {};
  private leaseGuard: () => boolean = () => true;
  private viewerCount: () => number = () => 0;
  private lastTickKey = "";
  private lastFinalizedClosedRound: ChainRound | null = null;
  private lastVault: VaultSnapshot | null = null;
  /** Monotonic clock, so a wall-clock adjustment cannot hide stale RPC state. */
  private lastVaultAt = 0;
  private lastVaultSlot: bigint | null = null;
  /** Idle/rotation reads can wait; an active or prepared round always bypasses this gate. */
  private idlePollNotBefore = 0;
  private betScanRetryNotBefore = 0;
  private betScanRetryRoundId: string | null = null;
  private betScanRetryReason = "RPC request failed";
  private entropyCaptureBackoff: { roundId: string; retryAtSlot: bigint } | null = null;
  private roundOpenAttempts = 0;

  constructor(
    store: EngineStore,
    gateway: ChainGateway,
    settings: EngineSettings = DEFAULT_SETTINGS,
    mixedSettlement: MixedV4SettlementRuntime | null = null,
  ) {
    this.store = store;
    this.gateway = gateway;
    this.settings = settings;
    this.mixedSettlement = mixedSettlement;
    if (settings.leadSlots < 10 || settings.leadSlots > 140 || settings.durationSlots < 10 || settings.durationSlots > 300 || settings.pollMs < 100 || settings.interRoundPauseMs < 0 ||
        !Number.isSafeInteger(settings.maxRoundOpensPer24h) || settings.maxRoundOpensPer24h < 1 || settings.maxRoundOpensPer24h > 100_000 ||
        settings.maxRoundOpenAttemptsPerRun !== undefined &&
          (!Number.isSafeInteger(settings.maxRoundOpenAttemptsPerRun) || settings.maxRoundOpenAttemptsPerRun < 1 || settings.maxRoundOpenAttemptsPerRun > 100_000) ||
        !Number.isSafeInteger(settings.emptyRoundPauseMs) || settings.emptyRoundPauseMs < 0 || settings.emptyRoundPauseMs > 86_400_000 ||
        typeof settings.requireViewerToOpenRound !== "boolean" ||
        settings.noViewerInterRoundPauseMs !== null && (!Number.isSafeInteger(settings.noViewerInterRoundPauseMs) ||
          settings.noViewerInterRoundPauseMs < settings.interRoundPauseMs || settings.noViewerInterRoundPauseMs > 3_600_000)) {
      throw new Error("engine slot timing is outside protocol bounds");
    }
  }

  setBroadcaster(broadcast: Broadcast) { this.broadcast = broadcast; }
  setLeaseGuard(leaseGuard: () => boolean) { this.leaseGuard = leaseGuard; }
  setViewerCountProvider(viewerCount: () => number) { this.viewerCount = viewerCount; }

  private assertLease() {
    if (!this.leaseGuard()) throw new Error("engine process no longer holds the operator lease");
  }

  private assertRoundOpenAttemptAvailable() {
    if (this.settings.maxRoundOpenAttemptsPerRun !== undefined &&
        this.roundOpenAttempts >= this.settings.maxRoundOpenAttemptsPerRun) {
      throw new Error("process round opening attempt budget reached");
    }
  }

  private freshnessMs(): number {
    return Math.max(10_000, this.settings.pollMs * 3);
  }

  snapshot(now = performance.now()): EngineSnapshot {
    const active = this.store.getActiveRound();
    const latest = active ?? this.store.listRounds(1)[0] ?? null;
    // An empty-round cooldown deliberately skips RPC reads for longer than
    // the ordinary freshness window. Keep its actionable status visible;
    // active rounds and transport failures must still fail closed as stale.
    const plannedIdlePause = !active &&
      now < this.idlePollNotBefore + this.freshnessMs() &&
      (this.lastError === "new rounds are cooling down after an empty flight" ||
        this.lastError === "round opening attempt budget reached for this engine run" ||
        this.lastError === "round opening budget reached for the last 24 hours");
    const stale = !plannedIdlePause && this.lastVaultAt > 0 &&
      now - this.lastVaultAt > this.freshnessMs();
    let multiplierBps: number | null = null;
    if (!stale && active && this.currentSlot && active.startSlot && active.endSlot && active.phase === "live") {
      const slot = BigInt(this.currentSlot);
      if (slot > BigInt(active.startSlot) && slot <= BigInt(active.endSlot)) {
        multiplierBps = multiplierAtSlot(active.startSlot, this.currentSlot, active.endSlot);
      }
    }
    return {
      status: stale ? "degraded" : this.status,
      serverTime: new Date().toISOString(),
      currentSlot: this.currentSlot,
      round: publicRound(latest),
      multiplierBps,
      settlementBacklogBets: this.settlementBacklogBets,
      settlementRoundId: this.settlementRoundId,
      nextRoundEarliestSlot: this.nextRoundEarliestSlot,
      ...(stale ? { error: "confirmed RPC state is stale" } : this.lastError ? { error: this.lastError } : {}),
    };
  }

  async vault(): Promise<VaultSnapshot> {
    if (!this.lastVault || performance.now() - this.lastVaultAt > this.freshnessMs()) {
      throw new Error("confirmed vault state is unavailable or stale");
    }
    return {
      ...this.lastVault,
      settlementBacklogBets: this.settlementBacklogBets,
      settlementRoundId: this.settlementRoundId,
      nextRoundEarliestSlot: this.nextRoundEarliestSlot,
    };
  }

  start() {
    if (this.timer) return;
    void this.poll();
    this.timer = setInterval(() => void this.poll(), this.settings.pollMs);
    this.timer.unref();
    void this.pollSettlement();
    this.settlementTimer = setInterval(() => void this.pollSettlement(), Math.max(1_000, this.settings.pollMs));
    this.settlementTimer.unref();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.settlementTimer) clearInterval(this.settlementTimer);
    this.settlementTimer = null;
  }

  async waitForIdle(timeoutMs = 60_000) {
    const deadline = Date.now() + timeoutMs;
    while ((this.polling || this.settling) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    if (this.polling || this.settling) throw new Error("engine operation did not finish before shutdown timeout");
  }

  /** Public for deterministic integration tests and operator diagnostics. */
  async poll(): Promise<void> {
    if (this.polling) return;
    if (!this.store.getActiveRound() && performance.now() < this.idlePollNotBefore) return;
    this.polling = true;
    try {
      // readVault includes the confirmed RPC context slot. Using that same
      // snapshot avoids a redundant getSlot request and prevents comparing a
      // vault account to a newer, unrelated slot during round reconciliation.
      const vault = await this.gateway.readVault();
      const slot = vault.slot;
      const observedSlot = BigInt(slot);
      const observedAt = performance.now();
      if (this.lastVaultSlot !== null && observedSlot < this.lastVaultSlot) {
        throw new Error("confirmed vault RPC context moved backwards");
      }
      if (this.lastVaultSlot === observedSlot && observedAt - this.lastVaultAt > this.freshnessMs()) {
        throw new Error("confirmed vault RPC context has stopped advancing");
      }
      if (this.lastVaultSlot !== observedSlot) {
        this.lastVaultSlot = observedSlot;
        this.lastVaultAt = observedAt;
      }
      this.currentSlot = slot;
      const { nextRoundId: _nextRoundId, ...publicFields } = vault;
      this.lastVault = publicFields;
      this.nextRoundEarliestSlot = null;
      await this.reconcile(slot, vault);
      this.idlePollNotBefore = 0;
      this.lastPollDiagnostic = null;
      const desiredStatus = this.settlementError ? "degraded" : "ok";
      const desiredError = this.settlementError ? `settlement worker: ${publicError(this.settlementError)}` : undefined;
      if (this.status !== desiredStatus || this.lastError !== desiredError) {
        this.status = desiredStatus;
        this.lastError = desiredError;
        this.broadcast("status", this.snapshot());
      }
      this.emitTick();
    } catch (error) {
      if (!this.store.getActiveRound() &&
          (rpcRateLimited(error) || error instanceof BetScanPreflightError ||
            /round opening (?:attempt )?budget reached|empty round cooldown/.test(error instanceof Error ? error.message : String(error)) ||
            this.lastVault?.paused || this.lastVault?.chainRequiresRotation)) {
        this.idlePollNotBefore = performance.now() + IDLE_RPC_BACKOFF_MS;
      }
      const message = publicError(error);
      const diagnostic = operatorDiagnostic(error);
      if (diagnostic !== this.lastPollDiagnostic) {
        process.stderr.write(`engine poll failed: ${diagnostic}\n`);
        this.lastPollDiagnostic = diagnostic;
      }
      if (this.status !== "degraded" || this.lastError !== message) {
        this.status = "degraded";
        this.lastError = message;
        this.broadcast("status", this.snapshot());
      }
    } finally {
      this.polling = false;
    }
  }

  /** Bounded independent worker; user claims can race safely with this permissionless crank. */
  async pollSettlement(): Promise<void> {
    if (this.settling) return;
    this.settling = true;
    let processedBatch = false;
    try {
      const round = this.store.getSettlementCandidate();
      if (!round) {
        this.settlementQueue = null;
        this.settlementError = null;
        this.settlementBacklogBets = "0";
        this.settlementRoundId = null;
        return;
      }
      const onChain = await this.gateway.readRound(round.id);
      const requiredStatus = round.phase === "revealed" ? "revealed" : "cancelled";
      if (!onChain || onChain.status !== requiredStatus) throw new Error(`closed round ${round.id} differs from on-chain state`);
      this.settlementBacklogBets = onChain.outstandingBets;
      this.settlementRoundId = round.id;
      if (this.mixedSettlement) {
        // Reconcile a persisted signed attempt even when a confirmed Round
        // already reports zero. Never bypass its paired finalized receipt.
        this.assertLease();
        const result = await this.mixedSettlement.runOnce(round.id, onChain.contextSlot);
        if (result.roundId !== round.id) throw new Error("mixed settlement returned another round");
        if (result.kind === "finalized_failure") {
          throw new Error(`mixed V4 settlement finalized failure: ${result.signature}`);
        }
        if (result.kind === "empty") {
          const latest = await this.gateway.readRound(round.id);
          if (!latest || latest.status !== requiredStatus) {
            throw new Error(`closed round ${round.id} changed during mixed settlement`);
          }
          this.settlementBacklogBets = latest.outstandingBets;
          if (latest.outstandingBets === "0") {
            this.store.markSettlementComplete(round.id);
            this.settlementBacklogBets = "0";
            this.settlementRoundId = null;
          }
        }
        this.settlementQueue = null;
        this.settlementError = null;
        processedBatch = result.kind === "finalized_success";
        return;
      }
      if (onChain.outstandingBets === "0") {
        this.settlementQueue = null;
        this.store.markSettlementComplete(round.id);
        this.settlementError = null;
        this.settlementBacklogBets = "0";
        this.settlementRoundId = null;
        return;
      }
      if (this.settlementQueue?.roundId !== round.id || this.settlementQueue.bets.length === 0) {
        // The program caps a round at 4096 bets. Cache one verified scan and
        // let each confirmed batch consume it; re-scan on a wallet-claim race.
        this.settlementQueue = { roundId: round.id, bets: await this.gateway.listUnsettledBets(round.id, 4096, onChain.contextSlot) };
      }
      const bets = this.settlementQueue.bets.slice(0, 4);
      if (bets.length === 0) throw new Error(`round ${round.id} reports outstanding bets but the bet scan found none`);
      this.assertLease();
      try {
        if (round.phase === "revealed") await this.gateway.settleBets(round.id, bets);
        else await this.gateway.refundBets(round.id, bets);
        this.settlementQueue.bets.splice(0, bets.length);
      } catch (batchError) {
        // A wallet may claim between the scan and this transaction, or the
        // transaction may land despite an RPC timeout. Re-scan before retrying.
        this.settlementQueue = null;
        const remaining = await this.gateway.listUnsettledBets(round.id, 1, onChain.contextSlot);
        if (remaining.length === 0) {
          const latest = await this.gateway.readRound(round.id);
          if (latest?.outstandingBets !== "0") throw batchError;
        } else if (round.phase === "revealed") {
          await this.gateway.settleBet(round.id, remaining[0].player, remaining[0].nonce, remaining[0].kind);
        } else {
          await this.gateway.refundBet(round.id, remaining[0].player, remaining[0].nonce, remaining[0].kind);
        }
      }
      this.settlementError = null;
      processedBatch = true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (this.settlementError !== message) {
        this.settlementError = message;
        this.status = "degraded";
        this.lastError = `settlement worker: ${publicError(error)}`;
        process.stderr.write(`engine settlement failed: ${operatorDiagnostic(error)}\n`);
        this.broadcast("status", this.snapshot());
      }
    } finally {
      this.settling = false;
      if (processedBatch && this.settlementTimer) {
        setImmediate(() => { if (this.settlementTimer) void this.pollSettlement(); });
      }
    }
  }

  private async assertBetScanAvailable(roundId: string, minContextSlot: string): Promise<void> {
    if (this.betScanRetryRoundId === roundId && performance.now() < this.betScanRetryNotBefore) {
      throw new BetScanPreflightError(this.betScanRetryReason);
    }
    try {
      // The next Round PDA has never been opened. This exercises both wallet
      // Bet and PlayBet filtered scans before accepting any player wagers.
      if (this.mixedSettlement) {
        await this.mixedSettlement.assertUnopenedRoundScans(roundId, minContextSlot);
      } else {
        const bets = await this.gateway.listUnsettledBets(roundId, 1, minContextSlot);
        if (!Array.isArray(bets) || bets.length !== 0) {
          throw new BetScanPreflightError("unexpected accounts for an unopened round");
        }
      }
      this.betScanRetryRoundId = null;
      this.betScanRetryNotBefore = 0;
    } catch (error) {
      this.betScanRetryRoundId = roundId;
      this.betScanRetryNotBefore = performance.now() + IDLE_RPC_BACKOFF_MS;
      const message = error instanceof Error ? error.message : String(error);
      const reason = error instanceof BetScanPreflightError ? error.reason
        : rpcRateLimited(error) ? "RPC rate limited (429)"
        : /\b(?:400|401|403)\b|unsupported|not available|forbidden|denied|plan|method not found/i.test(message)
          ? "RPC provider rejected the scan" : "RPC request failed";
      this.betScanRetryReason = reason;
      // Do not put the provider's raw error, which may contain its credential,
      // into public status or operator logs.
      throw new BetScanPreflightError(reason);
    }
  }

  private async reconcile(slot: string, vault: ChainVault) {
    let round = this.store.getActiveRound();
    let scannedRoundId: string | null = null;
    if (!round) {
      if (vault.activeRoundId !== null) {
        throw new Error(`on-chain round ${vault.activeRoundId} is active but its seed is unavailable locally`);
      }
      if (vault.chainRequiresRotation) throw new Error("vault requires an admin seed-chain rotation after cancellation");
      if (vault.paused) throw new Error("vault is paused");
      if (this.settlementError) throw new Error(`settlement worker must recover before new rounds open: ${this.settlementError}`);
      if (this.store.getSettlementCandidate()) return;
      if (BigInt(vault.totalBetLamports) !== 0n) {
        throw new Error("vault has unresolved player stakes without a local settlement candidate");
      }
      const latest = this.store.listRounds(1)[0];
      const finalizedLatest = latest && (latest.phase === "revealed" || latest.phase === "refunded")
        ? await this.finalizedClosedRound(latest) : null;
      if (latest && (latest.phase === "revealed" || latest.phase === "refunded") && !finalizedLatest) return;
      this.assertRoundOpenAttemptAvailable();
      if (this.store.countOpenedRoundsSince(Date.now() - 86_400_000) >= this.settings.maxRoundOpensPer24h) {
        throw new Error("round opening budget reached");
      }
      if (finalizedLatest?.totalStakes === "0" && latest?.revealedAt &&
          Date.now() - latest.revealedAt < this.settings.emptyRoundPauseMs) {
        throw new Error("empty round cooldown");
      }
      const viewerCount = this.viewerCount();
      if (this.settings.requireViewerToOpenRound && viewerCount === 0) return;
      const pauseMs = viewerCount > 0 ? this.settings.interRoundPauseMs
        : this.settings.noViewerInterRoundPauseMs ?? this.settings.interRoundPauseMs;
      if (latest?.revealedAt && Date.now() - latest.revealedAt < pauseMs) return;
      if (BigInt(vault.shareSupply) === 0n || BigInt(vault.stakerNavLamports) === 0n || BigInt(vault.operatorBondLamports) === 0n) {
        throw new Error("vault needs staker liquidity and an operator bond before opening rounds");
      }
      const exitGuard = await this.gateway.readExitGuard(vault.slot);
      if (!exitGuard) throw new Error("exit guard is not initialized");
      this.nextRoundEarliestSlot = exitGuard.nextRoundEarliestSlot;
      if (BigInt(slot) < BigInt(exitGuard.nextRoundEarliestSlot)) return;
      await this.assertBetScanAvailable(vault.nextRoundId, vault.slot);
      scannedRoundId = vault.nextRoundId;
      round = this.store.reserveRound(vault.nextRoundId, vault.nextSeedCommitment);
    }

    if (round.phase === "prepared") {
      if (vault.chainRequiresRotation) throw new Error("vault requires an admin seed-chain rotation after cancellation");
      let chainRound = await this.gateway.readRound(round.id, "confirmed", slot);
      let signature: string | null = null;
      if (!chainRound) {
        if (vault.activeRoundId !== null) throw new Error("vault points at an unknown active round");
        if (vault.nextRoundId !== round.id || vault.nextSeedCommitment !== round.commitment) {
          throw new Error("prepared round conflicts with on-chain vault sequence or commitment");
        }
        if (scannedRoundId !== round.id) await this.assertBetScanAvailable(round.id, vault.slot);
        if (this.store.countOpenedRoundsSince(Date.now() - 86_400_000) >= this.settings.maxRoundOpensPer24h) {
          throw new Error("round opening budget reached");
        }
        this.assertRoundOpenAttemptAvailable();
        this.assertLease();
        // A lost acknowledgement may already have spent rent and fees. Do not
        // grant another send attempt merely because the caller saw an error.
        // An observed on-chain open bypasses this branch and still completes.
        this.roundOpenAttempts++;
        signature = await this.gateway.openRound(round.id, (BigInt(slot) + BigInt(this.settings.leadSlots)).toString(), this.settings.durationSlots);
        chainRound = await this.gateway.readRound(round.id, "confirmed", slot);
      }
      if (!chainRound || chainRound.commitment !== round.commitment) {
        throw new Error("open_round was not confirmed with the expected commitment");
      }
      this.store.recordOpen(round.id, chainRound.startSlot, chainRound.endSlot, chainRound.address, signature);
      round = this.store.getRound(round.id)!;
      this.broadcast("round", { round: publicRound(round) });
    }

    let onChain = await this.gateway.readRound(round.id, "confirmed", slot);
    if (!onChain) throw new Error(`active on-chain round ${round.id} is missing`);
    this.assertRoundMatches(round, onChain);

    if (onChain.status === "cancelled") {
      this.store.recordRefund(round.id, null);
      this.broadcast("round", { round: publicRound(this.store.getRound(round.id)) });
      throw new Error("round was cancelled; provision and authorize a new seed chain anchor before resuming");
    }
    if (onChain.status === "revealed") {
      await this.reconcileReveal(round, onChain, null);
      return;
    }

    if (onChain.entropySlotHash && !round.entropySlotHash) {
      this.store.recordEntropy(round.id, onChain.entropySlotHash, null);
      round = this.store.getRound(round.id)!;
    }
    const currentSlot = BigInt(slot);
    const entropySlot = BigInt(round.endSlot!) + 1n;
    const captureDeadline = entropySlot + ENTROPY_CAPTURE_WINDOW_SLOTS;
    const cancelDeadline = captureDeadline + REVEAL_GRACE_SLOTS;
    if (round.phase === "betting" && currentSlot > BigInt(round.startSlot!)) {
      this.store.recordLive(round.id);
      round = this.store.getRound(round.id)!;
      this.broadcast("round", { round: publicRound(round) });
    }
    if (round.phase === "live" && currentSlot > BigInt(round.endSlot!)) {
      this.store.recordSettling(round.id);
      round = this.store.getRound(round.id)!;
      this.broadcast("round", { round: publicRound(round) });
    }
    if (!onChain.entropySlotHash && currentSlot > cancelDeadline) {
      await this.cancelAndHalt(round.id, "round timed out without captured entropy");
    }
    if (!onChain.entropySlotHash && currentSlot > captureDeadline) {
      throw new Error("entropy capture window expired; awaiting permissionless cancellation");
    }
    // The entropy target is end_slot + 1, strictly after every wallet cashout slot.
    // SlotHashes includes it only once that slot has completed (current > end + 1).
    if (currentSlot > entropySlot && !onChain.entropySlotHash) {
      if (this.entropyCaptureBackoff?.roundId === round.id &&
          currentSlot < this.entropyCaptureBackoff.retryAtSlot) {
        throw new Error("target slot hash is unavailable; waiting for the next capture retry");
      }
      this.assertLease();
      let signature: string;
      try {
        signature = await this.gateway.captureEntropy(round.id);
      } catch (error) {
        if (slotHashMissing(error)) {
          // A skipped target slot stays absent. Retry occasionally to allow
          // for a fork change, but do not pay a failed transaction every poll.
          const nextSlot = currentSlot + MISSING_SLOT_HASH_RETRY_SLOTS;
          const cappedRetrySlot = nextSlot < captureDeadline ? nextSlot : captureDeadline;
          this.entropyCaptureBackoff = {
            roundId: round.id,
            retryAtSlot: currentSlot === captureDeadline ? captureDeadline + 1n : cappedRetrySlot,
          };
        }
        throw error;
      }
      const captured = await this.gateway.readRound(round.id, "confirmed", slot);
      if (!captured?.entropySlotHash) throw new Error("capture_entropy was not confirmed on-chain");
      this.entropyCaptureBackoff = null;
      this.store.recordEntropy(round.id, captured.entropySlotHash, signature);
      onChain = captured;
      round = this.store.getRound(round.id)!;
    }
    if (round.phase === "settling" && onChain.entropySlotHash) {
      const seed = this.store.getSecretSeed(round.id);
      try {
        try {
          this.assertLease();
          const signature = await this.gateway.revealRound(round.id, seed);
          const revealed = await this.gateway.readRound(round.id, "confirmed", slot);
          if (!revealed || revealed.status !== "revealed") throw new Error("reveal_round was not confirmed on-chain");
          await this.reconcileReveal(round, revealed, signature);
        } catch (revealError) {
          // A transaction may land despite a client timeout; read before considering cancellation.
          const observed = await this.gateway.readRound(round.id, "confirmed", slot);
          if (observed?.status === "revealed") {
            await this.reconcileReveal(round, observed, null);
          } else {
            throw revealError;
          }
        }
      } finally {
        seed.fill(0);
      }
    }
  }

  private async cancelAndHalt(roundId: string, reason: string): Promise<never> {
    this.assertLease();
    const signature = await this.gateway.expireRound(roundId);
    const cancelled = await this.gateway.readRound(roundId, "confirmed", this.currentSlot ?? undefined);
    if (!cancelled || cancelled.status !== "cancelled") throw new Error("cancel_round was not confirmed on-chain");
    this.store.recordRefund(roundId, signature);
    this.broadcast("round", { round: publicRound(this.store.getRound(roundId)) });
    throw new Error(`${reason}; vault requires admin seed-chain rotation`);
  }

  private assertRoundMatches(local: RoundRecord, chain: ChainRound) {
    if (chain.id !== local.id || chain.commitment !== local.commitment || chain.address !== local.roundAddress ||
      chain.startSlot !== local.startSlot || chain.endSlot !== local.endSlot) {
      throw new Error("on-chain round differs from locally committed round");
    }
    if (local.entropySlotHash && chain.entropySlotHash !== local.entropySlotHash) {
      throw new Error("on-chain entropy changed after capture");
    }
  }

  /** A successor round must not consume the next seed while the last reveal can still roll back. */
  private async finalizedClosedRound(local: RoundRecord): Promise<ChainRound | null> {
    if (this.lastFinalizedClosedRound?.id === local.id) return this.lastFinalizedClosedRound;
    const confirmed = await this.gateway.readRound(local.id, "confirmed", this.currentSlot ?? undefined);
    if (!confirmed) throw new Error(`locally closed round ${local.id} disappeared from confirmed chain`);
    this.assertClosedRoundMatches(local, confirmed);
    const finalized = await this.gateway.readRound(local.id, "finalized");
    if (!finalized || finalized.status === "open") return null;
    this.assertClosedRoundMatches(local, finalized);
    this.lastFinalizedClosedRound = finalized;
    return finalized;
  }

  private assertClosedRoundMatches(local: RoundRecord, chain: ChainRound) {
    this.assertRoundMatches(local, chain);
    if (local.phase === "revealed") {
      if (chain.status !== "revealed" || chain.seedHex !== local.seedHex ||
          chain.crashMultiplierBps !== local.crashMultiplierBps) {
        throw new Error("locally revealed round differs from confirmed or finalized chain");
      }
    } else if (local.phase === "refunded" && chain.status !== "cancelled") {
      throw new Error("locally cancelled round differs from confirmed or finalized chain");
    }
  }

  private async reconcileReveal(local: RoundRecord, chain: ChainRound, signature: string | null) {
    if (!chain.seedHex || !chain.entropySlotHash || chain.crashMultiplierBps === null) {
      throw new Error("revealed on-chain round is missing proof fields");
    }
    const verification = await verifyRoundProof({
      roundId: local.id,
      seed: chain.seedHex,
      commitment: local.commitment,
      slotHash: chain.entropySlotHash,
      crashBps: chain.crashMultiplierBps,
    });
    if (!verification.ok) throw new Error(`on-chain round proof failed: ${verification.errors.join(", ")}`);
    const localSeed = this.store.getSecretSeed(local.id);
    try {
      if (localSeed.toString("hex") !== chain.seedHex) throw new Error("on-chain reveal differs from encrypted operator seed");
    } finally {
      localSeed.fill(0);
    }
    if (local.phase === "betting") this.store.recordLive(local.id);
    if (this.store.getRound(local.id)?.phase === "live") this.store.recordSettling(local.id);
    if (this.store.getRound(local.id)?.phase === "settling") {
      this.store.recordReveal(local.id, chain.seedHex, chain.crashMultiplierBps, signature);
      const round = publicRound(this.store.getRound(local.id));
      this.broadcast("reveal", { round });
    }
  }

  private emitTick() {
    const snapshot = this.snapshot();
    const round: PublicRound | null = snapshot.round;
    if (!round || round.phase !== "live") return;
    if (snapshot.multiplierBps === null) return;
    const tickKey = `${round.id}:${snapshot.currentSlot}:${snapshot.multiplierBps}`;
    if (tickKey === this.lastTickKey) return;
    this.lastTickKey = tickKey;
    this.broadcast("tick", {
      roundId: round.id,
      multiplierBps: snapshot.multiplierBps,
      slot: snapshot.currentSlot,
      authoritativeForCashout: false,
    });
  }
}
