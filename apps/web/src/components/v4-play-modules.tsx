"use client";

import { ArrowUpRight, RefreshCw } from "lucide-react";
import { formatMultiplier, formatSol } from "@/lib/format";
import styles from "./play-balance-panel.module.css";

type Change = (value: string) => void;

export function V4FundsModule(props: {
  balance: bigint | null; walletLamports: string | null;
  loaded: boolean; ready: boolean;
  sessionStatus: string; sessionSummary: string | null;
  fundAmount: string; onFundAmount: Change;
  maxStake: string; onMaxStake: Change;
  budget: string; onBudget: Change;
  duration: string; onDuration: Change;
  busy: string | null; canFund: boolean; canEnable: boolean;
  canRevoke: boolean; onFund: () => void; onEnable: () => void;
  onRevoke: () => void; onRefresh: () => void;
}) {
  const hasFunds = props.balance !== null && props.balance > 0n;
  const needsApproval = ["Enable play", "Expired", "Limit reached",
    "Approve this tab"].includes(props.sessionStatus);
  return <section className={`${styles.module} ${props.ready ? styles.readyFunds : styles.fundsModule}`} aria-labelledby="v4-funds-title" id="play-funds">
    <div className={styles.moduleHead}><h3 id="v4-funds-title">Play funds</h3><span>01</span></div>
    <div className={styles.balanceLine}><strong>{hasFunds ? formatSol(props.balance!, 4) : props.loaded ? "0.0000" : "—"}<small> SOL</small></strong><span>Available to play</span></div>
    <div className={styles.statusLine}><span>Play access</span><strong>{props.sessionStatus}</strong><button type="button" onClick={props.onRefresh} aria-label="Refresh Play Balance"><RefreshCw size={14} /></button></div>
    {props.sessionSummary && <p className={styles.microcopy}>{props.sessionSummary}</p>}
    {hasFunds && needsApproval && <button type="button" className={styles.primary} disabled={!props.canEnable} onClick={props.onEnable}>{props.busy === "authorize" ? "Confirm in wallet…" : "Enable play"}<ArrowUpRight size={16} /></button>}
    <details className={styles.subModule} open={!hasFunds}>
      <summary>{hasFunds ? "Add SOL" : "Add SOL to start"}</summary>
      <p className={styles.microcopy}>Wallet: {props.sessionStatus === "Connect wallet"
        ? "connect to see balance" : props.walletLamports === null
          ? "checking…" : `${formatSol(props.walletLamports, 4)} SOL`}</p>
      <label htmlFor="v4-fund">Amount</label>
      <div className={styles.inputRow}><input id="v4-fund" type="number" min="0.001" step="0.001" inputMode="decimal" value={props.fundAmount} onChange={(event) => props.onFundAmount(event.target.value)} /><span>SOL</span></div>
      <button type="button" className={styles.secondaryAction} disabled={!props.canFund} onClick={props.onFund}>{props.busy === "fund-authorize" ? "Confirm in wallet…" : "Add SOL & enable play"}</button>
    </details>
    <details className={styles.advanced}><summary>Spending limits</summary>
      <div className={styles.limitGrid}><label>Maximum per bet (SOL)<input type="number" min="0.01" max="10" step="0.01" inputMode="decimal" value={props.maxStake} onChange={(event) => props.onMaxStake(event.target.value)} /></label><label>Total bet allowance (SOL)<input type="number" min="0.01" step="0.01" inputMode="decimal" value={props.budget} onChange={(event) => props.onBudget(event.target.value)} /></label><label>Access duration<select value={props.duration} onChange={(event) => props.onDuration(event.target.value)}><option value="3000">About 20 minutes</option><option value="12000">About 80 minutes</option><option value="20000">About 2 hours</option></select></label></div>
      <p className={styles.microcopy}>Spending limits cap wagers. The play key can bet and request cashout while access is valid; it cannot withdraw SOL. It stays in this tab when you visit another PARABOLA page. Reloading, closing the tab, disconnecting, or changing wallet or network requires another approval.</p>
      {hasFunds && props.sessionStatus === "Ready" && <button type="button" className={styles.textButton} disabled={!props.canEnable} onClick={props.onEnable}>Change limits</button>}
      {props.canRevoke && <button type="button" className={styles.textButton} disabled={!!props.busy} onClick={props.onRevoke}>Revoke play access</button>}
    </details>
  </section>;
}

