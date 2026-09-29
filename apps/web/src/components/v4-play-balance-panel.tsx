"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { ArrowUpRight } from "lucide-react";
import { V4_BET_CLICK_LEAD_SLOTS } from "@crash/fairness";
import { AnchorProvider, BorshAccountsCoder, Program, type Idl } from "@coral-xyz/anchor";
import { useAnchorWallet, useConnection, useWallet } from "@solana/wallet-adapter-react";
import { PublicKey, SystemProgram, type Connection, type Transaction } from "@solana/web3.js";
import type { Round } from "@/lib/engine";
import { engineUrl } from "@/lib/engine-origin";
import { formatMultiplier, formatSol, parseMultiplierBps, shortAddress } from "@/lib/format";
import { cashoutWindow, cashoutWindowPhase } from "@/lib/cashout-window";
import { shouldWarnBeforeLeavingGame } from "@/lib/game-leave-guard";
import { sendPreparedWalletTransactionHttp, sendWalletTransactionHttp,
  UnknownSignedTransactionError } from "@/lib/http-transaction";
import { validatePlayAccountSnapshot, type PlayBalance } from "@/lib/play-account-snapshot";
import { InMemoryPlaySession, playAccountPda, playSessionPda,
  readVerifiedPlaySessionGrant, type PlaySessionGrant } from "@/lib/play-session";
import { prepareReferralV4WagerCandidate } from "@/lib/referral-v4-wager-candidate";
import { loadConfiguredV4DeploymentReview, loadConfiguredV4GameActivation,
  loadConfiguredV4UnboundActivation, createActivatedV4UnboundPlayFlow }
  from "@/lib/v4-game-browser";
import { createActivatedV4PlayFlow } from "@/lib/v4-game-browser";
import { verifyV4SponsorCapabilities, verifyV4UnboundSponsorCapabilities,
  type V4DeploymentReview,
  type V4GameActivation } from "@/lib/v4-game-activation";
import { SourceOnlyV4PlayFlow } from "@/lib/v4-play-flow";
import { shouldReleaseV4PlayFlow } from "@/lib/v4-play-flow-release";
import { V4CashoutClickUncertainError }
  from "@/lib/v4-cashout-ticket-client";
import { SourceOnlyV4UnboundPlayFlow } from "@/lib/v4-unbound-play-flow";
import { prepareV4UnboundPlacement } from "@/lib/v4-unbound-placement";
import { prepareV4UnboundOwnerCashout } from "@/lib/v4-unbound-owner-cashout";
import { readV4PlayRoute } from "@/lib/v4-play-route";
import { readV4AnyPlayPositions, type V4AnyPlayPosition }
  from "@/lib/v4-any-play-position";
import { v4PlayPositionAddresses } from "@/lib/v4-play-position";
import { prepareV4OwnerCashout } from "@/lib/v4-owner-cashout";
import { toAtomic, toBN } from "@/lib/solana-program";
import { decideOneShotBetQueue, type OneShotBetQueue }
  from "@/lib/v4-bet-queue";
import { chooseV4CashoutAction } from "@/lib/v4-cashout-action";
import { V4BetModule, V4FundsModule, V4WithdrawModule }
  from "./v4-play-modules";
import { useV4PlayMemory } from "./v4-play-memory-provider";
import styles from "./play-balance-panel.module.css";

type Notice = { tone: "success" | "error" | "info"; message: string;
  signature?: string };
type MethodBuilder = { accountsStrict: (accounts: Record<string, PublicKey>) =>
  { transaction: () => Promise<Transaction> } };
const MAX_U64 = (1n << 64n) - 1n;
const HINT_PREFIX = "parabola-v4-position:";

function method(program: Program, name: string, ...args: unknown[]): MethodBuilder {
  const builder = (program.methods as unknown as Record<string,
    (...items: unknown[]) => MethodBuilder>)[name];
  if (typeof builder !== "function") throw new Error(`V4 IDL lacks ${name}.`);
  return builder(...args);
}
function idlOf(deployment: V4DeploymentReview): Idl {
  return JSON.parse(new TextDecoder().decode(deployment.review.idlBytes)) as Idl;
}
function hintKey(review: V4DeploymentReview["review"], owner: PublicKey): string {
  return HINT_PREFIX + [review.genesisHash, review.programId.toBase58(),
    owner.toBase58()].join(":");
}
function hintedRound(review: V4DeploymentReview["review"], owner: PublicKey): bigint | null {
  try {
    const value = localStorage.getItem(hintKey(review, owner));
    if (!value || !/^(0|[1-9]\d{0,19})$/.test(value)) return null;
    const id = BigInt(value);
    return id <= MAX_U64 ? id : null;
  } catch { return null; }
}
function rememberRound(review: V4DeploymentReview["review"], owner: PublicKey,
  roundId: bigint): void {
  try { localStorage.setItem(hintKey(review, owner), roundId.toString()); }
  catch { /* An in-memory flow and chain scan still track the position. */ }
}
function positionText(value: V4AnyPlayPosition | null): string {
  if (!value) return "No V4 position found";
  if (value.kind === "missing") return "No bet account found in this round";
  switch (value.outcome) {
    case "open": return "Open · cashout request available";
    case "cashout-recorded": return `Requested at ${formatMultiplier(value.requestedBps, 4)} · awaiting reveal`;
    case "awaiting-settlement": return "Result revealed · automatic settlement pending";
    case "won": return `Won · ${formatSol(value.payout, 9)} SOL returned to Play Balance`;
    case "lost": return "Settled · no payout";
    case "refunded": return `Cancelled · ${formatSol(value.payout, 9)} SOL refunded`;
  }
}
function positionKey(value: V4AnyPlayPosition): string {
  return `${value.route}:${value.roundId.toString()}`;
}
function atomicInput(value: bigint): string {
  const whole = value / 1_000_000_000n;
  const fraction = (value % 1_000_000_000n).toString()
    .padStart(9, "0").replace(/0+$/, "");
  return fraction ? `${whole}.${fraction}` : whole.toString();
}

/** V4 game controls. All owner wallet actions recheck the deployment before
 * construction; sponsor outage still permits chain reads and owner recovery. */
