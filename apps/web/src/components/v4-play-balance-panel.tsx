"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { ArrowUpRight, RefreshCw } from "lucide-react";
import { AnchorProvider, BorshAccountsCoder, Program, type Idl } from "@coral-xyz/anchor";
import { useAnchorWallet, useConnection, useWallet } from "@solana/wallet-adapter-react";
import { PublicKey, SystemProgram, type Connection, type Transaction } from "@solana/web3.js";
import type { Round } from "@/lib/engine";
import { engineUrl } from "@/lib/engine-origin";
import { formatMultiplier, formatSol, parseMultiplierBps, shortAddress } from "@/lib/format";
import { cashoutWindow, cashoutWindowPhase } from "@/lib/cashout-window";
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
import styles from "./play-balance-panel.module.css";

type Notice = { tone: "success" | "error" | "info"; message: string;
  signature?: string };
type MethodBuilder = { accountsStrict: (accounts: Record<string, PublicKey>) =>
  { transaction: () => Promise<Transaction> } };
const MAX_U64 = (1n << 64n) - 1n;
const HINT_PREFIX = "parabola-v4-position:";
// Keep enough time for the browser preflight, sponsor checks, and inclusion.
// The on-chain start slot remains the authoritative acceptance boundary.
const BET_CLICK_LEAD_SLOTS = 80n;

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

/** A V4-only game panel. The release switch is off on the live V2 deployment.
 * All financial actions recheck the reviewed deployment immediately before
 * construction; sponsor outage still permits chain reads and owner recovery. */
