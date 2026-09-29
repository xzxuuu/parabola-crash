"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import dynamic from "next/dynamic";
import {
  Activity,
  ArrowDownLeft,
  ArrowRight,
  ArrowUpRight,
  Check,
  ChevronRight,
  Clock3,
  Copy,
  ExternalLink,
  Landmark,
  Link2,
  Radio,
  ShieldCheck,
  TrendingUp,
  Wallet2,
  X,
} from "lucide-react";
import { useConnection, useWallet } from "@solana/wallet-adapter-react";
import { CrashGraph } from "./crash-graph";
import { RoundCountdown } from "./round-countdown";
import { BankrollMetricsPanel } from "./bankroll-metrics-panel";
import { PlayBalancePanel } from "./play-balance-panel";
import playStyles from "./play-balance-panel.module.css";
import pageStyles from "./page-controls.module.css";
import { PrototypeNotice, SiteFooter, SiteHeader } from "./site-chrome";
import { useEngine } from "@/lib/engine";
import { formatMultiplier, formatSol, formatTime, parseMultiplierBps, shortAddress } from "@/lib/format";
import { useCrashProgram } from "@/lib/use-crash-program";
import { isCashoutWindowOpen } from "@/lib/cashout-availability";
import { positionSettlement } from "@/lib/position-settlement";
import { cashoutWindow, cashoutWindowPhase, slotsUntilCashoutCutoff, type CashoutWindow } from "@/lib/cashout-window";
import { multiplierAtSlot } from "@crash/fairness";
import { toAtomic } from "@/lib/solana-program";
import { quoteVaultDeposit, quoteVaultWithdrawal } from "@/lib/vault-quote";
import { reportConfirmedBetForReferral } from "@/lib/referral-report";
import { assertWagerModeAvailable } from "@/lib/referral-wager-mode";
import { UnknownSignedTransactionError } from "@/lib/http-transaction";
import { capturePendingReferralFromUrl, clearPendingReferral, readPendingReferral, REFERRAL_CHANGE_EVENT, type PendingReferral } from "@/lib/referral-invite";
import { newestObservedSlot } from "@/lib/observed-slot";

const V4PlayBalancePanel = dynamic(() =>
  import("./v4-play-balance-panel").then((module) => module.V4PlayBalancePanel),
{ ssr: false });

function atomicInput(value: bigint): string {
  const whole = value / 1_000_000_000n;
  const fractional = (value % 1_000_000_000n).toString().padStart(9, "0").replace(/0+$/, "");
  return fractional ? `${whole}.${fractional}` : whole.toString();
}

function CashoutDeadline({ window, capBps, observedSlot, source, compact = false }: {
  window: CashoutWindow;
  capBps: number;
  observedSlot: string | null;
  source: "RPC" | "engine" | null;
  compact?: boolean;
}) {
  const phase = cashoutWindowPhase(window, observedSlot);
  const slotsLeft = slotsUntilCashoutCutoff(window, observedSlot);
  const status = phase === "before"
    ? `Opens at slot ${window.firstSlot}`
    : phase === "open"
      ? slotsLeft === "0" ? `Last eligible slot · observed ${source || "chain"} ${observedSlot}` : `${slotsLeft} slots left at observed ${source || "chain"} slot ${observedSlot}`
      : phase === "closed"
        ? "Cashout window closed"
        : "Checking current slot";
  return (
    <div className={`cashout-deadline ${compact ? "cashout-deadline-compact" : ""} ${phase === "closed" ? "cashout-deadline-closed" : ""}`}>
      <div className="cashout-deadline-top"><span>{formatMultiplier(capBps, 4)} CAP</span><strong>{window.eligibleFlightSlots}/{window.totalFlightSlots} FLIGHT SLOTS</strong></div>
      <div className="cashout-deadline-slot"><span>LAST CASHOUT SLOT</span><strong>{window.lastSlot}</strong></div>
      <p className="cashout-deadline-status">{status}</p>
      <p className="cashout-deadline-note">Your request must land on-chain by this slot. Wallet approval and network delay use time.</p>
    </div>
  );
}

function CopyButton({ value }: { value?: string }) {
  const [copied, setCopied] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);
  useEffect(() => { setCopied(false); setCopyFailed(false); }, [value]);
  if (!value) return null;
  return (<>
    <button
      type="button"
      className="copy-button"
      title={copyFailed ? "Copy unavailable" : "Copy to clipboard"}
      aria-label="Copy seed commitment"
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(value);
          setCopied(true);
          setCopyFailed(false);
          setTimeout(() => setCopied(false), 1800);
        } catch {
          setCopyFailed(true);
        }
      }}
    >
      {copied ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
    </button>
    <span className={pageStyles.status} role="status">{copied ? "Seed commitment copied." : copyFailed ? "Clipboard unavailable. Select the full commitment below to copy it." : ""}</span>
    {copyFailed && <input className="commitment-copy-fallback" readOnly aria-label="Commitment for manual copy" value={value} onFocus={(event) => event.currentTarget.select()} />}
  </>);
}

function StatCard({ label, value, detail, icon: Icon, accent }: {
  label: string;
  value: React.ReactNode;
  detail: string;
  icon: typeof Activity;
  accent?: boolean;
}) {
  return (
    <div className={`stat-card ${accent ? "stat-accent" : ""}`}>
      <div className="stat-top"><span>{label}</span><Icon size={17} strokeWidth={1.8} /></div>
      <div className="stat-value">{value}</div>
      <div className="stat-detail">{detail}</div>
    </div>
  );
}