export function V4PlayBalancePanel({ round, live, active, observedSlot, betAmount,
  setBetAmount, target, setTarget, maxReachableBps, pendingInvite,
  walletLamports }: {
  round: Round | null; live: boolean; active: boolean; observedSlot: string | null;
  betAmount: string; setBetAmount: (value: string) => void;
  target: string; setTarget: (value: string) => void;
  maxReachableBps: number | null; pendingInvite: boolean;
  walletLamports: string | null;
}) {
  const { connection } = useConnection();
  const wallet = useWallet();
  const anchorWallet = useAnchorWallet();
  const owner = wallet.connected ? wallet.publicKey : null;
  const ownerText = owner?.toBase58() || null;
  const memory = useV4PlayMemory();
  const sessionRef = memory.session;
  const flowRef = memory.flow;
  const flowRoundRef = memory.flowRound;
  const actionLock = memory.actionLock;
  const refreshEpoch = memory.refreshEpoch;
  const ticketPrepRef = memory.ticketPreparing;
  const busy = memory.busy.current;
  const setBusy = memory.setBusy;
  const [deployment, setDeployment] = useState<V4DeploymentReview | null>(null);
  const [activation, setActivation] = useState<V4GameActivation | null>(null);
  const [playRoute, setPlayRoute] = useState<"referral" | "unbound" | null>(null);
  const [deploymentError, setDeploymentError] = useState("Checking V4 deployment…");
  const [sponsorError, setSponsorError] = useState<string | null>(null);
  const [balance, setBalance] = useState<PlayBalance | null>(null);
  const [grant, setGrant] = useState<PlaySessionGrant | null>(null);
  const [accountLoaded, setAccountLoaded] = useState(false);
  const [accountError, setAccountError] = useState<string | null>(null);
  const [position, setPosition] = useState<V4AnyPlayPosition | null>(null);
  const [positions, setPositions] = useState<readonly V4AnyPlayPosition[]>([]);
  const [positionChoice, setPositionChoice] = useState("auto");
  const [positionError, setPositionError] = useState<string | null>(null);
  const [manualRound, setManualRound] = useState("");
  const [fundAmount, setFundAmount] = useState("0.05");
  const [withdrawAmount, setWithdrawAmount] = useState("");
  const [maxStakeInput, setMaxStakeInput] = useState("0.01");
  const [budgetInput, setBudgetInput] = useState("0.10");
  const [expiryInput, setExpiryInput] = useState("12000");
  const [queuedBet, setQueuedBet] = useState<OneShotBetQueue | null>(null);
  const [queueClockMs, setQueueClockMs] = useState(() => Date.now());
  const [notice, setNoticeState] = useState<Notice | null>(null);
  const [journalKind, setJournalKind] = useState<string | null>(null);
  const [ticketFallback, setTicketState] = useState(() =>
    flowRef.current?.cashoutState ?? "idle");
  const ticketState = flowRef.current?.cashoutState ?? ticketFallback;
  const [ticketRetry, setTicketRetry] = useState(0);
  const scanRef = useRef<{ at: number; ids: bigint[] }>({ at: 0, ids: [] });
  const ticketRetryTimerRef = useRef<number | null>(null);
  const attachedRef = useRef(true);
  function setNotice(value: Notice | null, lease = memory.lease()) {
    if (attachedRef.current && memory.isCurrent(lease)) {
      setNoticeState(value);
    }
  }
  const idl = useMemo(() => deployment ? idlOf(deployment) : null, [deployment]);
  const programId = deployment?.review.programId || null;
  const stake = useMemo(() => { try { return toAtomic(betAmount); }
    catch { return null; } }, [betAmount]);
  const capBps = parseMultiplierBps(target);
  const observed = observedSlot && /^(0|[1-9]\d*)$/.test(observedSlot)
    ? BigInt(observedSlot) : null;
  const network = process.env.NEXT_PUBLIC_SOLANA_NETWORK || "devnet";
  const explorerSuffix = network === "mainnet-beta" ? "" : `?cluster=${encodeURIComponent(network)}`;
  const openPosition = position?.kind === "present" &&
    position.roundState === "open" && position.outcome === "open";
  const anyOpenPosition = positions.some((item) => item.kind === "present" &&
    item.roundState === "open" && item.outcome === "open");
  const presentPositions = positions.filter((item) => item.kind === "present");
  const positionWindow = position?.kind === "present" && openPosition
    ? cashoutWindow(position.startSlot.toString(),
      position.endSlot.toString(), position.maxCashoutBps) : null;
  const cashoutObservedSlot = position?.kind === "present"
    ? (observed !== null && observed > BigInt(position.observedSlot)
      ? observed.toString() : position.observedSlot.toString())
    : observedSlot;
  const cashoutPhase = positionWindow
    ? cashoutWindowPhase(positionWindow, cashoutObservedSlot) : "unknown";
  const windowClosed = cashoutPhase === "closed";
  const flightOpen = cashoutPhase === "open";
  const flowRoute = flowRef.current instanceof SourceOnlyV4UnboundPlayFlow
    ? "unbound" : "referral";
  const currentFlow = Boolean(flowRef.current && position?.kind === "present" &&
    flowRoundRef.current === position.roundId && position.route === flowRoute);
  const pendingPlacement = Boolean(flowRef.current && !currentFlow);
  const departureRisk = pendingPlacement || queuedBet !== null || anyOpenPosition || busy !== null;
  const departureWarning = queuedBet !== null
    ? "Leaving Crash cancels the queued bet. Leave anyway?"
    : "Return to Crash before the cashout cutoff. This tab keeps the play key and exact pending attempt while you visit another page. Leave anyway?";
  const sessionDelegateMatches = Boolean(sessionRef.current && grant?.active &&
    grant.delegate.equals(sessionRef.current.delegate));
  const sessionExpired = Boolean(grant?.active && observed !== null &&
    grant.expiresAtSlot <= observed + 3n);
  const sessionSpent = Boolean(grant?.active &&
    grant.maxCumulativeStake - grant.usedStake < 10_000_000n);
  const delegateReady = Boolean(accountLoaded && !accountError &&
    sessionDelegateMatches && sessionRef.current?.canSign && observed !== null &&
    !sessionExpired);
  // Exhausted wagering allowance still permits this bet's cashout request.
  const sessionReady = delegateReady && !sessionSpent;
  const cashoutAction = chooseV4CashoutAction({ flightOpen,
    currentFlow, ticketState, delegateReady });
  const queueContext = owner && activation && playRoute &&
    sessionRef.current
    ? [activation.review.genesisHash,
        activation.review.programId.toBase58(),
        activation.review.reviewedProgramDataSha256,
        activation.sponsor.toBase58(), owner.toBase58(),
        sessionRef.current.delegate.toBase58(), playRoute].join(":")
    : null;
  const playReady = Boolean(sessionReady && balance &&
    balance.balance >= 10_000_000n);
  const betClickSlotsLeft = round?.phase === "betting" && round.startSlot &&
    observed !== null
    ? BigInt(round.startSlot) - V4_BET_CLICK_LEAD_SLOTS - observed : null;
  const betBasicsReady = Boolean(active && activation && playRoute && owner && live && accountLoaded &&
    !accountError && !positionError && !pendingInvite && !busy &&
    !flowRef.current && !anyOpenPosition && sessionReady && balance &&
    stake !== null && stake >= 10_000_000n && stake <= 10_000_000_000n &&
    balance.balance >= stake && grant && stake <= grant.maxStake &&
    stake <= grant.maxCumulativeStake - grant.usedStake &&
    capBps !== null && capBps >= 10_103 && capBps <= 1_000_000 &&
    maxReachableBps !== null && capBps <= maxReachableBps);
  const canPlace = Boolean(betBasicsReady && round?.phase === "betting" &&
    round.startSlot && round.endSlot && betClickSlotsLeft !== null &&
    betClickSlotsLeft > 0n && grant &&
    grant.expiresAtSlot >= BigInt(round.endSlot));
  const canQueue = Boolean(betBasicsReady && queueContext && round &&
    BigInt(round.id) < MAX_U64 &&
    (round.phase !== "betting" || betClickSlotsLeft !== null &&
      betClickSlotsLeft <= 0n));
  const sessionStatus = !owner ? "Connect wallet" : accountError ? "Unavailable"
    : !accountLoaded ? "Checking" : !balance || balance.balance === 0n
      ? "Add funds" : !grant?.active ? "Enable play"
      : sessionExpired ? "Expired" : sessionSpent ? "Limit reached"
        : !sessionDelegateMatches ? "Approve this tab"
          : observed === null ? "Checking"
            : !sessionRef.current?.canSign ? "Checking" : "Ready";
  const sessionSummary = grant?.active
    ? `${formatSol(grant.maxStake, 3)} SOL per bet · ${formatSol(grant.maxCumulativeStake - grant.usedStake, 3)} SOL allowance left`
    : null;
  const limitInputsValid = (() => {
    try {
      const max = toAtomic(maxStakeInput);
      const budget = toAtomic(budgetInput);
      return max >= 10_000_000n && max <= 10_000_000_000n &&
        budget >= max && ["3000", "12000", "20000"].includes(expiryInput);
    } catch { return false; }
  })();
  const canFund = Boolean(owner && activation && accountLoaded &&
    !accountError && !anyOpenPosition && !flowRef.current && !busy && limitInputsValid &&
    (() => { try { const amount = toAtomic(fundAmount);
      return amount >= 1_000_000n && walletLamports !== null &&
        amount + 10_000_000n <= BigInt(walletLamports); }
      catch { return false; } })());
  const canEnable = Boolean(owner && activation && balance && balance.balance > 0n &&
    !accountError && !anyOpenPosition && !flowRef.current && !busy && limitInputsValid);
  const canWithdraw = Boolean(owner && balance && !busy && !accountError &&
    (() => { try { const amount = toAtomic(withdrawAmount);
      return amount > 0n && amount <= balance.balance; }
    catch { return false; } })());
  const betBlockReason = !owner ? "Connect a wallet to play."
    : pendingInvite ? "Review or dismiss your invite first."
      : !active ? "Switch to Play Balance to bet."
        : !live ? "Waiting for the live game."
          : !activation ? "Play service unavailable."
            : !accountLoaded ? "Checking Play funds."
              : !balance ? "Add SOL to Play funds first."
              : !sessionReady ? "Enable play in the Funds card."
                : flowRef.current || anyOpenPosition ? "Finish your current bet first."
                  : accountError || positionError ? "Refresh your balance or position."
                    : stake === null || stake < 10_000_000n ||
                      stake > 10_000_000_000n ? "Enter a bet from 0.01 to 10 SOL."
                      : balance.balance < stake ? "Add SOL to Play funds first."
                        : grant && stake > grant.maxStake ? "Raise the per-bet limit in Play funds."
                          : grant && stake > grant.maxCumulativeStake - grant.usedStake
                            ? "Raise the total allowance in Play funds."
                            : capBps === null || capBps < 10_103 ||
                              capBps > 1_000_000 || maxReachableBps !== null &&
                              capBps > maxReachableBps ? "Choose a reachable cashout limit."
                              : "Checking this round’s betting window.";

  useEffect(() => {
    // Local display state belongs to the current wallet scope. The controller
    // owns retained signing/one-shot state; a wallet change shows no old funds.
    setNoticeState(null); setBalance(null); setGrant(null);
    setAccountLoaded(false); setAccountError(null);
    setPosition(null); setPositions([]); setPositionError(null);
    setPositionChoice("auto"); setQueuedBet(null);
    setJournalKind(null); setTicketState(flowRef.current?.cashoutState ?? "idle");
    setActivation(null); setPlayRoute(null);
  }, [memory]);

  useEffect(() => {
    let disposed = false;
    let timer: number | null = null;
    async function check() {
      let retryMs = 60_000;
      try {
        const next = await loadConfiguredV4DeploymentReview(connection);
        if (disposed) return;
        memory.retainForReview(next.review.programId.toBase58(), next.review.genesisHash);
        setDeployment(next);
        setDeploymentError("");
        try {
          if (!engineUrl) throw new Error("V4 game engine is not configured.");
          if (!owner) { setPlayRoute(null); setActivation(null);
            setSponsorError(null); return; }
          const route = await readV4PlayRoute({ connection,
            deployment: next, owner });
          const ready = route === "referral"
            ? await verifyV4SponsorCapabilities(next, engineUrl)
            : await verifyV4UnboundSponsorCapabilities(next, engineUrl);
          if (!disposed) { setPlayRoute(route); setActivation(ready);
            setSponsorError(null); }
        } catch (error) {
          retryMs = error instanceof Error &&
            error.message.includes("referral binding is awaiting finality")
            ? 3_000 : 10_000;
          if (!disposed) { setPlayRoute(null); setActivation(null);
            setSponsorError(error instanceof Error ? error.message : "V4 sponsor unavailable."); }
        }
      } catch (error) {
        retryMs = 15_000;
        if (!disposed) { setDeployment(null); setPlayRoute(null);
          setActivation(null);
          setDeploymentError(error instanceof Error ? error.message : "V4 deployment unverified."); }
      } finally {
        if (!disposed) timer = window.setTimeout(() => void check(), retryMs);
      }
    }
    void check();
    return () => { disposed = true; if (timer !== null) window.clearTimeout(timer); };
  }, [connection, ownerText, memory]);

  useEffect(() => {
    attachedRef.current = true;
    return () => {
      attachedRef.current = false;
      // Route departure invalidates UI reads and cancels its one-shot queue.
      // The root provider keeps the exact signer/flow for a client-side return.
      refreshEpoch.current += 1;
      if (ticketRetryTimerRef.current !== null) {
        window.clearTimeout(ticketRetryTimerRef.current);
        ticketRetryTimerRef.current = null;
      }
    };
  }, [ownerText, memory]);

  const refresh = useCallback(async (forceScan = false) => {
    const epoch = ++refreshEpoch.current;
    const lease = memory.lease();
    if (!deployment || !idl || !owner || !programId) {
      setBalance(null); setGrant(null); setAccountLoaded(false);
      setPosition(null); setPositions([]);
      setAccountError(null); setPositionError(null);
      return;
    }
    // A processed open bet lets ticket preparation start before finalization.
    // Terminal outcomes are reread at finality before releasing the flow.
    // Do not make this path wait for balance reads or the broad recovery scan.
    const activeFlow = flowRef.current;
    const activeRound = flowRoundRef.current;
    let activePositionError: string | null = null;
    if (activeFlow && activeRound !== null) {
      try {
        let observed = await activeFlow.observe("processed");
        if (observed.position.kind === "present" &&
            observed.position.outcome !== "open") {
          observed = await activeFlow.observe("finalized");
        }
        if (!memory.isCurrent(lease) || epoch !== refreshEpoch.current ||
            flowRef.current !== activeFlow) return;
        setTicketState(activeFlow.cashoutState);
        const route = activeFlow instanceof SourceOnlyV4UnboundPlayFlow
          ? "unbound" as const : "referral" as const;
        if (positionChoice === "auto" ||
            positionChoice === `${route}:${activeRound.toString()}`) {
          setPosition({ ...observed.position, route } as V4AnyPlayPosition);
        }
        const kind = String((observed.journal as { kind?: unknown }).kind || "unverified");
        setJournalKind(kind);
        if (shouldReleaseV4PlayFlow({ journalKind: kind,
          positionKind: observed.position.kind,
          outcome: observed.position.kind === "present"
            ? observed.position.outcome : undefined })) {
          memory.releaseFlow(activeFlow);
          setTicketState("idle");
        }
      } catch (error) {
        activePositionError = error instanceof Error
          ? error.message : "Active V4 position read unavailable.";
        if (memory.isCurrent(lease) && epoch === refreshEpoch.current) {
          setPositionError(activePositionError);
        }
      }
    }
    try {
      const addresses = [playAccountPda(programId, owner),
        playSessionPda(programId, owner)];
      const accounts = await connection.getMultipleAccountsInfoAndContext(addresses,
        "confirmed");
      if (accounts.value.length !== 2) throw new Error("Play account snapshot is incomplete.");
      const play = accounts.value[0];
      if (play && (!play.owner.equals(programId) || play.executable)) {
        throw new Error("Play Balance account is not owned by V4.");
      }
      const raw = play ? new BorshAccountsCoder(idl).decode("PlayAccount",
        play.data) as Record<string, unknown> : null;
      const checked = validatePlayAccountSnapshot(raw, accounts.value[1],
        idl, programId, owner);
      if (!memory.isCurrent(lease) || epoch !== refreshEpoch.current) return;
      setBalance(checked.balance); setGrant(checked.grant);
      if (checked.grant && sessionRef.current?.delegate.equals(checked.grant.delegate)) {
        const retainedSession = sessionRef.current;
        try {
          const slot = BigInt(await connection.getSlot("processed"));
          if (!memory.canApplyObservation(lease, epoch, retainedSession)) return;
          retainedSession.activate(checked.grant, slot);
          memory.notify();
        }
        catch {
          if (memory.canApplyObservation(lease, epoch, retainedSession)) {
            retainedSession.deactivate();
            memory.notify();
          }
        }
      } else {
        sessionRef.current?.deactivate();
        memory.notify();
      }
      if (!memory.isCurrent(lease) || epoch !== refreshEpoch.current) return;
      setAccountLoaded(true); setAccountError(null);
    } catch (error) {
      if (memory.isCurrent(lease) && epoch === refreshEpoch.current) {
        setAccountError(error instanceof Error ? error.message : "Play account read unavailable.");
        setAccountLoaded(false);
      }
    }
    try {
      const ids: bigint[] = [];
      const add = (id: bigint | null) => {
        if (id !== null && id >= 0n && id <= MAX_U64 &&
            !ids.some((value) => value === id)) ids.push(id);
      };
      add(flowRoundRef.current);
      if (/^(0|[1-9]\d{0,19})$/.test(manualRound)) add(BigInt(manualRound));
      add(hintedRound(deployment.review, owner));
      if (round) { add(BigInt(round.id));
        if (BigInt(round.id) > 0n) add(BigInt(round.id) - 1n); }
      const now = Date.now();
      // The active flow already reads its canonical bet every poll. Defer the
      // expensive all-position scan until that flow settles or a user asks.
      if (forceScan || !flowRef.current && now - scanRef.current.at > 30_000) {
        const found = (await Promise.all([
          { size: 298, settledOffset: 296 },
          { size: 186, settledOffset: 184 },
        ].map(({ size, settledOffset }) => connection.getProgramAccounts(
          programId, { commitment: "finalized", filters: [
            { dataSize: size },
            { memcmp: { offset: 40, bytes: owner.toBase58() } },
            { memcmp: { offset: settledOffset, bytes: "1" } },
          ] })))).flat();
        if (found.length > 20) throw new Error("Too many open V4 Play Bets to inspect safely.");
        const foundIds: bigint[] = [];
        for (const item of found) {
          if (!item.account.owner.equals(programId) ||
              ![298, 186].includes(item.account.data.length)) {
            throw new Error("V4 Play Bet scan returned a foreign account.");
          }
          const roundAddress = new PublicKey(item.account.data.subarray(8, 40));
          const roundInfo = await connection.getAccountInfo(roundAddress, "confirmed");
          if (!roundInfo || !roundInfo.owner.equals(programId)) {
            throw new Error("An open V4 Play Bet has no program-owned Round.");
          }
          const decoded = new BorshAccountsCoder(idl).decode("Round",
            roundInfo.data) as Record<string, unknown>;
          const id = BigInt(String(decoded.id));
          const inspected = await readV4AnyPlayPositions({ connection, programId,
            owner, roundId: id, expectedGenesisHash: deployment.review.genesisHash,
            commitment: "finalized" });
          if (!inspected.some((value) => value.kind === "present" &&
              value.address.equals(item.pubkey))) {
            throw new Error("Scanned V4 Play Bet differs from its canonical position.");
          }
          foundIds.push(id);
        }
        scanRef.current = { at: now, ids: foundIds };
      }
      for (const id of scanRef.current.ids) add(id);
      const reads = await Promise.all(ids.map(async (id) => {
        const roundAddress = v4PlayPositionAddresses(programId, owner, id).round;
        const roundAccount = await connection.getAccountInfo(roundAddress,
          "finalized");
        if (!roundAccount) return null;
        return await readV4AnyPlayPositions({ connection, programId,
          owner, roundId: id, expectedGenesisHash: deployment.review.genesisHash,
          commitment: "finalized" });
      }));
      const foundPositions = reads.flatMap((item) => item ?? []);
      if (!memory.isCurrent(lease) || epoch !== refreshEpoch.current) return;
      const activeRoute = flowRef.current instanceof SourceOnlyV4UnboundPlayFlow
        ? "unbound" : "referral";
      if (positionChoice !== "auto" &&
          !foundPositions.some((item) => item.kind === "present" &&
            positionKey(item) === positionChoice) &&
          !(flowRef.current && flowRoundRef.current !== null &&
            `${activeRoute}:${flowRoundRef.current}` === positionChoice)) {
        setPositionChoice("auto");
      }
      const selected = foundPositions.find((item) =>
        positionChoice !== "auto" && item.kind === "present" &&
        positionKey(item) === positionChoice) ||
        foundPositions.find((item) => item.kind === "present" &&
          item.roundId === flowRoundRef.current && item.route === activeRoute) ||
        foundPositions.find((item) => item.kind === "present" &&
        item.outcome === "open") || foundPositions.find((item) => item.kind === "present" &&
        item.outcome === "cashout-recorded") ||
        foundPositions.find((item) => item.kind === "present") ||
        foundPositions.find((item) => item.roundId === flowRoundRef.current &&
          item.route === activeRoute) || null;
      if (memory.isCurrent(lease) && epoch === refreshEpoch.current) {
        setPositions(foundPositions);
        if (activePositionError || !activeFlow || flowRef.current !== activeFlow ||
            (positionChoice !== "auto" &&
            positionChoice !== `${activeRoute}:${activeRound?.toString()}`)) {
          setPosition(selected);
        }
        setPositionError(activePositionError);
      }
    } catch (error) {
      if (memory.isCurrent(lease) && epoch === refreshEpoch.current) setPositionError(error instanceof Error
        ? error.message : "V4 position recovery unavailable.");
    }
  }, [connection, deployment, idl, ownerText, programId, manualRound, memory,
    positionChoice,
    round?.id]);

  useEffect(() => {
    let disposed = false;
    let timer: number | null = null;
    async function poll() {
      try { await refresh(); }
      finally { if (!disposed) timer = window.setTimeout(() => void poll(), 3_000); }
    }
    void poll();
    return () => { disposed = true; if (timer !== null) window.clearTimeout(timer); };
  }, [refresh, deployment, ownerText]);

  useEffect(() => {
    const flow = flowRef.current;
    if (!flow || ticketPrepRef.current || flow.cashoutState !== "idle" ||
        !openPosition || windowClosed ||
        !["signed", "finalized_success"].includes(journalKind ?? "") ||
        !position || position.kind !== "present" ||
        position?.roundId !== flowRoundRef.current ||
        position?.route !== flowRoute) return;
    ticketPrepRef.current = true;
    void flow.prepareCashout(() => {
      if (flowRef.current !== flow) return;
      memory.notify();
      if (!attachedRef.current) return;
      setTicketState(flow.cashoutState);
      if (flow.cashoutState === "ready") setSponsorError(null);
    })
      .then(() => {
        if (flowRef.current !== flow) return;
        memory.notify();
        if (!attachedRef.current) return;
        setTicketState(flow.cashoutState);
        setSponsorError(null);
      })
      .catch((error) => {
        if (flowRef.current !== flow) return;
        memory.notify();
        if (!attachedRef.current) return;
        setSponsorError(error instanceof Error
          ? error.message : "V4 cashout ticket unavailable.");
        // A processed-bank mismatch or temporary provider failure must not
        // strand the no-popup path for the rest of a short flight.
        if (flow.cashoutState === "idle" && ticketRetryTimerRef.current === null) {
          ticketRetryTimerRef.current = window.setTimeout(() => {
            ticketRetryTimerRef.current = null;
            setTicketRetry((value) => value + 1);
          }, 2_000);
        }
      })
      .finally(() => {
        if (flowRef.current === flow) ticketPrepRef.current = false;
      });
  }, [journalKind, openPosition, windowClosed, position?.roundId,
    position?.observedSlot, position?.route,
    ticketState, ticketRetry]);

  async function ownerAction(kind: "fund-authorize" | "authorize" |
    "revoke" | "withdraw") {
    if (actionLock.current) return;
    let lease = memory.lease();
    setQueuedBet(null);
    actionLock.current = true; setBusy(kind); setNotice(null);
    let candidate: InMemoryPlaySession | null = null;
    try {
      if (!anchorWallet || !owner) throw new Error("Connect a wallet first.");
      if ((kind === "fund-authorize" || kind === "authorize") && !activation) {
        throw new Error("V4 sponsor is unavailable. Funding and session changes are paused.");
      }
      if ((kind === "fund-authorize" || kind === "authorize") &&
          (anyOpenPosition || flowRef.current)) throw new Error("Resolve open bets and uncertain submissions before changing the session.");
      const current = await loadConfiguredV4DeploymentReview(connection);
      const idl = idlOf(current);
      const programId = current.review.programId;
      const provider = new AnchorProvider(connection, anchorWallet,
        { commitment: "confirmed", preflightCommitment: "confirmed" });
      const program = new Program(idl, provider);
      const play = playAccountPda(programId, owner);
      const session = playSessionPda(programId, owner);
      let transaction: Transaction;
      if (kind === "fund-authorize" || kind === "authorize") {
        const maxStake = toAtomic(maxStakeInput);
        const maxCumulativeStake = toAtomic(budgetInput);
        const duration = Number(expiryInput);
        if (maxStake < 10_000_000n || maxStake > 10_000_000_000n ||
            maxCumulativeStake < maxStake ||
            !Number.isSafeInteger(duration) || duration < 240 ||
            duration > 20_000) {
          throw new Error("Set a 0.01–10 SOL bet limit, total allowance, and 240–20,000 slots.");
        }
        const slot = BigInt(await connection.getSlot("confirmed"));
        candidate = new InMemoryPlaySession({ owner, programId,
          genesisHash: current.review.genesisHash,
          expiresAtSlot: slot + BigInt(duration), maxStake,
          maxCumulativeStake }, slot);
        if (kind === "fund-authorize") {
          transaction = await method(program, "fundAndAuthorizePlay",
            toBN(toAtomic(fundAmount)), candidate.delegate,
            toBN(candidate.expiresAtSlot), toBN(maxStake),
            toBN(maxCumulativeStake)).accountsStrict({ play, session,
              owner, systemProgram: SystemProgram.programId }).transaction();
        } else {
          if (!balance) throw new Error("Fund Play Balance first.");
          transaction = await method(program, "authorizePlaySession",
            candidate.delegate, toBN(candidate.expiresAtSlot),
            toBN(maxStake), toBN(maxCumulativeStake)).accountsStrict({
              play, session, owner, systemProgram: SystemProgram.programId,
            }).transaction();
        }
      } else if (kind === "revoke") {
        if (!grant?.active) throw new Error("No active session to revoke.");
        sessionRef.current?.deactivate();
        transaction = await method(program, "revokePlaySession")
          .accountsStrict({ session, owner }).transaction();
      } else {
        const amount = toAtomic(withdrawAmount);
        if (!balance || amount > balance.balance) {
          throw new Error("Withdrawal exceeds available Play Balance.");
        }
        transaction = await method(program, "withdrawPlay", toBN(amount))
          .accountsStrict({ play, owner }).transaction();
      }
      memory.assertCurrent(lease);
      const signature = await sendWalletTransactionHttp(connection,
        anchorWallet, owner, transaction, {
          assertCurrentContext: () => memory.assertCurrent(lease),
        });
      memory.assertCurrent(lease);
      if (candidate) {
        const verified = await readVerifiedPlaySessionGrant(connection,
          idl, programId, owner, current.review.genesisHash);
        memory.assertCurrent(lease);
        candidate.activate(verified.grant, verified.observedSlot);
        memory.adoptSession(candidate, lease);
        candidate = null;
      }
      if (kind === "revoke") {
        memory.clearResources();
        lease = memory.lease();
      }
      if (kind === "withdraw" && attachedRef.current) setWithdrawAmount("");
      setNotice({ tone: "success", signature,
        message: kind === "fund-authorize" ? "Funds added. Play is enabled in this tab."
          : kind === "authorize" ? "Play enabled in this tab."
              : kind === "revoke" ? "Session revoked."
                : "SOL returned to wallet." }, lease);
      if (attachedRef.current) await refresh();
    } catch (error) {
      candidate?.dispose();
      setNotice({ tone: "error",
        signature: error instanceof UnknownSignedTransactionError
          ? error.signature : undefined,
        message: error instanceof Error ? error.message : "Wallet action failed." }, lease);
    } finally { actionLock.current = false; setBusy(null); }
  }

  async function place() {
    if (actionLock.current) return;
    if (!canPlace || !owner || !round || stake === null || capBps === null) {
      setNotice({ tone: "info", message: round?.phase === "betting" &&
        betClickSlotsLeft !== null && betClickSlotsLeft <= 0n
        ? "This round’s safe betting window closed before the click. No wager was sent; queue the next round."
        : `${betBlockReason.replace(/\.$/, "")} — no wager was sent.` });
      return;
    }
    actionLock.current = true; setBusy("place");
    const lease = memory.lease();
    setNotice({ tone: "info", message: "Bet click received. Checking the wager before it is sent." });
    let placementObserved = false;
    try {
      const signer = sessionRef.current;
      if (!signer) throw new Error("Authorize this tab again.");
      // The background watcher already pins the reviewed release and route.
      // The candidate checks live wager accounts; the sponsor independently
      // checks the signed bytes and deployed binary against two RPCs before
      // adding its signature. Re-reading the full ProgramData on the click
      // path can consume the entire betting window.
      const current = activation;
      const route = playRoute;
      if (!current || !route || !deployment ||
          !current.review.programId.equals(deployment.review.programId) ||
          current.review.reviewedProgramDataSha256 !==
            deployment.review.reviewedProgramDataSha256) {
        throw new Error("V4 release identity is unavailable. Refresh before playing.");
      }
      const roundId = BigInt(round.id);
      const startSlot = BigInt(round.startSlot!);
      const endSlot = BigInt(round.endSlot!);
      let flow: SourceOnlyV4PlayFlow | SourceOnlyV4UnboundPlayFlow;
      if (route === "referral") {
        const verified = await readVerifiedPlaySessionGrant(connection,
          idlOf(current), current.review.programId, owner,
          current.review.genesisHash);
        signer.activate(verified.grant, verified.observedSlot);
        const candidate = await prepareReferralV4WagerCandidate({
          connection, review: current.review, owner,
          round: { id: roundId, startSlot, endSlot,
            seedCommitmentHex: round.commitment },
          stake, maxCashoutBps: capBps, funding: "play-balance",
          delegate: signer.delegate, sponsor: current.sponsor,
        });
        const blockhash = await connection.getLatestBlockhash("processed");
        const prepared = await signer.prepareV4SponsoredPlacement({
          candidate, review: current.review, grant: verified.grant,
          sponsor: current.sponsor, roundId,
          roundStartSlot: startSlot, roundEndSlot: endSlot,
          stake, maxCashoutBps: capBps,
          observedSlot: verified.observedSlot,
          observedGenesisHash: current.review.genesisHash,
          blockhash: blockhash.blockhash,
          lastValidBlockHeight: blockhash.lastValidBlockHeight,
        });
        flow = createActivatedV4PlayFlow({ activation: current,
          session: signer, prepared, connection, engineOrigin: engineUrl });
      } else {
        const prepared = await prepareV4UnboundPlacement({
          connection, review: current.review, session: signer,
          sponsor: current.sponsor,
          round: { id: roundId, startSlot, endSlot,
            seedCommitmentHex: round.commitment },
          stake, maxCashoutBps: capBps,
        });
        flow = createActivatedV4UnboundPlayFlow({ activation: current,
          session: signer, prepared, connection, engineOrigin: engineUrl });
      }
      memory.adoptFlow(flow, roundId, signer, lease);
      if (attachedRef.current) setPositionChoice(`${route}:${roundId.toString()}`);
      rememberRound(current.review, owner, roundId);
      const result = await flow.place();
      memory.assertCurrent(lease);
      placementObserved = true;
      if (result.kind === "rejected") {
        memory.releaseFlow(flow);
        if (attachedRef.current) {
          setJournalKind("none"); setPositionChoice("auto");
        }
        setNotice({ tone: "error", message:
          "Betting closed before the sponsor signed. No bet was sent; try the next round." }, lease);
      } else {
        if (attachedRef.current) setJournalKind(result.kind);
        setNotice(result.kind === "processing"
          ? { tone: "info", message: "Sponsor checking the bet. Watch this round's on-chain position." }
          : result.kind === "submitted"
          ? { tone: "info", message: "Bet submitted. Checking the on-chain position." }
          : result.kind === "submission_unknown"
            ? { tone: "error", message: "Bet submission is uncertain. The signed attempt will not be repeated; check this round on-chain." }
            : result.kind === "finalized_failure"
              ? { tone: "error", message: "Bet failed on-chain. Checking the position and sponsor journal." }
              : { tone: "info", message: "Bet finalized. Checking the on-chain position." }, lease);
      }
    } catch (error) {
      if (memory.isCurrent(lease) && flowRef.current &&
          flowRef.current.placementState !== "attempted") {
        memory.releaseFlow(flowRef.current);
      }
      setNotice({ tone: "error", message: flowRef.current
        ? "Bet submission is uncertain. The signed attempt will not be repeated. Check this round on-chain."
        : error instanceof Error ? error.message : "Could not prepare V4 bet." }, lease);
    } finally { actionLock.current = false; setBusy(null); }
    if (attachedRef.current && memory.isCurrent(lease) &&
        (placementObserved || flowRef.current)) void refresh();
  }

  async function cashout() {
    if (actionLock.current || !flowRef.current) return;
    const flow = flowRef.current;
    const lease = memory.lease();
    if (flow.cashoutState !== "ready") {
      setTicketState(flow.cashoutState);
      setNotice({ tone: "info", message: flow.cashoutState === "clicked"
        ? "Cashout was already requested. Check the on-chain position."
        : "The cashout ticket is not ready. Wait for a fresh ticket or use wallet approval." });
      return;
    }
    if (!delegateReady) {
      setNotice({ tone: "info", message:
        "The play key is not ready to sign. Refresh the Play funds check or use wallet approval." }, lease);
      return;
    }
    actionLock.current = true; setBusy("cashout"); setNotice(null);
    let clickAcknowledged = false;
    try {
      await flow.clickCashout();
      clickAcknowledged = true;
      setNotice({ tone: "info", message: "Cashout sent. The on-chain inclusion slot sets the quote." }, lease);
    } catch (error) {
      setNotice(error instanceof V4CashoutClickUncertainError
        ? { tone: "error", message: "Cashout acknowledgement is uncertain. The click is single-use; check the on-chain position." }
        : { tone: "info", message: "No cashout click was sent. Wait for a fresh ticket or use wallet approval." }, lease);
    } finally { actionLock.current = false; setBusy(null);
      if (attachedRef.current && memory.isCurrent(lease)) setTicketState(flow.cashoutState);
      memory.notify(); }
    if (clickAcknowledged && attachedRef.current && memory.isCurrent(lease)) void refresh();
  }

  async function ownerCashout() {
    if (actionLock.current || !openPosition ||
        position?.kind !== "present" || !owner) return;
    if (!anchorWallet) {
      setNotice({ tone: "error", message:
        "This wallet cannot approve a cashout transaction. Reconnect a transaction-capable wallet." });
      return;
    }
    actionLock.current = true; setBusy("owner-cashout"); setNotice(null);
    const lease = memory.lease();
    try {
      const current = await loadConfiguredV4DeploymentReview(connection);
      const prepared = position.route === "referral"
        ? await prepareV4OwnerCashout({ connection,
          programId: current.review.programId, owner,
          roundId: position.roundId,
          expectedGenesisHash: current.review.genesisHash,
          programDataSha256: current.review.reviewedProgramDataSha256,
          idlSha256: current.review.reviewedIdlSha256,
          idlBytes: current.review.idlBytes })
        : await prepareV4UnboundOwnerCashout({ connection,
          review: current.review, owner, roundId: position.roundId });
      memory.assertCurrent(lease);
      const signature = await sendPreparedWalletTransactionHttp(connection,
        anchorWallet, owner, prepared.transaction,
        prepared.lastValidBlockHeight, {
          assertCurrentContext: () => memory.assertCurrent(lease),
        });
      memory.assertCurrent(lease);
      setNotice({ tone: "success", signature,
        message: "Cashout request confirmed. Settlement follows reveal." }, lease);
      if (attachedRef.current) await refresh();
    } catch (error) {
      setNotice({ tone: "error",
        signature: error instanceof UnknownSignedTransactionError
          ? error.signature : undefined,
        message: error instanceof Error ? error.message : "Owner cashout failed." }, lease);
    } finally { actionLock.current = false; setBusy(null); }
  }

  function queueNextBet() {
    if (!canQueue || !queueContext || !round || stake === null || capBps === null) {
      setNotice({ tone: "info", message:
        `${betBlockReason.replace(/\.$/, "")} — no bet was queued.` });
      return;
    }
    const roundId = BigInt(round.id) + 1n;
    const nowMs = Date.now();
    setQueueClockMs(nowMs);
    setQueuedBet({ roundId, expiresAtMs: nowMs + 300_000,
      stakeLamports: stake, capBps, contextKey: queueContext });
    setNotice({ tone: "info", message:
      `One bet is queued for round #${roundId}. It will submit when betting opens; you can cancel before then.` });
  }

  useEffect(() => {
    if (!queuedBet) return;
    const timer = window.setInterval(() => setQueueClockMs(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [queuedBet]);

  useEffect(() => {
    if (!departureRisk) return;
    const beforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    const beforeLink = (event: MouseEvent) => {
      if (event.defaultPrevented) return;
      const target = event.target;
      const element = target instanceof Element ? target
        : target instanceof Node ? target.parentElement : null;
      const link = element?.closest("a[href]");
      if (!(link instanceof HTMLAnchorElement)) return;
      const warn = shouldWarnBeforeLeavingGame({
        atRisk: true, currentUrl: window.location.href,
        destinationUrl: link.href, target: link.target,
        download: link.hasAttribute("download"), button: event.button,
        modified: event.metaKey || event.ctrlKey || event.shiftKey || event.altKey,
      });
      if (warn && !window.confirm(departureWarning)) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
    };
    window.addEventListener("beforeunload", beforeUnload);
    document.addEventListener("click", beforeLink, true);
    return () => {
      window.removeEventListener("beforeunload", beforeUnload);
      document.removeEventListener("click", beforeLink, true);
    };
  }, [departureRisk, departureWarning]);

  useEffect(() => {
    if (!queuedBet) return;
    const nowMs = Date.now();
    const termsMatch = stake === queuedBet.stakeLamports &&
      capBps === queuedBet.capBps;
    const decision = decideOneShotBetQueue({ queue: queuedBet,
      nowMs, active,
      currentRoundId: round ? BigInt(round.id) : null,
      phase: round?.phase ?? null, canPlace, clickSlotsLeft: betClickSlotsLeft,
      termsMatch, contextKey: queueContext });
    if (decision === "submit") {
      // Clear first; a reconnect or extra state tick cannot place twice.
      setQueuedBet(null);
      void place();
    } else if (decision === "cancel") {
      setQueuedBet(null);
      setNotice({ tone: "error", message:
        !active ? "Queued bet canceled when you switched play modes. No wager was sent."
          : queueContext !== queuedBet.contextKey
            ? "Queued bet canceled because the wallet, play session, or game route changed. No wager was sent."
          : !termsMatch ? "Bet amount or limit changed. Queue canceled; no wager was sent."
            : nowMs >= queuedBet.expiresAtMs
              ? "Queued bet expired. No wager was sent."
            : "The next round closed before a safe bet could be sent. No wager was sent." });
    }
  }, [queuedBet, queueClockMs, active, round, canPlace, betClickSlotsLeft,
    queueContext,
    stake, capBps]);

  return <div className={styles.root}>
    {!deployment ? <div className={styles.preview} role="status"><strong>V4 unavailable</strong><p>{deploymentError}</p></div> : <>
      {sponsorError && <div className={styles.preview} role="status"><strong>{ticketState === "expired" ? "Retrying cashout ticket" : "Popup-free play paused"}</strong><p>{sponsorError} On-chain recovery and wallet controls remain available.</p></div>}
      {notice && <div className={`${styles.notice} ${styles[notice.tone]}`} role={notice.tone === "error" ? "alert" : "status"}>{notice.message}{notice.signature && <a href={`https://explorer.solana.com/tx/${notice.signature}${explorerSuffix}`} target="_blank" rel="noreferrer"> View {shortAddress(notice.signature, 6)} <ArrowUpRight size={12} /></a>}</div>}
      {accountError && <p className={styles.error} role="alert">{accountError}</p>}
      {positionError && <p className={styles.error} role="alert">Position lookup failed: {positionError}</p>}
      <V4FundsModule balance={balance?.balance ?? null} loaded={accountLoaded}
        walletLamports={walletLamports}
        ready={playReady}
        sessionStatus={sessionStatus}
        sessionSummary={sessionSummary} fundAmount={fundAmount}
        onFundAmount={setFundAmount} maxStake={maxStakeInput}
        onMaxStake={setMaxStakeInput} budget={budgetInput}
        onBudget={setBudgetInput} duration={expiryInput}
        onDuration={setExpiryInput} busy={busy} canFund={canFund}
        canEnable={canEnable} canRevoke={grant?.active === true}
        onFund={() => void ownerAction("fund-authorize")}
        onEnable={() => void ownerAction("authorize")}
        onRevoke={() => void ownerAction("revoke")}
        onRefresh={() => void refresh(true)} />
      <V4BetModule ready={playReady} live={live} amount={betAmount} onAmount={setBetAmount}
        cap={target} onCap={setTarget} maxReachableBps={maxReachableBps}
        phase={round?.phase ?? null} clickSlotsLeft={betClickSlotsLeft}
        queuedRoundId={queuedBet?.roundId ?? null} canPlace={canPlace}
        canQueue={canQueue} busy={busy} blockedReason={betBlockReason}
        onPlace={() => void place()} onQueue={queueNextBet}
        onCancelQueue={() => { setQueuedBet(null);
          setNotice({ tone: "info", message: "Queued bet canceled. No wager was sent." }); }} />
      <V4WithdrawModule balance={balance?.balance ?? null}
        amount={withdrawAmount} onAmount={setWithdrawAmount}
        onMax={() => balance && setWithdrawAmount(atomicInput(balance.balance))}
        onWithdraw={() => void ownerAction("withdraw")}
        disabled={!canWithdraw} busy={busy} />
      {owner && pendingPlacement && <div className={`${styles.position} ${styles.positionActive}`} role="status"><div className={styles.positionHead}><strong>Bet in progress</strong>{flowRoundRef.current !== null && <span>Round #{flowRoundRef.current.toString()}</span>}</div><p>{busy === "place" ? "Preparing and submitting your bet…" : "Checking whether your bet landed on-chain…"}</p><small>Stay on Crash while this attempt is unresolved. A missing account in a fresh read does not prove failure.</small></div>}
      {owner && !pendingPlacement && position?.kind === "present" && <div className={`${styles.position} ${openPosition ? styles.positionActive : ""}`}><div className={styles.positionHead}><strong>{openPosition ? "Your bet" : "Last bet"}</strong><span>Round #{position.roundId.toString()}</span></div><p role="status">{positionText(position)}</p>
        {presentPositions.length > 1 && <label htmlFor="v4-position-choice">Position<select id="v4-position-choice" value={positionChoice} onChange={(event) => setPositionChoice(event.target.value)}><option value="auto">Current position</option>{presentPositions.map((item) => <option key={positionKey(item)} value={positionKey(item)}>Round #{item.roundId.toString()} · {item.route === "referral" ? "invite" : "standard"}</option>)}</select></label>}
        {position?.kind === "present" && <><small>{formatSol(position.stake, 3)} SOL · {formatMultiplier(position.maxCashoutBps, 4)} cap · {position.route === "referral" ? "invite" : "standard"}{journalKind && flowRoundRef.current === position.roundId && flowRoute === position.route ? ` · sponsor ${journalKind}` : ""}</small>
          {openPosition && <>{positionWindow && <div className={styles.cutoff}>Last eligible cashout slot <strong>{positionWindow.lastSlot}</strong>{windowClosed ? " · window closed" : ""}</div>}
            <button type="button" className={styles.cashout} disabled={!!busy || cashoutAction === "closed" || cashoutAction === "pending"} onClick={() => void (cashoutAction === "session" ? cashout() : ownerCashout())}>{cashoutAction === "session" ? "Cash out · no wallet popup" : cashoutAction === "wallet" ? "Cash out · approve in wallet" : cashoutAction === "pending" ? "Checking cashout request" : windowClosed ? "Cashout window closed" : cashoutPhase === "before" ? "Cashout opens during flight" : "Checking cashout window…"}<ArrowUpRight size={16} /></button>
            {cashoutAction === "wallet" && currentFlow && <small>{!delegateReady ? "The play key is being checked or cannot sign." : "The popup-free ticket is not ready."} This route asks Phantom to approve a cashout transaction.</small>}
            {cashoutAction === "pending" && <details className={styles.cashoutRecovery}><summary>Need wallet backup?</summary><p>The earlier click may still land. A wallet request can race it and cost a fee even if rejected.</p><button type="button" className={styles.textButton} disabled={!!busy || !flightOpen} onClick={() => void ownerCashout()}>Request with wallet approval</button></details>}
            <small>Execution slot sets the quote. Return to Crash before the cutoff to request cashout. Reloading clears this tab&apos;s play key and ticket.</small></>}
          <Link href={`/fairness?round=${encodeURIComponent(position.roundId.toString())}&bet=${encodeURIComponent(position.address.toBase58())}`} target="_blank" rel="noopener noreferrer">Verify payout <ArrowUpRight size={13} /></Link><a href={`https://explorer.solana.com/address/${position.address.toBase58()}${explorerSuffix}`} target="_blank" rel="noreferrer">Inspect bet account <ArrowUpRight size={13} /></a></>}
      </div>}
      {owner && <details className={`${styles.module} ${styles.pastBets}`}><summary>Find a past bet</summary><label htmlFor="v4-find-round">Round number</label><div className={styles.inputRow}><input id="v4-find-round" type="text" inputMode="numeric" value={manualRound} onChange={(event) => setManualRound(event.target.value)} placeholder="Round #" /><button type="button" onClick={() => void refresh(true)} disabled={!!busy}>Find</button></div></details>}
    </>}
  </div>;
}