export function V4BetModule(props: {
  ready: boolean; live: boolean;
  amount: string; onAmount: Change; cap: string; onCap: Change;
  maxReachableBps: number | null; phase: string | null;
  clickSlotsLeft: bigint | null; queuedRoundId: bigint | null;
  canPlace: boolean; canQueue: boolean; busy: string | null;
  blockedReason: string; onPlace: () => void; onQueue: () => void;
  onCancelQueue: () => void;
}) {
  const queued = props.queuedRoundId !== null;
  const clickOpen = props.phase === "betting" && props.clickSlotsLeft !== null && props.clickSlotsLeft > 0n;
  return <section className={`${styles.module} ${props.ready ? styles.readyBet : styles.betModule}`} aria-labelledby="v4-bet-title" id="place-bet">
    <div className={styles.moduleHead}><h3 id="v4-bet-title">Bet</h3><span>02</span></div>
    <div className={styles.betFields}><label htmlFor="v4-stake">Amount</label><div className={styles.inputRow}><input id="v4-stake" type="number" min="0.01" max="10" step="0.001" inputMode="decimal" value={props.amount} disabled={queued} onChange={(event) => props.onAmount(event.target.value)} /><span>SOL</span></div><label htmlFor="v4-cap">Cashout limit</label><div className={styles.inputRow}><input id="v4-cap" type="number" min="1.0103" step="0.0001" inputMode="decimal" placeholder="Wait for round" value={props.cap} disabled={queued} onChange={(event) => props.onCap(event.target.value)} /><span>×</span></div></div>
    {props.phase === "betting" && props.maxReachableBps !== null && !queued && <button type="button" className={styles.textButton} onClick={() => props.onCap((props.maxReachableBps! / 10_000).toFixed(4))}>Use full flight · {formatMultiplier(props.maxReachableBps, 4)}</button>}
    <p className={styles.microcopy}>You choose when to cash out. The limit only sets the latest eligible quote.</p>
    {queued ? <div className={styles.queueStatus} role="status"><strong>Bet queued for round #{props.queuedRoundId!.toString()}</strong><span>One attempt at the amount and limit shown. Keep this tab open.</span><button type="button" onClick={props.onCancelQueue}>Cancel queued bet</button></div>
      : <><div className={styles.deadline} aria-live="polite">{!props.live ? "Waiting for the game" : props.phase === "betting" ? props.clickSlotsLeft === null ? "Checking bet deadline…" : props.clickSlotsLeft > 0n ? <>Bet closes in <strong>{props.clickSlotsLeft.toString()} slots</strong> (~{Math.max(1, Math.ceil(Number(props.clickSlotsLeft) * 0.4))}s)</> : "Betting closed for this round" : "Queue one bet for the next round"}</div>
        <button type="button" className={styles.primary} disabled={props.busy === "place" || (clickOpen ? !props.canPlace : !props.canQueue)} onClick={clickOpen ? props.onPlace : props.onQueue}>{props.busy === "place" ? "Checking bet…" : !props.live ? "Game paused" : clickOpen ? "Place bet" : "Bet next round"}<ArrowUpRight size={16} /></button>
        {props.busy === "place" ? <p className={styles.microcopy}>Checking this bet. Do not click again.</p> : !props.canPlace && !props.canQueue && <p className={styles.microcopy}>{props.blockedReason}</p>}
      </>}
  </section>;
}

export function V4WithdrawModule(props: {
  balance: bigint | null; amount: string; onAmount: Change;
  onMax: () => void; onWithdraw: () => void;
  disabled: boolean; busy: string | null;
}) {
  return <details className={`${styles.module} ${styles.withdrawModule}`} id="play-withdraw">
    <summary>Withdraw SOL <span>03</span></summary>
    <p className={styles.microcopy}>Return unused Play Balance to your wallet. Wallet approval is required.</p>
    <label htmlFor="v4-withdraw">Amount</label>
    <div className={styles.inputRow}><input id="v4-withdraw" type="number" min="0.000000001" step="any" inputMode="decimal" value={props.amount} onChange={(event) => props.onAmount(event.target.value)} /><button type="button" onClick={props.onMax} disabled={!props.balance}>MAX</button></div>
    <button type="button" className={styles.secondaryAction} disabled={props.disabled} onClick={props.onWithdraw}>{props.busy === "withdraw" ? "Confirm in wallet…" : "Withdraw to wallet"}</button>
  </details>;
}