export function V4PlayBalancePanel({ round, live, observedSlot, betAmount,
  setBetAmount, target, setTarget, maxReachableBps, pendingInvite }: {
  round: Round | null; live: boolean; observedSlot: string | null;
  betAmount: string; setBetAmount: (value: string) => void;
  target: string; setTarget: (value: string) => void;
  maxReachableBps: number | null; pendingInvite: boolean;
}) {
  const { connection } = useConnection();
  const wallet = useWallet();
  const anchorWallet = useAnchorWallet();
  const owner = wallet.publicKey;
  const ownerText = owner?.toBase58() || null;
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
  const [fundAmount, setFundAmount] = useState("0.10");
  const [withdrawAmount, setWithdrawAmount] = useState("");
  const [maxStakeInput, setMaxStakeInput] = useState("0.05");
  const [budgetInput, setBudgetInput] = useState("0.50");
  const [expiryInput, setExpiryInput] = useState("3000");
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [journalKind, setJournalKind] = useState<string | null>(null);
  const [ticketState, setTicketState] = useState("idle");
  const [ticketRetry, setTicketRetry] = useState(0);
  const sessionRef = useRef<InMemoryPlaySession | null>(null);
  const flowRef = useRef<SourceOnlyV4PlayFlow |
    SourceOnlyV4UnboundPlayFlow | null>(null);
  const flowRoundRef = useRef<bigint | null>(null);
  const actionLock = useRef(false);
  const refreshEpoch = useRef(0);
  const scanRef = useRef<{ at: number; ids: bigint[] }>({ at: 0, ids: [] });
  const ticketPrepRef = useRef(false);
  const ticketRetryTimerRef = useRef<number | null>(null);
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
  const windowClosed = Boolean(positionWindow &&
    cashoutWindowPhase(positionWindow, cashoutObservedSlot) === "closed");
  const flightOpen = Boolean(positionWindow &&
    cashoutWindowPhase(positionWindow, cashoutObservedSlot) === "open");
  const sessionDelegateMatches = Boolean(sessionRef.current && grant?.active &&
    grant.delegate.equals(sessionRef.current.delegate));
  const sessionExpired = Boolean(grant?.active && observed !== null &&
    grant.expiresAtSlot <= observed + 3n);
  const sessionSpent = Boolean(grant?.active &&
    grant.maxCumulativeStake - grant.usedStake < 10_000_000n);
  const sessionReady = Boolean(sessionDelegateMatches && observed !== null &&
    !sessionExpired && !sessionSpent);
  const betClickSlotsLeft = round?.phase === "betting" && round.startSlot &&
    observed !== null
    ? BigInt(round.startSlot) - BET_CLICK_LEAD_SLOTS - observed : null;
  const flowRoute = flowRef.current instanceof SourceOnlyV4UnboundPlayFlow
    ? "unbound" : "referral";
  const canPlace = Boolean(activation && playRoute && owner && live && accountLoaded &&
    !accountError && !positionError && !pendingInvite && !busy &&
    !flowRef.current && !anyOpenPosition && sessionReady && balance &&
    stake !== null && stake >= 10_000_000n && stake <= 10_000_000_000n &&
    balance.balance >= stake && grant && stake <= grant.maxStake &&
    stake <= grant.maxCumulativeStake - grant.usedStake &&
    round?.phase === "betting" && round.startSlot && round.endSlot &&
    capBps !== null && capBps >= 10_103 && capBps <= 1_000_000 &&
    maxReachableBps !== null && capBps <= maxReachableBps &&
    observed !== null && observed + BET_CLICK_LEAD_SLOTS < BigInt(round.startSlot) &&
    grant.expiresAtSlot >= BigInt(round.endSlot));

  useEffect(() => {
    let disposed = false;
    let timer: number | null = null;
    async function check() {
      let retryMs = 60_000;
      try {
        const next = await loadConfiguredV4DeploymentReview(connection);
        if (disposed) return;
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
  }, [connection, ownerText]);

  useEffect(() => () => {
    sessionRef.current?.dispose(); sessionRef.current = null;
    flowRef.current?.dispose(); flowRef.current = null;
    if (ticketRetryTimerRef.current !== null) {
      window.clearTimeout(ticketRetryTimerRef.current);
      ticketRetryTimerRef.current = null;
    }
  }, [ownerText]);

  const refresh = useCallback(async (forceScan = false) => {
    const epoch = ++refreshEpoch.current;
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
        if (epoch !== refreshEpoch.current || flowRef.current !== activeFlow) return;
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
          activeFlow.dispose(); flowRef.current = null; flowRoundRef.current = null;
          setTicketState("idle");
        }
      } catch (error) {
        activePositionError = error instanceof Error
          ? error.message : "Active V4 position read unavailable.";
        if (epoch === refreshEpoch.current) setPositionError(activePositionError);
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
      if (epoch !== refreshEpoch.current) return;
      setBalance(checked.balance); setGrant(checked.grant);
      setAccountLoaded(true); setAccountError(null);
      if (checked.grant && sessionRef.current?.delegate.equals(checked.grant.delegate)) {
        try { sessionRef.current.activate(checked.grant,
          BigInt(await connection.getSlot("processed"))); }
        catch { sessionRef.current.deactivate(); }
      } else sessionRef.current?.deactivate();
    } catch (error) {
      if (epoch === refreshEpoch.current) {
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
      if (epoch === refreshEpoch.current) {
        setPositions(foundPositions);
        if (activePositionError || !activeFlow || flowRef.current !== activeFlow ||
            (positionChoice !== "auto" &&
            positionChoice !== `${activeRoute}:${activeRound?.toString()}`)) {
          setPosition(selected);
        }
        setPositionError(activePositionError);
      }
    } catch (error) {
      if (epoch === refreshEpoch.current) setPositionError(error instanceof Error
        ? error.message : "V4 position recovery unavailable.");
    }
  }, [connection, deployment, idl, ownerText, programId, manualRound,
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
      setTicketState(flow.cashoutState);
      if (flow.cashoutState === "ready") setSponsorError(null);
    })
      .then(() => {
        if (flowRef.current !== flow) return;
        setTicketState(flow.cashoutState);
        setSponsorError(null);
      })
      .catch((error) => {
        if (flowRef.current !== flow) return;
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
      .finally(() => { ticketPrepRef.current = false; });
  }, [journalKind, openPosition, windowClosed, position?.roundId,
    position?.observedSlot, position?.route,
    ticketState, ticketRetry]);

  async function ownerAction(kind: "fund-authorize" | "fund" | "authorize" |
    "revoke" | "withdraw") {
    if (actionLock.current) return;
    actionLock.current = true; setBusy(kind); setNotice(null);
    let candidate: InMemoryPlaySession | null = null;
    try {
      if (!anchorWallet || !owner) throw new Error("Connect a wallet first.");
      if ((kind === "fund-authorize" || kind === "fund" ||
          kind === "authorize") && !activation) {
        throw new Error("V4 sponsor is unavailable. Funding and session changes are paused.");
      }
      if ((kind === "fund-authorize" || kind === "authorize") &&
          anyOpenPosition) throw new Error("Wait for open bets to settle before changing the session.");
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
      } else if (kind === "fund") {
        if (!balance) throw new Error("Use Fund & enable for the first deposit.");
        transaction = await method(program, "fundPlay",
          toBN(toAtomic(fundAmount))).accountsStrict({ play, owner,
            systemProgram: SystemProgram.programId }).transaction();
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
      const signature = await sendWalletTransactionHttp(connection,
        anchorWallet, owner, transaction);
      if (candidate) {
        sessionRef.current?.dispose(); sessionRef.current = candidate;
        candidate = null;
        const verified = await readVerifiedPlaySessionGrant(connection,
          idl, programId, owner, current.review.genesisHash);
        sessionRef.current.activate(verified.grant, verified.observedSlot);
      }
      if (kind === "revoke") {
        sessionRef.current?.dispose(); sessionRef.current = null;
        flowRef.current?.dispose(); flowRef.current = null;
      }
      if (kind === "withdraw") setWithdrawAmount("");
      setNotice({ tone: "success", signature,
        message: kind === "fund-authorize" ? "Play Balance funded; this tab can play."
          : kind === "fund" ? "Play Balance funded."
            : kind === "authorize" ? "Session enabled."
              : kind === "revoke" ? "Session revoked."
                : "SOL returned to wallet." });
      await refresh();
    } catch (error) {
      candidate?.dispose();
      setNotice({ tone: "error",
        signature: error instanceof UnknownSignedTransactionError
          ? error.signature : undefined,
        message: error instanceof Error ? error.message : "Wallet action failed." });
    } finally { actionLock.current = false; setBusy(null); }
  }

  async function place() {
    if (actionLock.current || !canPlace || !owner || !round ||
        stake === null || capBps === null) return;
    actionLock.current = true; setBusy("place");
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
      flowRef.current = flow; flowRoundRef.current = roundId;
      setPositionChoice(`${route}:${roundId.toString()}`);
      rememberRound(current.review, owner, roundId);
      const result = await flow.place();
      placementObserved = true;
      if (result.kind === "rejected") {
        flow.dispose();
        if (flowRef.current === flow) {
          flowRef.current = null;
          flowRoundRef.current = null;
        }
        setJournalKind("none");
        setPositionChoice("auto");
        setNotice({ tone: "error", message:
          "Betting closed before the sponsor signed. No bet was sent; try the next round." });
      } else {
        setJournalKind(result.kind);
        setNotice(result.kind === "processing"
          ? { tone: "info", message: "Sponsor checking the bet. Watch this round's on-chain position." }
          : result.kind === "submitted"
          ? { tone: "info", message: "Bet submitted. Checking the on-chain position." }
          : result.kind === "submission_unknown"
            ? { tone: "error", message: "Bet submission is uncertain. The signed attempt will not be repeated; check this round on-chain." }
            : result.kind === "finalized_failure"
              ? { tone: "error", message: "Bet failed on-chain. Checking the position and sponsor journal." }
              : { tone: "info", message: "Bet finalized. Checking the on-chain position." });
      }
    } catch (error) {
      if (flowRef.current && flowRef.current.placementState !== "attempted") {
        flowRef.current.dispose(); flowRef.current = null;
        flowRoundRef.current = null;
      }
      setNotice({ tone: "error", message: flowRef.current
        ? "Bet submission is uncertain. The signed attempt will not be repeated. Check this round on-chain."
        : error instanceof Error ? error.message : "Could not prepare V4 bet." });
    } finally { actionLock.current = false; setBusy(null); }
    if (placementObserved || flowRef.current) void refresh();
  }

  async function cashout() {
    if (actionLock.current || !flowRef.current) return;
    const flow = flowRef.current;
    if (flow.cashoutState !== "ready") {
      setTicketState(flow.cashoutState);
      setNotice({ tone: "info", message: flow.cashoutState === "clicked"
        ? "Cashout was already requested. Check the on-chain position."
        : "The cashout ticket is not ready. Wait for a fresh ticket or use wallet approval." });
      return;
    }
    actionLock.current = true; setBusy("cashout"); setNotice(null);
    let clickAcknowledged = false;
    try {
      await flow.clickCashout();
      clickAcknowledged = true;
      setNotice({ tone: "info", message: "Cashout sent. The on-chain inclusion slot sets the quote." });
    } catch (error) {
      setNotice(error instanceof V4CashoutClickUncertainError
        ? { tone: "error", message: "Cashout acknowledgement is uncertain. The click is single-use; check the on-chain position." }
        : { tone: "info", message: "No cashout click was sent. Wait for a fresh ticket or use wallet approval." });
    } finally { actionLock.current = false; setBusy(null);
      setTicketState(flow.cashoutState); }
    if (clickAcknowledged) void refresh();
  }

  async function ownerCashout() {
    if (actionLock.current || !openPosition ||
        position?.kind !== "present" || !owner || !anchorWallet) return;
    actionLock.current = true; setBusy("owner-cashout"); setNotice(null);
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
      const signature = await sendPreparedWalletTransactionHttp(connection,
        anchorWallet, owner, prepared.transaction,
        prepared.lastValidBlockHeight);
      setNotice({ tone: "success", signature,
        message: "Cashout request confirmed. Settlement follows reveal." });
      await refresh();
    } catch (error) {
      setNotice({ tone: "error",
        signature: error instanceof UnknownSignedTransactionError
          ? error.signature : undefined,
        message: error instanceof Error ? error.message : "Owner cashout failed." });
    } finally { actionLock.current = false; setBusy(null); }
  }

  return <div className={styles.root}>
    {!deployment ? <div className={styles.preview} role="status"><strong>V4 unavailable</strong><p>{deploymentError}</p></div> : <>
      {sponsorError && <div className={styles.preview} role="status"><strong>{ticketState === "expired" ? "Retrying cashout ticket" : "Popup-free play paused"}</strong><p>{sponsorError} On-chain recovery and wallet controls remain available.</p></div>}
      <div className={styles.balance}><span>PLAY BALANCE</span><strong>{balance ? formatSol(balance.balance, 4) : accountLoaded ? "0.0000" : "—"}<small> SOL</small></strong><p>Settled payouts return here. Wallet approval is needed only to fund, change a session, or withdraw.</p></div>
      <div className={styles.session}><span>SESSION</span><strong>{!owner ? "Connect wallet" : accountError ? "Read unavailable" : !grant?.active ? "Not enabled" : sessionExpired ? "Expired · reauthorize" : sessionSpent ? "Limit used · reauthorize" : !sessionDelegateMatches ? "Reauthorize this tab" : observed === null ? "Checking slot" : "Ready"}</strong><button type="button" onClick={() => void refresh(true)} aria-label="Refresh V4 accounts"><RefreshCw size={14} /></button></div>
      {grant?.active && <p className={styles.limits}>Expires slot {String(grant.expiresAtSlot)} · {formatSol(grant.maxStake, 3)} SOL per bet · {formatSol(grant.maxCumulativeStake - grant.usedStake, 3)} SOL allowance left</p>}
      {accountError && <p className={styles.error} role="alert">{accountError}</p>}
      {positionError && <p className={styles.error} role="alert">Position lookup failed: {positionError}</p>}
      <details className={styles.controls}><summary>Fund, session & withdraw</summary>
        <label htmlFor="v4-fund">Add SOL from wallet</label><div className={styles.inputRow}><input id="v4-fund" type="number" min="0.001" step="0.001" value={fundAmount} onChange={(event) => setFundAmount(event.target.value)} /><span>SOL</span></div>
        <div className={styles.limitGrid}><label>Per bet limit<input type="number" min="0.01" max="10" step="0.01" value={maxStakeInput} onChange={(event) => setMaxStakeInput(event.target.value)} /></label><label>Total spend limit<input type="number" min="0.01" step="0.01" value={budgetInput} onChange={(event) => setBudgetInput(event.target.value)} /></label><label>Session length · slots<input type="number" min="240" max="20000" step="100" value={expiryInput} onChange={(event) => setExpiryInput(event.target.value)} /></label></div>
        <p className={styles.note}>The temporary key stays in this tab. It can bet and request cashout within your limits; it cannot withdraw. Reloading requires a new approval.</p>
        <div className={styles.actionRow}>{!balance && <button type="button" disabled={!activation || !owner || !accountLoaded || !!busy || anyOpenPosition || !!accountError} onClick={() => void ownerAction("fund-authorize")}>Fund & enable</button>}{balance && <button type="button" disabled={!activation || !owner || !!busy || anyOpenPosition || !!accountError} onClick={() => void ownerAction("authorize")}>Reauthorize</button>}{balance && <button type="button" disabled={!activation || !owner || !!busy || !!accountError} onClick={() => void ownerAction("fund")}>Add SOL</button>}</div>
        {grant?.active && <button type="button" className={styles.textButton} disabled={!!busy} onClick={() => void ownerAction("revoke")}>Revoke session</button>}
        {balance && <div className={styles.withdraw}><label htmlFor="v4-withdraw">Return SOL to wallet</label><div className={styles.inputRow}><input id="v4-withdraw" type="number" min="0.000000001" step="any" value={withdrawAmount} onChange={(event) => setWithdrawAmount(event.target.value)} /><button type="button" onClick={() => setWithdrawAmount(atomicInput(balance.balance))}>MAX</button></div><button type="button" disabled={!owner || !!busy || !withdrawAmount || !!accountError} onClick={() => void ownerAction("withdraw")}>Withdraw to wallet</button></div>}
      </details>
      <div className={styles.betForm}><label htmlFor="v4-stake">BET AMOUNT <span>PLAY BALANCE</span></label><div className={styles.inputRow}><input id="v4-stake" type="number" min="0.01" max="10" step="0.001" value={betAmount} onChange={(event) => setBetAmount(event.target.value)} /><span>SOL</span></div><label htmlFor="v4-cap">CASHOUT CAP <span>×</span></label><div className={styles.inputRow}><input id="v4-cap" type="number" min="1.0103" step="0.0001" value={target} onChange={(event) => setTarget(event.target.value)} /><span>×</span></div>{round?.phase === "betting" && maxReachableBps !== null && <button type="button" className={styles.textButton} onClick={() => setTarget((maxReachableBps / 10_000).toFixed(4))}>Full flight · {formatMultiplier(maxReachableBps, 4)}</button>}
        <p className={styles.note}>{!owner ? "Connect a wallet to begin" : playRoute === "referral" ? "Invite bound · referral route" : playRoute === "unbound" ? "No invite bound · standard route" : "Checking invite binding"}. The cap ends the cashout window; it does not request cashout.</p>
        {round?.phase === "betting" && <div className={styles.cutoff}>{betClickSlotsLeft === null ? "Checking bet deadline…" : betClickSlotsLeft > 0n ? <>Bet closes in <strong>{betClickSlotsLeft.toString()} slots</strong> (~{Math.max(1, Math.ceil(Number(betClickSlotsLeft) * 0.4))}s)</> : "Betting closed for this round."}</div>}
        <button type="button" className={styles.primary} disabled={!canPlace} onClick={() => void place()}>{busy === "place" ? "Checking bet…" : "Place bet · no wallet popup"}<ArrowUpRight size={16} /></button>
        {!canPlace && <p className={styles.note}>{busy === "place" ? "Checking this bet. Do not click again." : !owner ? "Connect a wallet to play." : pendingInvite ? "Review or dismiss the invite before betting." : !live ? "Waiting for the live engine." : !activation ? "V4 sponsor unavailable." : !sessionReady ? !balance ? "Fund and enable a session." : sessionDelegateMatches && observed === null ? "Waiting for a current chain slot." : "Reauthorize this tab." : flowRef.current ? "Resolve the previous placement first." : anyOpenPosition ? "Resolve the open position first." : positionError ? "Refresh position recovery before betting." : round?.phase !== "betting" ? "Betting opens next round." : observed !== null && round.startSlot && observed + BET_CLICK_LEAD_SLOTS >= BigInt(round.startSlot) ? "Betting click window closed. Wait for the next round." : "Check balance, cap, and start-slot cutoff."}</p>}
      </div>
      {owner && <div className={styles.position}><div className={styles.positionHead}><strong>V4 position</strong>{position?.kind === "present" && <span>Round #{position.roundId.toString()}</span>}</div><p role="status">{positionText(position)}</p>
        {(presentPositions.length > 1 ||
          position?.kind === "missing" && presentPositions.length > 0) && <label htmlFor="v4-position-choice">Position<select id="v4-position-choice" value={positionChoice} onChange={(event) => setPositionChoice(event.target.value)}><option value="auto">Current position</option>{presentPositions.map((item) => <option key={positionKey(item)} value={positionKey(item)}>Round #{item.roundId.toString()} · {item.route === "referral" ? "invite" : "standard"}</option>)}</select></label>}
        {position?.kind === "missing" && flowRef.current && <small>The last placement is unresolved. A missing account alone does not prove that the bet failed; sponsor journal and archive evidence are needed.</small>}
        {position?.kind === "present" && <><small>{formatSol(position.stake, 3)} SOL · {formatMultiplier(position.maxCashoutBps, 4)} cap · {position.route === "referral" ? "invite" : "standard"}{journalKind && flowRoundRef.current === position.roundId && flowRoute === position.route ? ` · sponsor ${journalKind}` : ""}</small>
          {openPosition && <>{positionWindow && <div className={styles.cutoff}>Last eligible cashout slot <strong>{positionWindow.lastSlot}</strong>{windowClosed ? " · window closed" : ""}</div>}
            {flowRef.current && flowRoundRef.current === position.roundId && flowRoute === position.route &&
            <button type="button" className={styles.cashout} disabled={!!busy || !flightOpen || ticketState !== "ready"} onClick={() => void cashout()}>{ticketState === "ready" ? flightOpen ? "Cash out · no wallet popup" : "Cashout ready · flight opens soon" : ticketState === "clicked" ? "Cashout sent · check chain" : ticketState === "expired" ? "Retrying cashout ticket…" : "Preparing cashout…"}<ArrowUpRight size={16} /></button>}
            <button type="button" className={flowRef.current ? styles.textButton : styles.cashout} disabled={!!busy || !flightOpen} onClick={() => void ownerCashout()}>{flowRef.current ? "Use wallet approval instead" : "Cash out · approve in wallet"}</button><small>Execution slot sets the quote. Network delay can miss the cap. If both paths race, one transaction can fail and still cost a fee.</small></>}
          <Link href={`/fairness?round=${encodeURIComponent(position.roundId.toString())}&bet=${encodeURIComponent(position.address.toBase58())}`}>Verify payout <ArrowUpRight size={13} /></Link><a href={`https://explorer.solana.com/address/${position.address.toBase58()}${explorerSuffix}`} target="_blank" rel="noreferrer">Inspect bet account <ArrowUpRight size={13} /></a></>}
        <label htmlFor="v4-find-round">Find another round</label><div className={styles.inputRow}><input id="v4-find-round" type="text" inputMode="numeric" value={manualRound} onChange={(event) => setManualRound(event.target.value)} placeholder="Round ID" /><button type="button" onClick={() => void refresh(true)} disabled={!!busy}>LOOK UP</button></div>
      </div>}
    </>}
    {notice && <div className={`${styles.notice} ${styles[notice.tone]}`} role={notice.tone === "error" ? "alert" : "status"}>{notice.message}{notice.signature && <a href={`https://explorer.solana.com/tx/${notice.signature}${explorerSuffix}`} target="_blank" rel="noreferrer"> View {shortAddress(notice.signature, 6)} <ArrowUpRight size={12} /></a>}</div>}
  </div>;
}