export function Dashboard({ mode }: { mode: "game" | "vault" }) {
  const v4GameEnabled = process.env.NEXT_PUBLIC_V4_GAME_ENABLED === "true";
  const { connection } = useConnection();
  const wallet = useWallet();
  const { connectionStatus, feedFresh, state, rounds, vault, ticks, refresh: refreshVault } = useEngine();
  const chain = useCrashProgram({
    connection, wallet, roundId: state?.round?.id,
    enableVaultQuotes: mode === "vault",
  });
  const [betAmount, setBetAmount] = useState("0.01");
  const [target, setTarget] = useState("");
  const [playMode, setPlayMode] = useState<"wallet" | "balance">(
    v4GameEnabled ? "balance" : "wallet");
  const betPrepRef = useRef<HTMLDetailsElement>(null);
  const initialCapSet = useRef(false);
  const [vaultMode, setVaultMode] = useState<"deposit" | "withdraw">("deposit");
  const [vaultAmount, setVaultAmount] = useState("");
  const [feedback, setFeedback] = useState<{ tone: "success" | "error"; message: string; signature?: string } | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [pendingInvite, setPendingInvite] = useState<PendingReferral | null>(null);
  const reportedReferralSignatures = useRef(new Set<string>());

  useEffect(() => {
    if (mode !== "game") return;
    const refresh = () => setPendingInvite(readPendingReferral());
    setPendingInvite(capturePendingReferralFromUrl());
    window.addEventListener(REFERRAL_CHANGE_EVENT, refresh);
    window.addEventListener("storage", refresh);
    return () => {
      window.removeEventListener(REFERRAL_CHANGE_EVENT, refresh);
      window.removeEventListener("storage", refresh);
    };
  }, [mode]);

  useEffect(() => {
    if (!feedback || feedback.tone === "error" || feedback.signature) return;
    const timer = setTimeout(() => setFeedback(null), 8000);
    return () => clearTimeout(timer);
  }, [feedback]);

  useEffect(() => {
    for (const submission of chain.submissions) {
      if (submission.kind !== "bet" || submission.status !== "confirmed" && submission.status !== "recorded" ||
        reportedReferralSignatures.current.has(submission.signature)) continue;
      reportedReferralSignatures.current.add(submission.signature);
      void reportConfirmedBetForReferral(submission.signature, chain.programId);
    }
  }, [chain.programId, chain.submissions]);

  const live = connectionStatus === "live" && feedFresh && state?.status === "ok";
  const paused = connectionStatus === "live" && state?.status === "degraded";
  const engineNoticeTitle = connectionStatus === "unconfigured" ? "ENGINE NOT CONFIGURED"
    : connectionStatus === "connecting" ? "CONNECTING TO ENGINE"
    : connectionStatus === "reconnecting" ? "RECONNECTING TO ENGINE"
    : paused ? "GAME PAUSED" : connectionStatus === "live" ? "ENGINE DEGRADED" : "LIVE ENGINE UNAVAILABLE";
  const pausedReason = !paused ? null
    : state?.error === "round opening budget reached for the last 24 hours"
      ? "Round budget reached. New flights resume as older rounds age out."
      : state?.error === "operator fee payer needs SOL for round rent and transaction fees"
        ? "Devnet operator needs test SOL before new rounds can open."
        : state?.error === "new rounds are cooling down after an empty flight"
          ? "Cooling down after an empty flight."
          : state?.error === "vault is paused" ? "Vault paused."
            : state?.error === "settlement worker is recovering" ? "Settling the previous round."
              : null;
  const round = state?.round || null;
  useEffect(() => {
    if (mode === "game" && betPrepRef.current) {
      betPrepRef.current.open = round?.phase === "betting";
    }
  }, [mode, round?.phase]);
  useEffect(() => { void chain.refresh(); }, [round?.id, round?.phase, chain.refresh]);
  const targetBps = parseMultiplierBps(target);
  const betLamports = useMemo(() => { try { return toAtomic(betAmount); } catch { return null; } }, [betAmount]);
  const vaultAtomic = useMemo(() => { try { return toAtomic(vaultAmount); } catch { return null; } }, [vaultAmount]);
  const maxReachableBps = useMemo(() => {
    try { return round?.startSlot && round.endSlot ? multiplierAtSlot(round.startSlot, round.endSlot, round.endSlot) : null; }
    catch { return null; }
  }, [round?.startSlot, round?.endSlot]);
  useEffect(() => {
    if (mode === "game" && maxReachableBps !== null && !initialCapSet.current) {
      initialCapSet.current = true;
      setTarget((maxReachableBps / 10_000).toFixed(4));
    }
  }, [maxReachableBps, mode]);
  const selectedWindow = useMemo(() => round?.startSlot && round.endSlot && targetBps !== null
    ? cashoutWindow(round.startSlot, round.endSlot, targetBps) : null,
  [round?.startSlot, round?.endSlot, targetBps]);
  const { slot: observedSlot, source: observedSlotSource } = newestObservedSlot(
    chain.chainSlot, state?.currentSlot ?? null, live);
  const betCutoffReached = (() => {
    if (!round?.startSlot) return false;
    try {
      const start = BigInt(round.startSlot);
      return [live ? state?.currentSlot : null, chain.chainSlot].some((slot) => slot !== null && slot !== undefined && BigInt(slot) >= start);
    } catch { return false; }
  })();
  const validCap = targetBps !== null && targetBps >= 10_103 && targetBps <= 1_000_000 && maxReachableBps !== null && targetBps <= maxReachableBps;
  const validStake = betLamports !== null && betLamports >= 10_000_000n && betLamports <= 10_000_000_000n;
  const spendableLamports = chain.walletLamports === null ? null : BigInt(chain.walletLamports) - 10_000_000n;
  const hasBetFunds = betLamports !== null && spendableLamports !== null && betLamports <= spendableLamports;
  const validVaultAmount = vaultAtomic !== null && vaultAtomic > 0n;
  const hasDepositFunds = vaultAtomic !== null && spendableLamports !== null && vaultAtomic <= spendableLamports;
  const vaultQuoteView = useMemo(() => {
    if (mode !== "vault" || vaultAtomic === null || !chain.vaultQuoteInputs || !chain.vaultAbiReady) {
      return { quoted: null as bigint | null, minimum: null as bigint | null,
        immediateRedeemable: null as bigint | null, error: null as string | null };
    }
    try {
      if (vaultMode === "deposit") {
        const result = quoteVaultDeposit(chain.vaultQuoteInputs, vaultAtomic);
        return { quoted: result.quoted, minimum: result.minimum, immediateRedeemable: result.immediateRedeemable, error: null };
      }
      const result = quoteVaultWithdrawal(chain.vaultQuoteInputs, vaultAtomic);
      return { quoted: result.quoted, minimum: result.minimum, immediateRedeemable: null, error: null };
    } catch (cause) {
      return { quoted: null, minimum: null, immediateRedeemable: null,
        error: cause instanceof Error ? cause.message : "Vault quote is unavailable." };
    }
  }, [mode, vaultMode, vaultAtomic, chain.vaultQuoteInputs, chain.vaultAbiReady]);
  const entryLossTooHigh = vaultMode === "deposit" && vaultAtomic !== null &&
    vaultQuoteView.immediateRedeemable !== null && vaultQuoteView.immediateRedeemable * 100n < vaultAtomic * 99n;
  const projected = betLamports !== null && selectedWindow && validCap ? betLamports * BigInt(selectedWindow.lastQuoteBps) / 10_000n : null;
  const hasPendingBet = Boolean(round && chain.pendingBetRoundIds.includes(round.id));
  const canBet = Boolean(!v4GameEnabled && live && round?.phase === "betting" && !betCutoffReached && round.startSlot && round.endSlot && /^[0-9a-f]{64}$/.test(round.commitment) && wallet.connected && chain.ready && validStake && validCap && hasBetFunds && !chain.pending && !chain.betQueryError && !pendingInvite && !hasPendingBet);
  const canVault = Boolean(wallet.connected && chain.ready && chain.vaultAbiReady && validVaultAmount &&
    vaultQuoteView.minimum !== null && !entryLossTooHigh && !chain.pending && chain.vaultUnsettledStakes === "0" &&
    (vaultMode === "deposit" ? hasDepositFunds : chain.positionShares !== null && vaultAtomic <= BigInt(chain.positionShares)));
  const vaultActionHint = !wallet.connected ? "Connect your wallet to continue."
    : !chain.ready ? chain.error || "Vault unavailable."
    : !chain.vaultAbiReady ? "Vault upgrade pending; transactions are paused."
    : chain.vaultUnsettledStakes === null ? "Vault state unavailable."
    : chain.vaultUnsettledStakes !== "0" ? "Deposits and withdrawals resume after all bets settle or refund."
    : chain.vaultQuoteError || vaultQuoteView.error
    || (vaultMode === "deposit" && validVaultAmount && !hasDepositFunds ? "Keep 0.01 SOL for fees and rent." : null)
    || (vaultMode === "withdraw" && vaultAtomic !== null && chain.positionShares !== null && vaultAtomic > BigInt(chain.positionShares) ? "Not enough shares." : null);
  const network = process.env.NEXT_PUBLIC_SOLANA_NETWORK || "devnet";
  const explorerSuffix = network === "mainnet-beta" ? "" : `?cluster=${encodeURIComponent(network)}`;
  const actionHint = v4GameEnabled ? "Wallet bets are paused in V4. Use Play Balance."
    : !chain.ready
    ? chain.error || "Set a deployed program ID and connect a wallet to enable transactions."
    : !wallet.connected
      ? "Connect a wallet to place a bet."
    : pendingInvite
      ? "Review or dismiss the saved invite before betting. Linking is a separate action."
    : !live
        ? "Waiting for a fresh engine slot. Existing bets can still be managed on-chain."
        : round?.phase !== "betting"
          ? "Betting opens when the next round is committed."
          : betCutoffReached
            ? "The observed slot has reached the betting cutoff. Wait for the next round."
          : hasPendingBet
            ? "A signed bet for this round is being checked. Avoid sending a duplicate wager."
          : chain.betQueryError
            ? "Wallet bets could not be read. Refresh on-chain positions to retry."
          : !validStake
            ? "Bet between 0.01 and 10 SOL."
            : !validCap
              ? "Choose a cashout cap within this round's reachable range."
            : chain.walletLamports === null
              ? "Wallet balance is unavailable. Wait for RPC recovery or refresh your wallet."
            : !hasBetFunds
              ? "Keep 0.01 SOL in your wallet for fees and account rent."
          : chain.pending
            ? "Check your wallet; the bet counts only after it lands on-chain before the start slot."
            : "Confirm the bet in your wallet before the start slot.";

  function discardInvite() {
    clearPendingReferral();
    setPendingInvite(null);
    setFeedback({ tone: "success", message: "Saved invite removed. This wager will not use it." });
  }

  async function submitBet() {
    if (!canBet || !round?.startSlot || !round.endSlot || targetBps === null) return;
    assertWagerModeAvailable("standard", "wallet", null);
    if (readPendingReferral()) {
      setPendingInvite(readPendingReferral());
      setFeedback({ tone: "error", message: "Review or dismiss the saved invite before betting." });
      return;
    }
    try {
      const signature = await chain.placeBet({ amountSol: betAmount, maxCashoutBps: targetBps, roundId: round.id, expectedCommitment: round.commitment, expectedStartSlot: round.startSlot, expectedEndSlot: round.endSlot });
      setFeedback({ tone: "success", message: `Bet submitted to Solana; checking confirmation: ${shortAddress(signature, 8)}` });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Could not place bet.";
      const signedUnknown = error instanceof UnknownSignedTransactionError;
      setFeedback({ tone: "error", signature: signedUnknown ? error.signature : undefined,
        message: signedUnknown ? `The wager was signed, but the RPC cannot confirm submission yet. Check ${shortAddress(error.signature, 8)} before retrying.`
          : message });
    }
  }

  async function submitPositionAction(action: "cashout" | "settle" | "refund", address: string) {
    try {
      const signature = action === "cashout" ? await chain.cashout(address) : action === "settle" ? await chain.settleBet(address) : await chain.refundBet(address);
      setFeedback({ tone: "success", message: `${action === "cashout" ? "Cashout submitted; checking confirmation" : action === "settle" ? "Bet settled" : "Bet refunded"}: ${shortAddress(signature, 8)}` });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Transaction failed.";
      const signedUnknown = error instanceof UnknownSignedTransactionError;
      setFeedback({ tone: /^Bet already (?:settled|refunded)/.test(message) ? "success" : "error",
        signature: signedUnknown ? error.signature : undefined,
        message: signedUnknown ? `The ${action === "cashout" ? "cashout" : action === "settle" ? "settlement" : "refund"} was signed, but RPC acknowledgement is unknown. Check ${shortAddress(error.signature, 8)} before trying again.` : message });
    }
  }

  async function submitVault() {
    if (!canVault || vaultQuoteView.minimum === null) return;
    try {
      const signature = vaultMode === "deposit"
        ? await chain.deposit(vaultAmount, vaultQuoteView.minimum)
        : await chain.withdraw(vaultAmount, vaultQuoteView.minimum);
      await Promise.all([chain.refresh(), refreshVault()]);
      setVaultAmount("");
      setFeedback({ tone: "success", message: `${vaultMode === "deposit" ? "Deposit" : "Withdrawal"} confirmed: ${shortAddress(signature, 8)}` });
    } catch (error) {
      setFeedback({ tone: "error", message: error instanceof Error ? error.message : "Vault transaction failed." });
    }
  }

  const recent = useMemo(() => rounds.filter((item) => item.phase === "revealed" || item.phase === "refunded").slice(0, 12), [rounds]);
  const unsettledReceipts = mode === "game" ? chain.submissions.filter((item) => item.status === "submitted" || item.status === "unknown" || item.status === "failed" ||
    item.kind === "bet" && item.status === "confirmed" && !chain.activeBets.some((bet) => bet.address === item.address)) : [];
  const recentResultPending = mode === "game" && chain.submissions.some((item) => item.kind === "bet" && item.status !== "failed" &&
    !chain.activeBets.some((bet) => bet.address === item.address) &&
    !chain.settledReceipts.some((receipt) => receipt.address === item.address));
  const priorityCashout = round?.phase === "live" && chain.activeBets.some((bet) => {
    if (bet.roundId !== round.id || bet.roundState !== 0 || bet.requestedBps !== 0) return false;
    const window = cashoutWindow(bet.startSlot, bet.endSlot, bet.maxCashoutBps);
    return window !== null && cashoutWindowPhase(window, observedSlot) === "open";
  });
  const showWalletCashout = playMode === "wallet" || chain.activeBets.length > 0 || unsettledReceipts.length > 0;
  const cashoutPanel = (
    <section className={`cashout-panel panel ${priorityCashout ? "cashout-priority" : ""}`} aria-labelledby="cashout-heading">
      <div className="cashout-panel-header"><div><h2 id="cashout-heading">Your bet</h2><p>Cashout must land during flight. Winning requests pay automatically after reveal.</p></div>{wallet.connected && <button type="button" className="text-button" disabled={!chain.ready || chain.pending} onClick={() => void chain.refresh()}>Refresh <ArrowRight size={14} /></button>}</div>
      {chain.betQueryError && <p className="position-error" role="alert">Wallet bet lookup is incomplete: {chain.betQueryError}</p>}
      {chain.activeBets.length === 0 && !chain.betQueryError && <p className="position-empty">{wallet.connected ? recentResultPending ? "Checking your bet on-chain…" : "No open bets." : "Connect a wallet to see your bets."}</p>}
      {chain.activeBets.length > 0 && <div className="positions-list"><div className="positions-heading">OPEN BETS <span>{chain.activeBets.length}</span></div>{chain.activeBets.map((position) => {
        const cashoutPending = chain.pendingCashoutAddresses.includes(position.address);
        const positionWindow = cashoutWindow(position.startSlot, position.endSlot, position.maxCashoutBps);
        const windowPhase = positionWindow ? cashoutWindowPhase(positionWindow, observedSlot) : "unknown";
        const canRequest = Boolean(chain.ready && !chain.pending && !cashoutPending && windowPhase === "open" &&
          isCashoutWindowOpen(position, chain.chainSlot));
        const settlement = positionSettlement(position);
        const recovering = position.roundState === 1 || position.roundState === 2;
        const status = position.roundState < 0 ? "Reading round state"
          : position.roundState === 0 && position.requestedBps > 0 ? `Cashout recorded at ${formatMultiplier(position.requestedBps, 4)}`
          : position.roundState === 0 && cashoutPending ? "Cashout signed · checking chain"
          : position.roundState === 0 && windowPhase === "before" ? "Cashout opens when the flight starts"
          : position.roundState === 0 && windowPhase === "closed" ? "Cashout window closed"
          : position.roundState === 0 && windowPhase === "unknown" ? "Checking cashout slot"
          : position.roundState === 0 ? "Cashout available during flight"
          : settlement.status === "win" ? `Win confirmed · ${formatSol(settlement.payoutLamports, 9)} SOL payout pending`
          : settlement.status === "loss" ? "Result revealed · no winning cashout"
          : settlement.status === "refund" ? `Round cancelled · ${formatSol(settlement.payoutLamports, 9)} SOL refund pending`
          : "Result on-chain · settlement pending";
        const statusDetail = position.roundState === 0 && position.requestedBps > 0
          ? "Wins only if the revealed crash reaches your quote. Payout is automatic."
          : recovering ? "Settlement is automatic; there is no claim deadline."
          : "Your cashout must execute by the last eligible slot.";
        return <div className="position-item" key={position.address}>
          <div className="position-item-main"><div><strong>Round {position.roundId === "?" ? "unknown" : `#${position.roundId}`}</strong><span>{shortAddress(position.address, 5)}</span></div><strong>{formatSol(position.stakeLamports)} SOL</strong></div>
          <div className={`position-status ${settlement.status === "win" || settlement.status === "refund" ? "is-payout" : ""}`} role="status"><strong>{status}</strong><span>{statusDetail}</span></div>
          {position.roundState === 0 && position.requestedBps === 0 && positionWindow && <CashoutDeadline window={positionWindow} capBps={position.maxCashoutBps} observedSlot={observedSlot} source={observedSlotSource} compact />}
          {position.roundState === 0 && position.requestedBps === 0 && <button disabled={!canRequest || chain.pending} onClick={() => void submitPositionAction("cashout", position.address)}>{cashoutPending ? "Cashout signed · checking chain" : windowPhase === "before" ? "Flight not open" : windowPhase === "closed" ? "Cap window closed" : windowPhase === "unknown" ? "Checking chain slot" : "Cash out · approve in wallet"}<ArrowUpRight size={14} /></button>}
          {recovering && <details className="position-recovery"><summary>{settlement.status === "loss" ? "Settlement delayed? Recovery option" : "Payment delayed? Recovery option"}</summary><p>Settlement is automatic in normal operation. Anyone can trigger the on-chain {position.roundState === 2 ? "refund" : "settlement"} if the engine stalls; doing so requires a transaction fee, but no new bet or cashout decision.</p><button type="button" disabled={!chain.ready || chain.pending} onClick={() => void submitPositionAction(position.roundState === 2 ? "refund" : "settle", position.address)}>Trigger {position.roundState === 2 ? "refund" : "settlement"}<ArrowUpRight size={14} /></button></details>}
        </div>;
      })}</div>}
      {chain.settledReceipts.length > 0 && <div className="settlement-history" aria-label="Recent on-chain bet results">
        <div className="settlement-history-heading"><strong>YOUR RESULTS</strong><span>This tab · 24 hours</span></div>
        {chain.settledReceipts.slice(0, 3).map((receipt) => <div className={`settlement-receipt result-${receipt.result}`} key={receipt.address}>
          <div className="settlement-receipt-title"><strong>Round #{receipt.roundId}</strong><span>{receipt.result === "win" ? "WIN PAID" : receipt.result === "refund" ? "REFUND PAID" : receipt.result === "loss" ? "BET SETTLED" : "PAYOUT MISMATCH"}</span></div>
          <div className="settlement-receipt-value">{receipt.result === "mismatch" ? "Review on-chain payout" : `${formatSol(receipt.payoutLamports, 9)} SOL ${receipt.result === "loss" ? "returned" : "to wallet"}`}</div>
          <p>{receipt.result === "mismatch"
            ? `Bet account records ${formatSol(receipt.payoutLamports, 9)} SOL; round math gives ${formatSol(receipt.expectedPayoutLamports, 9)} SOL. Verify before relying on this result.`
            : receipt.result === "win" ? `Cashout ${formatMultiplier(receipt.requestedBps, 4)} · crash ${formatMultiplier(receipt.crashBps, 4)}`
            : receipt.result === "refund" ? "Round refunded."
            : `Crashed at ${formatMultiplier(receipt.crashBps, 4)} · no winning cashout.`}</p>
          <div className="settlement-receipt-links"><Link href={`/fairness?round=${encodeURIComponent(receipt.roundId)}&bet=${encodeURIComponent(receipt.address)}`}>Verify payout <ArrowUpRight size={13} /></Link><a href={`https://explorer.solana.com/address/${receipt.address}${explorerSuffix}`} target="_blank" rel="noreferrer">Bet account <ExternalLink size={13} /></a></div>
        </div>)}
      </div>}
    </section>
  );

  return (
    <div className="site-frame">
      <SiteHeader live={live} />
        <main id="main-content" tabIndex={-1} className={`content ${mode === "vault" ? "vault-content" : "game-content"}`}>
          {feedback && <div className={`toast ${feedback.tone}`} role={feedback.tone === "error" ? "alert" : "status"}><span>{feedback.message}{feedback.signature && <a href={`https://explorer.solana.com/tx/${feedback.signature}${explorerSuffix}`} target="_blank" rel="noreferrer">Open transaction <ExternalLink size={13} /></a>}</span><button onClick={() => setFeedback(null)} aria-label="Dismiss"><X size={15} /></button></div>}
          {mode === "game" && !live && (
            <div className="offline-banner" role="status"><Radio size={16} aria-hidden="true" /><span>{engineNoticeTitle}</span>{pausedReason && <p>{pausedReason}</p>}{!paused && <p>{connectionStatus === "connecting" ? "Loading round…" : "New bets paused. Open bets remain on-chain."}</p>}</div>
          )}
          <PrototypeNotice />

          {unsettledReceipts.length > 0 && <aside className="transaction-receipts" aria-label="Signed transaction status">
            {unsettledReceipts.slice(-3).map((item) => <div className={`transaction-receipt ${item.status === "unknown" ? "is-unknown" : ""}`} key={item.signature}>
              <span>{item.kind === "bet" ? `ROUND #${item.roundId} BET` : `ROUND #${item.roundId} CASHOUT`}</span>
              <strong>{item.status === "unknown" ? "Signed; confirmation unknown" : item.status === "failed" ? "Transaction failed on-chain" : item.status === "confirmed" ? "Confirmed; locating on-chain position" : "Signed; checking chain"}</strong>
              <a href={`https://explorer.solana.com/tx/${item.signature}${explorerSuffix}`} target="_blank" rel="noreferrer">View {shortAddress(item.signature, 6)} <ExternalLink size={13} /></a>
            </div>)}
          </aside>}

          {mode === "game" && pendingInvite && <aside className="game-invite-notice" aria-label="Pending referral invite">
            <div className="game-invite-icon"><Link2 size={19} /></div>
            <div className="game-invite-copy"><span>INVITE / {pendingInvite.code}</span><strong>Choose before betting</strong><p>Review the invite separately or remove it to play this round. A URL alone does not bind your wallet.</p></div>
            <div className="game-invite-actions"><Link href="/referrals">Review invite</Link><button type="button" onClick={discardInvite} disabled={chain.pending}>Play without invite</button></div>
          </aside>}

          {mode === "game" && <>
          <section className="page-heading game-page-heading" id="crash"><h1>Crash</h1></section>

          {priorityCashout && cashoutPanel}
          <p className="game-flow-summary">Bet before takeoff <span>→</span> Cash out during flight <span>→</span> Winning payouts settle automatically</p>

          <section className="game-grid">
            <div className="game-panel panel">
              <div className="panel-header game-panel-header">
                <h2>Round {round ? `#${round.id}` : "—"}</h2>
                <span className={`live-ring ${live ? "" : "idle"}`} aria-label={live ? "Engine live" : paused ? "Game paused" : "Engine unavailable"} title={live ? "Engine live" : paused ? "Game paused" : "Engine unavailable"} />
              </div>
              <CrashGraph round={round} multiplierBps={state?.multiplierBps || 10_000} ticks={ticks} connected={live} connecting={connectionStatus === "connecting" || connectionStatus === "reconnecting"} paused={paused} currentSlot={state?.currentSlot || null} countdown={<RoundCountdown phase={round?.phase === "betting" ? "betting" : "intermission"} startSlot={round?.startSlot} currentSlot={state?.currentSlot} nextRoundEarliestSlot={state?.nextRoundEarliestSlot} serverTime={state?.serverTime} connected={live} />} />
              <div className="graph-footer">{round?.phase !== "revealed" && round?.phase !== "refunded" && <div><span className="legend-dot" /> {round?.phase === "live" ? "Cashout uses the execution slot" : round?.phase === "settling" ? "Outcome sealed until reveal" : round?.phase === "betting" ? "Outcome sealed before betting" : "Awaiting commitment"}</div>}<div>Commit <span className="mono">{round?.commitment ? shortAddress(round.commitment, 7) : "—"}</span><CopyButton value={round?.commitment} /></div></div>
            </div>

            <div className="bet-panel panel" aria-label="Play controls">
              <div className="panel-header bet-panel-header"><h2>Play</h2></div>
              {v4GameEnabled && <div className={pageStyles.playMode} role="group" aria-label="Play controls"><button type="button" aria-pressed={playMode === "balance"} onClick={() => setPlayMode("balance")}>Play Balance</button><button type="button" aria-pressed={playMode === "wallet"} onClick={() => setPlayMode("wallet")}>Wallet recovery</button></div>}
              <div className={playStyles.walletPane} hidden={playMode !== "wallet"}>
              {v4GameEnabled ? <p className="bet-prep-state">New bets use Play Balance. Existing wallet bets can be managed here.</p> : <>
              {round?.phase !== "betting" && <p className="bet-prep-state">{round?.phase === "live" ? "Flight in progress." : "Waiting for the next round."}</p>}
              <details className="bet-prep-details" ref={betPrepRef}>
                <summary>{round?.phase === "betting" ? "Amount & cashout cap" : "Set amount & cap"}</summary>
              <label className="field-label" htmlFor="bet-amount">AMOUNT <span>{wallet.connected && chain.walletLamports !== null ? `${formatSol(chain.walletLamports, 3)} SOL IN WALLET` : "SOL"}</span></label>
              <div className="input-shell amount-input"><span className="sol-orb">◎</span><input id="bet-amount" type="number" min="0.01" max="10" step="0.001" inputMode="decimal" value={betAmount} onChange={(event) => setBetAmount(event.target.value)} /><span className="input-unit">SOL</span></div>
              <div className="quick-values"><button onClick={() => setBetAmount("0.01")}>0.01</button><button onClick={() => setBetAmount("0.05")}>0.05</button><button onClick={() => setBetAmount("0.10")}>0.10</button><button onClick={() => setBetAmount("0.50")}>0.50</button></div>
              <label className="field-label target-label" htmlFor="target-multiplier">CASHOUT CAP <span>×</span></label>
              <div className="input-shell target-input"><TrendingUp size={17} /><input id="target-multiplier" type="number" min="1.0103" max={maxReachableBps ? maxReachableBps / 10_000 : 100} step="0.0001" inputMode="decimal" value={target} onChange={(event) => setTarget(event.target.value)} /><span className="input-unit">×</span></div>
              {round?.phase === "betting" ? <>
                <button type="button" className="full-flight-button" disabled={maxReachableBps === null} onClick={() => maxReachableBps !== null && setTarget((maxReachableBps / 10_000).toFixed(4))}>Full flight · {formatMultiplier(maxReachableBps, 4)}</button>
                <p className={`field-explainer ${targetBps === null || (maxReachableBps !== null && targetBps > maxReachableBps) ? "invalid-target" : ""}`}>Cap limits when you can request cashout. It does not cash out automatically.</p>
                {selectedWindow && targetBps !== null ? <CashoutDeadline window={selectedWindow} capBps={targetBps} observedSlot={observedSlot} source={observedSlotSource} /> : <p className="cashout-deadline-unavailable">Enter a reachable cap to see its last eligible cashout slot.</p>}
                <div className="payout-row"><div><span>UP TO</span><strong>{projected !== null ? `${formatSol(projected, 9)} SOL` : "—"}</strong></div><ArrowUpRight size={21} /></div>
                <div className={`bet-cutoff-callout ${betCutoffReached ? "is-closed" : ""}`}><Clock3 size={16} /><p><strong>{betCutoffReached ? "BETTING CLOSED" : `BET MUST EXECUTE BEFORE SLOT ${round?.startSlot || "—"}`}</strong><span>Wallet approval and chain inclusion must finish before then.</span></p></div>
                <button className="primary-button" disabled={!canBet} onClick={submitBet}>{chain.pending ? "Confirm in wallet..." : "Place bet · approve in wallet"}<ArrowUpRight size={18} /></button>
                <p className="action-hint">Standard wager · no referral payout.</p>
                {(!canBet || pendingInvite) && <p className="action-hint">{actionHint}</p>}
              </> : <p className="bet-prep-hint">Cap and cutoff update when betting opens. No wager until wallet approval.</p>}
              </details>
              </>}
              </div>
              <div className={playStyles.playPane} hidden={playMode !== "balance"}>
                {v4GameEnabled ? <V4PlayBalancePanel key={wallet.publicKey?.toBase58() || "disconnected"} round={round} live={live} active={playMode === "balance"} observedSlot={observedSlot} betAmount={betAmount} setBetAmount={setBetAmount} target={target} setTarget={setTarget} maxReachableBps={maxReachableBps} pendingInvite={Boolean(pendingInvite)} walletLamports={chain.walletLamports} />
                  : <PlayBalancePanel key={wallet.publicKey?.toBase58() || "disconnected"} round={round} live={live} observedSlot={observedSlot} betAmount={betAmount} setBetAmount={setBetAmount} target={target} setTarget={setTarget} maxReachableBps={maxReachableBps} pendingInvite={Boolean(pendingInvite)} />}
              </div>
            </div>
            <div className="history-panel panel"><div className="panel-header"><h2>Recent rounds</h2><button type="button" className="text-button" aria-expanded={historyOpen} aria-controls="recent-rounds" disabled={recent.length <= 5 && !historyOpen} onClick={() => setHistoryOpen(!historyOpen)}>{historyOpen ? "Show less" : "Show more"}<ChevronRight size={15} aria-hidden="true" /></button></div>{recent.length === 0 ? <div id="recent-rounds" className="history-list"><div className="empty-state">Results appear after reveal or refund.</div></div> : <ul id="recent-rounds" className="history-list">{recent.slice(0, historyOpen ? 12 : 5).map((item) => <li key={item.id}><Link className="history-row" href={`/fairness?round=${encodeURIComponent(item.id)}`} aria-label={`Verify round ${item.id}, ${item.phase === "refunded" ? "refunded" : `reported crash ${formatMultiplier(item.crashMultiplierBps)}`}, on-chain`}><div className="round-icon"><Activity size={16} aria-hidden="true" /></div><div><strong>Round #{item.id}</strong><span>{formatTime(item.revealedAt)}</span></div><span className={`history-multiplier ${item.phase === "refunded" ? "refund" : (item.crashMultiplierBps || 0) >= 20_000 ? "green" : ""}`}>{item.phase === "refunded" ? "REFUND" : formatMultiplier(item.crashMultiplierBps)}</span><ArrowUpRight className="history-verify-icon" size={14} aria-hidden="true" /></Link></li>)}</ul>}</div>
          </section>

          {!priorityCashout && showWalletCashout && cashoutPanel}
          </>}

          {mode === "vault" && <>
          <section className="page-heading vault-page-heading"><div><h1>Bankroll<span className="heading-period">.</span></h1><p>Deposit SOL for a share of game gains and losses.</p></div></section>
          <section className="bankroll-section" id="bankroll" aria-label="Manage shares">
            <div className="vault-grid">
              <div className={`vault-action panel ${pageStyles.vaultControls}`}>
                <div className="vault-position-summary"><span>Your shares</span><strong>{wallet.connected
                  ? chain.positionShares === null ? "Checking…" : `${formatSol(chain.positionShares)} shares`
                  : "Connect wallet"}</strong></div>
                <div className="vault-tabs" role="group" aria-label="Bankroll action"><button type="button" disabled={chain.pending} aria-pressed={vaultMode === "deposit"} className={vaultMode === "deposit" ? "selected" : ""} onClick={() => {setVaultMode("deposit"); setVaultAmount("");}}><ArrowDownLeft size={16} aria-hidden="true" /> Deposit</button><button type="button" disabled={chain.pending} aria-pressed={vaultMode === "withdraw"} className={vaultMode === "withdraw" ? "selected" : ""} onClick={() => {setVaultMode("withdraw"); setVaultAmount("");}}><ArrowUpRight size={16} aria-hidden="true" /> Withdraw</button></div>
                <form className="vault-form-body" onSubmit={(event) => { event.preventDefault(); if (canVault) void submitVault(); }}><label className="field-label" htmlFor="vault-amount">{vaultMode === "deposit" ? "DEPOSIT AMOUNT" : "SHARES TO REDEEM"}<span>{vaultMode === "deposit" ? "SOL" : "SHARES"}</span></label>
                  <div className="input-shell vault-input"><span className="sol-orb" aria-hidden="true">{vaultMode === "deposit" ? "◎" : "◈"}</span><input id="vault-amount" type="text" inputMode="decimal" autoComplete="off" required disabled={chain.pending} aria-invalid={Boolean(vaultAmount.trim() && !validVaultAmount)} aria-describedby={`vault-wallet-balance${vaultActionHint ? " vault-action-status" : ""}${vaultAmount.trim() && !validVaultAmount ? " vault-amount-error" : ""}`} placeholder="0.00" value={vaultAmount} onChange={(event) => setVaultAmount(event.target.value)} /><button type="button" className="max-button" aria-label={vaultMode === "deposit" ? "Use wallet balance minus 0.01 SOL for fees and rent" : "Use all vault shares"} disabled={chain.pending || !wallet.connected || (vaultMode === "deposit" ? chain.walletLamports === null : chain.positionShares === null)} onClick={() => setVaultAmount(vaultMode === "deposit" ? chain.walletLamports ? atomicInput(BigInt(chain.walletLamports) > 10_000_000n ? BigInt(chain.walletLamports) - 10_000_000n : 0n) : "" : chain.positionShares ? atomicInput(BigInt(chain.positionShares)) : "")}>MAX</button></div>
                  <div id="vault-wallet-balance" className="vault-wallet-row"><span>{vaultMode === "deposit" ? "Wallet balance" : "Your vault shares"}</span><strong>{vaultMode === "deposit" ? `${formatSol(chain.walletLamports)} SOL` : chain.positionShares === null ? "—" : formatSol(chain.positionShares)}</strong></div>
                  {vaultAmount.trim() && !validVaultAmount && <p id="vault-amount-error" className="vault-action-status" role="status">Enter an amount greater than zero, with at most nine decimal places.</p>}
                  {validVaultAmount && chain.vaultAbiReady && <div className="vault-quote-preview" aria-live="polite">
                    {vaultQuoteView.quoted !== null && vaultQuoteView.minimum !== null ? <>
                      <div><span>ESTIMATED {vaultMode === "deposit" ? "SHARES" : "SOL OUT"}</span><strong>{formatSol(vaultQuoteView.quoted, 9)} {vaultMode === "deposit" ? "shares" : "SOL"}</strong></div>
                      <div><span>MINIMUM RECEIVED</span><strong>{formatSol(vaultQuoteView.minimum, 9)} {vaultMode === "deposit" ? "shares" : "SOL"}</strong></div>
                      {vaultMode === "deposit" && vaultQuoteView.immediateRedeemable !== null && <p>Redeem now: ~{formatSol(vaultQuoteView.immediateRedeemable, 9)} SOL. Quote allows 0.5% movement.</p>}
                    </> : <p role={vaultQuoteView.error || chain.vaultQuoteError ? "alert" : "status"}>{vaultQuoteView.error || chain.vaultQuoteError || "Reading the current vault exchange rate…"}</p>}
                  </div>}
                  {entryLossTooHigh && <p className="vault-entry-warning" role="alert">Immediate redemption would return under 99% of this deposit. Deposits are paused.</p>}
                  <button type="submit" className="secondary-button" disabled={!canVault}>{chain.pending ? "Confirm in wallet..." : vaultMode === "deposit" ? "Deposit SOL" : "Withdraw shares"}<ArrowRight size={17} aria-hidden="true" /></button>
                  {vaultActionHint && <p id="vault-action-status" className="vault-action-status" role="status">{vaultActionHint}</p>}
                </form>
              </div>
              <section className={`vault-overview panel ${pageStyles.vaultOverview}`} aria-labelledby="vault-equity-heading" aria-describedby="vault-snapshot-source">
                <div className="vault-overview-top"><div><h2 id="vault-equity-heading">Vault equity</h2></div><div className="vault-icon"><Landmark size={23} aria-hidden="true" /></div></div>
                <p id="vault-snapshot-source" className={pageStyles.snapshotSource}>{vault ? `Advisory engine snapshot${vault.slot ? ` · slot ${vault.slot}` : ""}. Values may lag chain state.` : "Engine snapshot unavailable. Confirmed account checks appear below."}</p>
                <div className="vault-big-number">{vault?.stakerNavLamports !== undefined ? formatSol(vault.stakerNavLamports, 2) : "—"}<span> SOL</span></div>
                <div className="vault-rule" />
                <div className="vault-stat-row"><span>Gross balance</span><strong>{vault?.vaultLamports !== undefined ? `${formatSol(vault.vaultLamports)} SOL` : "—"}</strong></div>
                <div className="vault-stat-row"><span>Reserved payouts</span><strong>{vault?.lockedExposureLamports !== undefined ? `${formatSol(vault.lockedExposureLamports)} SOL` : "—"}</strong></div>
                <div className="vault-stat-row"><span>Total shares</span><strong>{vault?.shareSupply !== undefined ? formatSol(vault.shareSupply) : "—"}</strong></div>
                <div className="vault-callout"><ShieldCheck size={17} aria-hidden="true" /><span>Shares gain or lose value with settled play. Withdrawals wait for free SOL and settled bets. <Link href="/docs#bankroll">How it works <ArrowUpRight size={12} aria-hidden="true" /></Link></span></div>
              </section>
            </div>
          </section>
          <BankrollMetricsPanel positionShares={chain.positionShares} programId={chain.programId} />
          </>}

          <div className="page-footer"><a href={chain.programId ? `https://explorer.solana.com/address/${chain.programId}${explorerSuffix}` : "/fairness"} target={chain.programId ? "_blank" : undefined} rel="noreferrer">Program {shortAddress(chain.programId)} <ExternalLink size={13} /></a></div>
        </main>
      <SiteFooter />
    </div>
  );
}
