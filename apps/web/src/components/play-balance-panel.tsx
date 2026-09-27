"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { ArrowUpRight, RefreshCw } from "lucide-react";
import { AnchorProvider, BorshAccountsCoder, Program, type Idl } from "@coral-xyz/anchor";
import { useAnchorWallet, useConnection, useWallet } from "@solana/wallet-adapter-react";
import { PublicKey, SystemProgram, type Transaction } from "@solana/web3.js";
import { hex, multiplierAtSlot } from "@crash/fairness";
import type { Round } from "@/lib/engine";
import { engineUrl } from "@/lib/engine";
import { formatMultiplier, formatSol, parseMultiplierBps, shortAddress } from "@/lib/format";
import { sendWalletTransactionHttp, UnknownSignedTransactionError } from "@/lib/http-transaction";
import { assertPlayCapability, assertPlayIdl, bindPlayPreviewIdl, loadPlayPreviewIdl, parsePlayCapability, type PlayCapability } from "@/lib/play-capability";
import { verifyPlayRecoveryDeployment } from "@/lib/play-recovery";
import { readPendingReferral } from "@/lib/referral-invite";
import { assertWagerModeAvailable } from "@/lib/referral-wager-mode";
import {
  InMemoryPlaySession, playAccountPda, playBetPda, playSessionPda,
  readVerifiedPlaySessionGrant, type PlaySessionGrant,
} from "@/lib/play-session";
import { validatePlayAccountSnapshot, type PlayBalance } from "@/lib/play-account-snapshot";
import { readFinalizedPlayCashout } from "@/lib/play-cashout-recovery";
import { forgetPlayPositionHint, readPlayPositionHint, rememberPlayPositionHint } from "@/lib/play-position-hint";
import { cashoutWindow, cashoutWindowPhase, sponsoredCashoutWindow } from "@/lib/cashout-window";
import { configuredProgramId, roundPda, toAtomic, toBN, vaultPda } from "@/lib/solana-program";
import styles from "./play-balance-panel.module.css";

type PlayPosition = {
  roundId: string;
  round: PublicKey;
  address: PublicKey;
  stake: bigint;
  maxCashoutBps: number;
  requestedBps: number;
  payout: bigint;
  settled: boolean;
  startSlot: bigint;
  endSlot: bigint;
  roundState: number;
  crashBps: number | null;
};
type Notice = { tone: "success" | "error" | "info"; message: string; signature?: string };
type MethodBuilder = { accountsStrict: (accounts: Record<string, PublicKey>) => { transaction: () => Promise<Transaction> } };

class PlayRelayError extends Error {
  constructor(message: string, readonly status: number, readonly signature?: string) { super(message); }
}

class PlayRelayTransportError extends Error {}

function method(program: Program, name: string, ...args: unknown[]): MethodBuilder {
  const builder = (program.methods as unknown as Record<string, (...items: unknown[]) => MethodBuilder>)[name];
  if (typeof builder !== "function") throw new Error("The served program IDL does not support this Play Balance action.");
  return builder(...args);
}

function asU64(value: unknown, label: string): bigint {
  const text = String(value);
  if (!/^(0|[1-9]\d*)$/.test(text)) throw new Error(`${label} is missing from the on-chain account.`);
  return BigInt(text);
}

function asInteger(value: unknown, label: string): number {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 0) throw new Error(`${label} is invalid on-chain.`);
  return number;
}

function atomicInput(value: bigint): string {
  const whole = value / 1_000_000_000n;
  const fraction = (value % 1_000_000_000n).toString().padStart(9, "0").replace(/0+$/, "");
  return fraction ? `${whole}.${fraction}` : whole.toString();
}

async function readProgramAccount(
  connection: ReturnType<typeof useConnection>["connection"], idl: Idl,
  programId: PublicKey, address: PublicKey, name: string,
): Promise<Record<string, unknown> | null> {
  const account = await connection.getAccountInfo(address, "confirmed");
  if (!account) return null;
  if (!account.owner.equals(programId) || account.executable) throw new Error(`${name} is not owned by the selected program.`);
  return new BorshAccountsCoder(idl).decode(name, account.data) as Record<string, unknown>;
}

function readPosition(roundId: string, roundAddress: PublicKey, betAddress: PublicKey,
  bet: Record<string, unknown>, round: Record<string, unknown>, owner: PublicKey): PlayPosition {
  if (!(bet.player instanceof PublicKey) || !bet.player.equals(owner) ||
    !(bet.round instanceof PublicKey) || !bet.round.equals(roundAddress)) {
    throw new Error("Play Bet account does not belong to this wallet and round.");
  }
  return {
    roundId, round: roundAddress, address: betAddress,
    stake: asU64(bet.stake, "Play Bet stake"),
    maxCashoutBps: asInteger(bet.max_cashout_bps, "Play Bet cap"),
    requestedBps: asInteger(bet.requested_bps, "Play Bet cashout quote"),
    payout: asU64(bet.payout, "Play Bet payout"), settled: bet.settled === true,
    startSlot: asU64(round.start_slot, "Round start slot"), endSlot: asU64(round.end_slot, "Round end slot"),
    roundState: asInteger(round.state, "Round state"),
    crashBps: asInteger(round.state, "Round state") === 1 ? asInteger(round.crash_bps, "Crash result") : null,
  };
}

async function responseError(response: Response): Promise<PlayRelayError> {
  let detail = "";
  let signature: string | undefined;
  try {
    const body = await response.json() as { error?: unknown; reason?: unknown; signature?: unknown };
    detail = typeof body.error === "string" ? body.error : typeof body.reason === "string" ? body.reason : "";
    signature = typeof body.signature === "string" ? body.signature : undefined;
  } catch { /* HTTP status remains actionable. */ }
  const prefix = response.status === 409 ? "Round, session, or account state changed"
    : response.status === 429 ? "Sponsor is rate limited"
      : `Play relay returned ${response.status}`;
  return new PlayRelayError(detail ? `${prefix}: ${detail}` : `${prefix}. Refresh on-chain state before trying again.`, response.status, signature);
}

async function getRelayCapability(): Promise<PlayCapability> {
  if (!engineUrl) throw new Error("Play relay is not configured.");
  let response: Response;
  try { response = await fetch(`${engineUrl}/api/play/capabilities`, { cache: "no-store" }); }
  catch { throw new PlayRelayTransportError("Play relay is offline. Existing positions remain on-chain."); }
  if (response.status === 404) throw new Error("Play Balance is not available on this deployment yet.");
  if (!response.ok) throw await responseError(response);
  return parsePlayCapability(await response.json());
}

export function PlayBalancePanel({ round, live, observedSlot, betAmount, setBetAmount, target, setTarget,
  maxReachableBps, pendingInvite }: {
  round: Round | null;
  live: boolean;
  observedSlot: string | null;
  betAmount: string;
  setBetAmount: (value: string) => void;
  target: string;
  setTarget: (value: string) => void;
  maxReachableBps: number | null;
  pendingInvite: boolean;
}) {
  const { connection } = useConnection();
  const wallet = useWallet();
  const anchorWallet = useAnchorWallet();
  const owner = wallet.publicKey;
  const ownerText = owner?.toBase58() || null;
  const programId = configuredProgramId();
  const programText = programId?.toBase58() || null;
  const [capability, setCapability] = useState<PlayCapability | null>(null);
  const [relayOnline, setRelayOnline] = useState(false);
  const [availability, setAvailability] = useState("Checking Play Balance deployment…");
  const [idl, setIdl] = useState<Idl | null>(null);
  const [balance, setBalance] = useState<PlayBalance | null>(null);
  const [accountLoaded, setAccountLoaded] = useState(false);
  const [grant, setGrant] = useState<PlaySessionGrant | null>(null);
  const [position, setPosition] = useState<PlayPosition | null>(null);
  const [accountError, setAccountError] = useState<string | null>(null);
  const [accountReadUnavailable, setAccountReadUnavailable] = useState(false);
  const [fundAmount, setFundAmount] = useState("0.10");
  const [withdrawAmount, setWithdrawAmount] = useState("");
  const [maxStakeInput, setMaxStakeInput] = useState("0.05");
  const [budgetInput, setBudgetInput] = useState("0.50");
  const [expiryInput, setExpiryInput] = useState("3000");
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [pendingRelay, setPendingRelay] = useState<{ action: "place" | "cashout"; roundId: string; signature?: string } | null>(null);
  const [recoveryReady, setRecoveryReady] = useState(false);
  const [positionError, setPositionError] = useState<string | null>(null);
  const [recoverySlot, setRecoverySlot] = useState<{ address: string; slot: string } | null>(null);
  const sessionRef = useRef<InMemoryPlaySession | null>(null);
  const refreshEpoch = useRef(0);
  const actionLock = useRef(false);
  const mountedRef = useRef(true);
  const watchTokenRef = useRef(0);
  const contextRef = useRef(`${ownerText}:${programText}`);
  const verifiedGenesisRef = useRef<string | null>(null);
  const olderScanRef = useRef<{ context: string; at: number; position: PlayPosition | null; error: string | null }>({ context: "", at: 0, position: null, error: null });
  contextRef.current = `${ownerText}:${programText}`;
  const enabled = Boolean(capability?.enabled && idl && programId);
  const accountAccessReady = Boolean((enabled || recoveryReady) && idl && programId);
  const sponsoredAvailable = enabled && relayOnline;
  const network = process.env.NEXT_PUBLIC_SOLANA_NETWORK || "devnet";
  const explorerSuffix = network === "mainnet-beta" ? "" : `?cluster=${encodeURIComponent(network)}`;

  useEffect(() => {
    verifiedGenesisRef.current = null;
    let disposed = false;
    let latestCheck = 0;
    async function check() {
      const checkId = ++latestCheck;
      const current = () => !disposed && checkId === latestCheck;
      try {
        const next = await getRelayCapability();
        if (!programId) throw new Error("Program address is not configured.");
        if (!next.enabled) throw new Error(next.reason || "Play Balance is unavailable on this deployment.");
        const [genesisHash, nextIdl] = await Promise.all([connection.getGenesisHash(), loadPlayPreviewIdl()]);
        if (sessionRef.current && !sessionRef.current.retainOnlyForContext(owner, programId, genesisHash)) sessionRef.current = null;
        const boundIdl = bindPlayPreviewIdl(nextIdl, next, programId, genesisHash);
        if (current()) { verifiedGenesisRef.current = genesisHash; setCapability(next); setIdl(boundIdl); setRecoveryReady(false); setRelayOnline(true); setAvailability(""); }
      } catch (cause) {
        if (current()) {
          verifiedGenesisRef.current = null;
          setRelayOnline(false);
          setAvailability(cause instanceof Error ? cause.message : "Play Balance is unavailable on this deployment.");
          if (!programId) { setCapability(null); setIdl(null); setRecoveryReady(false); return; }
          try {
            const [recovery, preview] = await Promise.all([
              verifyPlayRecoveryDeployment(connection, programId, network), loadPlayPreviewIdl(),
            ]);
            assertPlayIdl(preview);
            if (current()) {
              verifiedGenesisRef.current = recovery.genesisHash;
              setCapability(null);
              setIdl({ ...preview, address: programId.toBase58() });
              setRecoveryReady(true);
              setAvailability("Play relay offline. Owner recovery is verified from finalized program bytes.");
            }
          } catch (recoveryCause) {
            if (current()) {
              setCapability(null);
              setIdl(null);
              setRecoveryReady(false);
              setAvailability(recoveryCause instanceof Error ? recoveryCause.message : "Play recovery is unavailable on this deployment.");
            }
          }
        }
      }
    }
    void check();
    const timer = window.setInterval(() => void check(), 15_000);
    return () => { disposed = true; latestCheck += 1; window.clearInterval(timer); };
  }, [connection, programText, ownerText, network]);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  useEffect(() => () => {
    sessionRef.current?.dispose();
    sessionRef.current = null;
  }, [ownerText, programText]);

  useEffect(() => { watchTokenRef.current += 1; setPendingRelay(null); }, [ownerText, programText]);

  const refresh = useCallback(async (forceOlderScan = false) => {
    const epoch = ++refreshEpoch.current;
    if (!accountAccessReady || !owner || !programId || !idl) {
      setBalance(null); setAccountLoaded(false); setGrant(null); setPosition(null);
      setAccountError(null); setPositionError(null); setAccountReadUnavailable(false);
      return;
    }
    let accountVerifiedThisRefresh = false;
    try {
      const [playRaw, sessionInfo] = await Promise.all([
        readProgramAccount(connection, idl, programId, playAccountPda(programId, owner), "PlayAccount"),
        connection.getAccountInfo(playSessionPda(programId, owner), "confirmed"),
      ]);
      if (epoch !== refreshEpoch.current) return;
      const { balance: nextBalance, grant: nextGrant } = validatePlayAccountSnapshot(playRaw, sessionInfo, idl, programId, owner);
      setBalance(nextBalance);
      setGrant(nextGrant);
      setAccountLoaded(true);
      setAccountReadUnavailable(false);
      accountVerifiedThisRefresh = true;
      if (nextGrant && sessionRef.current?.delegate.equals(nextGrant.delegate)) {
        try { sessionRef.current.activate(nextGrant, BigInt(await connection.getSlot("processed"))); }
        catch { sessionRef.current.deactivate(); }
      } else sessionRef.current?.deactivate();
      const roundIds = round ? [round.id] : [];
      if (round && BigInt(round.id) > 0n) roundIds.push(String(BigInt(round.id) - 1n));
      const positions = await Promise.all(roundIds.map(async (id) => {
          const roundAddress = roundPda(programId, id);
          const betAddress = playBetPda(programId, roundAddress, owner);
          const bet = await readProgramAccount(connection, idl, programId, betAddress, "PlayBet");
          if (!bet) return null;
          const onChainRound = await readProgramAccount(connection, idl, programId, roundAddress, "Round");
          if (!onChainRound) throw new Error(`Round #${id} for your Play Bet is missing.`);
          return readPosition(id, roundAddress, betAddress, bet, onChainRound, owner);
      }));
      let selected = positions.find((item) => item && !item.settled) || null;
      const verifiedGenesis = verifiedGenesisRef.current;
      if (!selected && verifiedGenesis) {
        const hintedId = readPlayPositionHint(owner, programId, verifiedGenesis);
        if (hintedId) {
          const hintedRound = roundPda(programId, hintedId);
          const hintedBet = playBetPda(programId, hintedRound, owner);
          const bet = await readProgramAccount(connection, idl, programId, hintedBet, "PlayBet");
          if (bet) {
            const onChainRound = await readProgramAccount(connection, idl, programId, hintedRound, "Round");
            if (!onChainRound || asU64(onChainRound.id, "Round ID") !== BigInt(hintedId)) {
              throw new Error("Saved Play Bet hint does not match an on-chain round.");
            }
            const hintedPosition = readPosition(hintedId, hintedRound, hintedBet, bet, onChainRound, owner);
            if (hintedPosition.settled) forgetPlayPositionHint(owner, programId, verifiedGenesis, hintedId);
            else selected = hintedPosition;
          }
        }
      }
      if (!selected) {
        // A bounded owner scan recovers older open bets after an engine outage.
        // Cache it for 30 seconds so regular position polls do not flood public RPC.
        const scanContext = `${programId.toBase58()}:${owner.toBase58()}`;
        const cache = olderScanRef.current;
        if (!forceOlderScan && cache.context === scanContext && Date.now() - cache.at < 30_000) {
          if (cache.error) throw new Error(cache.error);
          selected = cache.position;
          if (selected) {
            const [bet, oldRound] = await Promise.all([
              readProgramAccount(connection, idl, programId, selected.address, "PlayBet"),
              readProgramAccount(connection, idl, programId, selected.round, "Round"),
            ]);
            selected = bet && oldRound ? readPosition(selected.roundId, selected.round, selected.address, bet, oldRound, owner) : null;
            if (selected?.settled) selected = null;
            cache.position = selected;
          }
        } else {
          olderScanRef.current = { context: scanContext, at: Date.now(), position: null, error: null };
          try {
            const accounts = await connection.getProgramAccounts(programId, { commitment: "confirmed", filters: [
              { dataSize: 186 }, // PlayBet layout including its 8-byte discriminator.
              { memcmp: { offset: 40, bytes: owner.toBase58() } },
              { memcmp: { offset: 184, bytes: "1" } }, // base58 for settled=false.
            ] });
            if (accounts.length > 20) throw new Error("Too many open Play Bets to display safely; inspect the wallet on-chain.");
            const older = await Promise.all(accounts.map(async ({ pubkey, account }) => {
              if (!account.owner.equals(programId)) throw new Error("An open Play Bet has a different program owner.");
              const bet = new BorshAccountsCoder(idl).decode("PlayBet", account.data) as Record<string, unknown>;
              if (!(bet.round instanceof PublicKey)) throw new Error("An open Play Bet has an invalid round.");
              const onChainRound = await readProgramAccount(connection, idl, programId, bet.round, "Round");
              if (!onChainRound) throw new Error("An open Play Bet's round is missing.");
              return readPosition(String(asU64(onChainRound.id, "Round ID")), bet.round, pubkey, bet, onChainRound, owner);
            }));
            selected = older.sort((a, b) => BigInt(a.roundId) > BigInt(b.roundId) ? -1 : 1)[0] || null;
            olderScanRef.current.position = selected;
          } catch (cause) {
            const message = cause instanceof Error ? cause.message : "Older Play Bet lookup is unavailable.";
            olderScanRef.current.error = message;
            throw cause;
          }
        }
      }
      if (epoch === refreshEpoch.current) setPosition(selected || positions.find(Boolean) || null);
      if (epoch === refreshEpoch.current) { setAccountError(null); setPositionError(null); }
    } catch (cause) {
      if (epoch === refreshEpoch.current) {
        const message = cause instanceof Error ? cause.message : "Could not read Play Balance accounts.";
        if (accountVerifiedThisRefresh) {
          setAccountError(null);
          setPositionError(message);
        } else {
          setAccountError(message);
          setPositionError(null);
          setAccountReadUnavailable(true);
        }
      }
    }
  }, [connection, accountAccessReady, idl, ownerText, programText, round?.id]);

  useEffect(() => {
    void refresh();
    if (!accountAccessReady || !owner) return;
    const timer = window.setInterval(() => void refresh(), 4_000);
    return () => window.clearInterval(timer);
  }, [refresh, accountAccessReady, ownerText]);

  useEffect(() => {
    if (!position || position.settled || position.requestedBps > 0 ||
        live && sponsoredAvailable && pendingRelay?.action !== "cashout") {
      setRecoverySlot(null);
      return;
    }
    let disposed = false;
    const address = position.address.toBase58();
    const readSlot = async () => {
      try {
        const slot = await connection.getSlot("processed");
        if (!disposed) setRecoverySlot({ address, slot: String(slot) });
      } catch { if (!disposed) setRecoverySlot(null); }
    };
    void readSlot();
    const timer = window.setInterval(() => void readSlot(), 1_200);
    return () => { disposed = true; window.clearInterval(timer); };
  }, [connection, position?.address.toBase58(), position?.settled, position?.requestedBps,
    live, sponsoredAvailable, pendingRelay?.action]);

  async function requireOwnerReady(): Promise<{ genesisHash: string; sponsor: PublicKey | null; program: Program; owner: PublicKey; programId: PublicKey; idl: Idl }> {
    if (!owner || !anchorWallet || !programId || !idl || !accountAccessReady) throw new Error("Connect your wallet after Play Balance recovery is verified.");
    const genesisHash = relayOnline && enabled ? await connection.getGenesisHash()
      : (await verifyPlayRecoveryDeployment(connection, programId, network)).genesisHash;
    const sponsor = enabled ? assertPlayCapability(capability!, programId, genesisHash) : null;
    const boundIdl = enabled ? bindPlayPreviewIdl(idl, capability!, programId, genesisHash)
      : { ...idl, address: programId.toBase58() };
    assertPlayIdl(boundIdl);
    const provider = new AnchorProvider(connection, anchorWallet, { commitment: "confirmed", preflightCommitment: "confirmed" });
    return { genesisHash, sponsor, program: new Program(boundIdl, provider), owner, programId, idl: boundIdl };
  }

  async function requireReady(): Promise<{ current: PlayCapability; sponsor: PublicKey; program: Program; owner: PublicKey; programId: PublicKey; idl: Idl }> {
    if (!sponsoredAvailable) throw new Error(availability || "Play relay is unavailable.");
    const ready = await requireOwnerReady();
    const current = await getRelayCapability();
    const sponsor = assertPlayCapability(current, ready.programId, ready.genesisHash);
    if (!ready.sponsor || !sponsor.equals(ready.sponsor)) throw new Error("Play relay sponsor changed. Refresh the session before playing.");
    return { ...ready, current, sponsor };
  }

  async function ownerAction(kind: "fund-authorize" | "fund" | "authorize" | "revoke" | "withdraw") {
    if (actionLock.current) return;
    actionLock.current = true;
    setBusy(kind);
    setNotice(null);
    let candidate: InMemoryPlaySession | null = null;
    try {
      if (!sponsoredAvailable && kind !== "revoke" && kind !== "withdraw") {
        throw new Error("Funding and session authorization resume when the play relay returns.");
      }
      const ready = await requireOwnerReady();
      const play = playAccountPda(ready.programId, ready.owner);
      const session = playSessionPda(ready.programId, ready.owner);
      let transaction: Transaction;
      if (kind === "fund-authorize" || kind === "authorize") {
        const maxStake = toAtomic(maxStakeInput);
        const maxCumulativeStake = toAtomic(budgetInput);
        const duration = Number(expiryInput);
        if (maxStake < 10_000_000n || maxStake > 10_000_000_000n || maxCumulativeStake < maxStake ||
          !Number.isSafeInteger(duration) || duration < 240 || duration > 20_000) {
          throw new Error("Set a 0.01–10 SOL per-bet limit, a larger total limit, and 240–20,000 expiry slots.");
        }
        const observedSlot = BigInt(await connection.getSlot("confirmed"));
        candidate = new InMemoryPlaySession({
          owner: ready.owner, programId: ready.programId, genesisHash: ready.genesisHash,
          expiresAtSlot: observedSlot + BigInt(duration), maxStake, maxCumulativeStake,
        }, observedSlot);
        if (kind === "fund-authorize") {
          const amount = toAtomic(fundAmount);
          transaction = await method(ready.program, "fundAndAuthorizePlay", toBN(amount), candidate.delegate,
            toBN(candidate.expiresAtSlot), toBN(maxStake), toBN(maxCumulativeStake)).accountsStrict({
              play, session, owner: ready.owner, systemProgram: SystemProgram.programId,
            }).transaction();
        } else {
          if (!balance) throw new Error("Fund Play Balance before authorizing a session.");
          transaction = await method(ready.program, "authorizePlaySession", candidate.delegate,
            toBN(candidate.expiresAtSlot), toBN(maxStake), toBN(maxCumulativeStake)).accountsStrict({
              play, session, owner: ready.owner, systemProgram: SystemProgram.programId,
            }).transaction();
        }
      } else if (kind === "fund") {
        if (!balance) throw new Error("Use Fund & enable for your first Play Balance deposit.");
        transaction = await method(ready.program, "fundPlay", toBN(toAtomic(fundAmount))).accountsStrict({
          play, owner: ready.owner, systemProgram: SystemProgram.programId,
        }).transaction();
      } else if (kind === "revoke") {
        if (!grant?.active) throw new Error("No active session to revoke.");
        sessionRef.current?.deactivate();
        transaction = await method(ready.program, "revokePlaySession").accountsStrict({ session, owner: ready.owner }).transaction();
      } else {
        const amount = toAtomic(withdrawAmount);
        if (!balance || amount > balance.balance) throw new Error("Withdrawal exceeds available Play Balance.");
        transaction = await method(ready.program, "withdrawPlay", toBN(amount)).accountsStrict({ play, owner: ready.owner }).transaction();
      }
      const signature = await sendWalletTransactionHttp(connection, anchorWallet!, ready.owner, transaction);
      if (candidate) {
        sessionRef.current?.dispose();
        sessionRef.current = candidate;
        candidate = null;
        const verified = await readVerifiedPlaySessionGrant(connection, ready.idl, ready.programId, ready.owner, ready.genesisHash);
        sessionRef.current.activate(verified.grant, verified.observedSlot);
      }
      if (kind === "revoke") { sessionRef.current?.dispose(); sessionRef.current = null; }
      if (kind === "withdraw") setWithdrawAmount("");
      setNotice({ tone: "success", message: kind === "fund-authorize" ? "Play Balance funded and session enabled."
        : kind === "fund" ? "Play Balance funded." : kind === "authorize" ? "New session enabled."
          : kind === "revoke" ? "Session revoked." : "SOL returned to your wallet.", signature });
      await refresh();
    } catch (cause) {
      if (candidate) candidate.dispose();
      if (cause instanceof UnknownSignedTransactionError) {
        setNotice({ tone: "error", message: "Wallet signed, but confirmation is unknown. Check the transaction before retrying. A lost session key requires reauthorization.", signature: cause.signature });
      } else setNotice({ tone: "error", message: cause instanceof Error ? cause.message : "Play Balance transaction failed." });
    } finally { actionLock.current = false; setBusy(null); }
  }

  async function ownerCashout() {
    if (actionLock.current || !position || position.settled || position.requestedBps > 0) return;
    actionLock.current = true;
    setBusy("owner-cashout");
    setNotice(null);
    try {
      const ready = await requireOwnerReady();
      const [bet, onChainRound, slot] = await Promise.all([
        readProgramAccount(connection, ready.idl, ready.programId, position.address, "PlayBet"),
        readProgramAccount(connection, ready.idl, ready.programId, position.round, "Round"),
        connection.getSlot("processed"),
      ]);
      if (!bet || !onChainRound || asInteger(onChainRound.state, "Round state") !== 0 ||
        bet.settled === true || asInteger(bet.requested_bps, "Cashout quote") > 0) {
        throw new Error("The on-chain Play Bet is no longer open for cashout.");
      }
      const start = asU64(onChainRound.start_slot, "Round start");
      const end = asU64(onChainRound.end_slot, "Round end");
      if (BigInt(slot) <= start || BigInt(slot) > end ||
        multiplierAtSlot(String(start), String(slot), String(end)) > asInteger(bet.max_cashout_bps, "Play Bet cap")) {
        throw new Error("The on-chain cashout window has closed.");
      }
      // The owner is explicitly allowed by the contract even when the in-memory
      // delegate was lost or revoked. The owner also pays this fallback fee.
      const transaction = await method(ready.program, "requestPlayCashout").accountsStrict({
        round: position.round, playBet: position.address,
        session: playSessionPda(ready.programId, ready.owner),
        authority: ready.owner, sponsor: ready.owner,
      }).transaction();
      const signature = await sendWalletTransactionHttp(connection, anchorWallet!, ready.owner, transaction);
      if (pendingRelay?.action === "cashout") {
        watchTokenRef.current += 1;
        setPendingRelay(null);
      }
      setNotice({ tone: "success", message: "Cashout request confirmed. The execution slot set its quote; result follows reveal.", signature });
      await refresh();
    } catch (cause) {
      const finalized = position && owner && programId
        ? await readFinalizedPlayCashout(connection, programId, position.address, position.round, owner)
        : { kind: "unknown" as const };
      if (finalized.kind === "recorded") {
        watchTokenRef.current += 1;
        setPendingRelay(null);
        setNotice({ tone: "success", message: `Cashout request recorded on-chain at ${formatMultiplier(finalized.requestedBps, 4)}. Result follows reveal.` });
        await refresh();
      } else {
        const original = cause instanceof Error ? cause.message : "Could not send owner cashout.";
        const uncertainty = finalized.kind === "unknown"
          ? " Finalized cashout state could not be verified; check the position before retrying."
          : pendingRelay?.action === "cashout" ? " The relay request may still land; watch the on-chain position." : "";
        setNotice({ tone: pendingRelay?.action === "cashout" ? "info" : "error", message: original + uncertainty,
          signature: cause instanceof UnknownSignedTransactionError ? cause.signature : undefined });
      }
    } finally { actionLock.current = false; setBusy(null); }
  }

  const capBps = parseMultiplierBps(target);
  const stake = useMemo(() => { try { return toAtomic(betAmount); } catch { return null; } }, [betAmount]);
  const positionWindow = position ? cashoutWindow(String(position.startSlot), String(position.endSlot), position.maxCashoutBps) : null;
  const ownerObservedSlot = recoverySlot && recoverySlot.address === position?.address.toBase58()
    ? recoverySlot.slot : observedSlot;
  const windowPhase = positionWindow ? cashoutWindowPhase(positionWindow, ownerObservedSlot) : "unknown";
  const sponsoredWindow = positionWindow && grant ? sponsoredCashoutWindow(positionWindow, String(grant.expiresAtSlot)) : null;
  const sponsoredPhase = sponsoredWindow ? cashoutWindowPhase(sponsoredWindow, observedSlot) : "closed";
  const localSession = sessionRef.current;
  const sessionReady = Boolean(localSession && grant?.active && grant.delegate.equals(localSession.delegate) &&
    observedSlot && BigInt(observedSlot) <= grant.expiresAtSlot);
  const canPlace = Boolean(sponsoredAvailable && owner && live && round?.phase === "betting" && round.startSlot && round.endSlot &&
    stake && stake >= 10_000_000n && stake <= 10_000_000_000n && capBps !== null && capBps >= 10_103 &&
    maxReachableBps !== null && capBps <= maxReachableBps && balance && balance.balance >= stake &&
    grant && sessionReady && stake <= grant.maxStake && stake <= grant.maxCumulativeStake - grant.usedStake &&
    BigInt(round.endSlot) <= grant.expiresAtSlot && observedSlot && BigInt(observedSlot) < BigInt(round.startSlot) &&
    !(position?.roundId === round.id) && !pendingInvite && !accountError && !positionError && !pendingRelay && !busy);
  const canCashout = Boolean(sponsoredAvailable && owner && sessionReady && position && !position.settled &&
    position.roundState === 0 && position.requestedBps === 0 && sponsoredPhase === "open" && !pendingRelay && !busy);
  const canOwnerCashout = Boolean(accountAccessReady && owner && position && !position.settled &&
    position.roundState === 0 && position.requestedBps === 0 && windowPhase === "open" &&
    (!pendingRelay || pendingRelay.action === "cashout") && !busy);
  const sessionChangePaused = Boolean(position && !position.settled && position.roundState === 0);

  function watchUncertainSubmission(action: "place" | "cashout", selectedId: string, lastValidBlockHeight: number,
    signature?: string, replayRequest?: { action: "place" | "cashout"; owner: string; transactionBase64: string; lastValidBlockHeight: number },
    replayLastSlot?: string) {
    const startedFor = contextRef.current;
    const token = ++watchTokenRef.current;
    let knownSignature = signature;
    setPendingRelay({ action, roundId: selectedId, signature: knownSignature });
    void (async () => {
      while (mountedRef.current && contextRef.current === startedFor && watchTokenRef.current === token) {
        await new Promise((resolve) => window.setTimeout(resolve, 3_000));
        if (!mountedRef.current || contextRef.current !== startedFor || watchTokenRef.current !== token) return;
        try {
          if (programId && idl && owner) {
            const roundAddress = roundPda(programId, selectedId);
            const betAddress = playBetPda(programId, roundAddress, owner);
            const bet = await readProgramAccount(connection, idl, programId, betAddress, "PlayBet");
            if (bet && (action === "place" || asInteger(bet.requested_bps, "Cashout quote") > 0)) {
              watchTokenRef.current += 1;
              setPendingRelay(null);
              setNotice({ tone: "success", message: action === "place" ? "Bet found on Solana." : "Cashout request found on Solana. Result follows reveal.", signature: knownSignature });
              await refresh();
              return;
            }
          }
        } catch { /* Unknown account state cannot unlock a second submission. */ }
        if (knownSignature) {
          try {
            const status = await connection.getSignatureStatus(knownSignature, { searchTransactionHistory: true });
            if (status.value?.err) {
              watchTokenRef.current += 1;
              setPendingRelay(null);
              setNotice({ tone: "error", message: `${action === "cashout" ? "Cashout request" : "Bet"} failed on-chain. You can send a fresh request while the window remains open.`, signature: knownSignature });
              await refresh();
              return;
            }
          } catch { /* Unknown status keeps the duplicate guard in place. */ }
        }
        // A retry posts the same delegate-signed bytes. The relay persists and
        // rebroadcasts its exact sponsor-signed bytes under the original budget.
        if (action === "cashout" && replayRequest && replayLastSlot) {
          try {
            const [height, slot] = await Promise.all([connection.getBlockHeight("confirmed"), connection.getSlot("processed")]);
            if (height < lastValidBlockHeight && BigInt(slot) <= BigInt(replayLastSlot)) {
              const response = await fetch(`${engineUrl}/api/play/submit`, {
                method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(replayRequest),
              });
              if (response.ok) {
                const receipt = await response.json() as { signature?: unknown; lastValidBlockHeight?: unknown };
                if (receipt.lastValidBlockHeight === lastValidBlockHeight && typeof receipt.signature === "string") {
                  knownSignature = receipt.signature;
                  setPendingRelay({ action, roundId: selectedId, signature: knownSignature });
                }
              } else {
                const error = await responseError(response);
                if (error.signature) knownSignature = error.signature;
              }
            }
          } catch { /* Retry only while the same signed request remains eligible. */ }
        }
        try {
          if (await connection.getBlockHeight("confirmed") > lastValidBlockHeight) {
            // Check the deterministic account once more after expiry.
            if (!programId || !idl || !owner) continue;
            const bet = await readProgramAccount(connection, idl, programId,
              playBetPda(programId, roundPda(programId, selectedId), owner), "PlayBet");
            if (bet && (action === "place" || asInteger(bet.requested_bps, "Cashout quote") > 0)) {
              watchTokenRef.current += 1;
              setPendingRelay(null);
              setNotice({ tone: "success", message: action === "place" ? "Bet found on Solana." : "Cashout request found on Solana. Result follows reveal.", signature: knownSignature });
              await refresh();
              return;
            }
            watchTokenRef.current += 1;
            setPendingRelay(null);
            setNotice({ tone: "error", message: "The signed blockhash expired and the action was not found on-chain. Refresh before retrying.", signature: knownSignature });
            await refresh();
            return;
          }
        } catch { /* Keep the duplicate guard while RPC is uncertain. */ }
      }
    })();
  }

  async function relayAction(action: "place" | "cashout") {
    if (actionLock.current || (action === "place" ? !canPlace : !canCashout)) return;
    if (action === "place" && readPendingReferral()) {
      setNotice({ tone: "error", message: "Review or dismiss the saved invite before betting." });
      return;
    }
    actionLock.current = true;
    setBusy(action);
    setNotice(null);
    let lastValidBlockHeight: number | null = null;
    let attemptedPost = false;
    let replayRequest: { action: "place" | "cashout"; owner: string; transactionBase64: string; lastValidBlockHeight: number } | undefined;
    let selectedId = action === "place" ? round?.id || "" : position?.roundId || "";
    try {
      if (action === "place") assertWagerModeAvailable("standard", "play-balance", null);
      const ready = await requireReady();
      const signer = sessionRef.current;
      if (!signer) throw new Error("Session key is missing. Reauthorize this tab with your wallet.");
      const verified = await readVerifiedPlaySessionGrant(connection, ready.idl, ready.programId, ready.owner, ready.current.genesisHash);
      signer.activate(verified.grant, verified.observedSlot);
      let transaction: Transaction;
      let intent: Parameters<InMemoryPlaySession["prepareSponsoredTransaction"]>[0]["action"];
      if (action === "place") {
        if (!round?.startSlot || !round.endSlot || capBps === null || stake === null || round.phase !== "betting") throw new Error("No open round is ready for this bet.");
        const roundAddress = roundPda(ready.programId, round.id);
        const onChainRound = await readProgramAccount(connection, ready.idl, ready.programId, roundAddress, "Round");
        if (!onChainRound || asInteger(onChainRound.state, "Round state") !== 0 ||
          asU64(onChainRound.start_slot, "Round start") !== BigInt(round.startSlot) ||
          asU64(onChainRound.end_slot, "Round end") !== BigInt(round.endSlot) ||
          hex(Uint8Array.from(onChainRound.seed_commitment as number[])) !== round.commitment) {
          throw new Error("Engine round differs from Solana. Refresh before betting.");
        }
        if (await connection.getAccountInfo(playBetPda(ready.programId, roundAddress, ready.owner), "confirmed")) {
          throw new Error("This wallet already has a Play Balance bet in this round.");
        }
        if (!balance || balance.balance < stake) throw new Error("Play Balance is below the selected bet.");
        if (verified.observedSlot >= BigInt(round.startSlot)) throw new Error("Betting cutoff has passed on-chain.");
        intent = { kind: "place", round: roundAddress, roundStartSlot: BigInt(round.startSlot),
          roundEndSlot: BigInt(round.endSlot), stake, maxCashoutBps: capBps };
        transaction = await method(ready.program, "placePlayBet", toBN(stake), capBps).accountsStrict({
          vault: vaultPda(ready.programId), round: roundAddress,
          play: playAccountPda(ready.programId, ready.owner),
          session: playSessionPda(ready.programId, ready.owner),
          playBet: playBetPda(ready.programId, roundAddress, ready.owner),
          delegate: signer.delegate, sponsor: ready.sponsor, systemProgram: SystemProgram.programId,
        }).transaction();
        selectedId = round.id;
      } else {
        if (!position) throw new Error("Play Balance bet is unavailable on-chain.");
        const [onChainBet, onChainRound] = await Promise.all([
          readProgramAccount(connection, ready.idl, ready.programId, position.address, "PlayBet"),
          readProgramAccount(connection, ready.idl, ready.programId, position.round, "Round"),
        ]);
        if (!onChainBet || !onChainRound || asInteger(onChainRound.state, "Round state") !== 0 ||
          asInteger(onChainBet.requested_bps, "Cashout quote") !== 0 || onChainBet.settled === true) {
          throw new Error("The on-chain bet is no longer open for cashout.");
        }
        const startSlot = asU64(onChainRound.start_slot, "Round start");
        const endSlot = asU64(onChainRound.end_slot, "Round end");
        const maxCashoutBps = asInteger(onChainBet.max_cashout_bps, "Play Bet cap");
        const onChainWindow = cashoutWindow(String(startSlot), String(endSlot), maxCashoutBps);
        const relayWindow = onChainWindow ? sponsoredCashoutWindow(onChainWindow, String(verified.grant.expiresAtSlot)) : null;
        if (!relayWindow || cashoutWindowPhase(relayWindow, String(verified.observedSlot)) !== "open") {
          throw new Error("The on-chain cashout slot is outside this bet's cap window.");
        }
        intent = { kind: "cashout", round: position.round, roundStartSlot: startSlot,
          roundEndSlot: endSlot, betMaxCashoutBps: maxCashoutBps, betRequestedBps: 0 };
        transaction = await method(ready.program, "requestPlayCashout").accountsStrict({
          round: position.round, playBet: position.address,
          session: playSessionPda(ready.programId, ready.owner),
          authority: signer.delegate, sponsor: ready.sponsor,
        }).transaction();
        selectedId = position.roundId;
      }
      const blockResponse = await fetch(`${engineUrl}/api/play/blockhash`, { cache: "no-store" });
      if (!blockResponse.ok) throw await responseError(blockResponse);
      const block = await blockResponse.json() as { blockhash?: unknown; lastValidBlockHeight?: unknown };
      if (typeof block.blockhash !== "string" || !Number.isSafeInteger(block.lastValidBlockHeight)) throw new Error("Play relay returned an invalid blockhash.");
      lastValidBlockHeight = block.lastValidBlockHeight as number;
      const prepared = await signer.prepareSponsoredTransaction({
        transaction, sponsor: ready.sponsor, blockhash: block.blockhash,
        lastValidBlockHeight, observedSlot: verified.observedSlot,
        observedGenesisHash: ready.current.genesisHash, grant: verified.grant,
        action: intent, minRemainingSlots: 2n,
      });
      const transactionBase64 = btoa(String.fromCharCode(...prepared.serializedTransaction));
      replayRequest = { action, owner: ready.owner.toBase58(), transactionBase64, lastValidBlockHeight };
      if (action === "place" && readPendingReferral()) throw new Error("A saved invite appeared before submission. Review or dismiss it first.");
      if (action === "place") rememberPlayPositionHint(ready.owner, ready.programId, ready.current.genesisHash, selectedId);
      setPendingRelay({ action, roundId: selectedId });
      attemptedPost = true;
      const response = await fetch(`${engineUrl}/api/play/submit`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify(replayRequest),
      });
      if (!response.ok) throw await responseError(response);
      const receipt = await response.json() as { signature?: unknown; lastValidBlockHeight?: unknown };
      if (typeof receipt.signature !== "string" || !receipt.signature) throw new Error("Play relay did not return a transaction signature.");
      if (receipt.lastValidBlockHeight !== lastValidBlockHeight) throw new Error("Play relay returned a different blockhash lifetime.");
      setNotice({ tone: "info", message: action === "place" ? "Bet sent. Checking Solana inclusion before calling it placed."
        : "Cashout request sent. The on-chain execution slot determines its quote.", signature: receipt.signature });
      watchUncertainSubmission(action, selectedId, lastValidBlockHeight, receipt.signature,
        action === "cashout" ? replayRequest : undefined, sponsoredWindow?.lastSlot);
    } catch (cause) {
      if (attemptedPost && !(cause instanceof PlayRelayError && (cause.status === 409 || cause.status === 429))) {
        const signature = cause instanceof PlayRelayError ? cause.signature : undefined;
        setNotice({ tone: "error", message: "Relay acknowledgement is uncertain. Refresh on-chain state and wait for blockhash expiry before retrying.", signature });
        // Keep the action locked for this round until the signed blockhash expires.
        if (lastValidBlockHeight !== null) {
          watchUncertainSubmission(action, selectedId, lastValidBlockHeight, signature,
            action === "cashout" ? replayRequest : undefined, sponsoredWindow?.lastSlot);
        }
      } else {
        setPendingRelay(null);
        setNotice({ tone: "error", message: cause instanceof Error ? cause.message : "Play relay action failed.",
          signature: cause instanceof PlayRelayError ? cause.signature : undefined });
        void refresh();
      }
    } finally { actionLock.current = false; setBusy(null); }
  }

  const sessionStatus = !owner ? "Connect wallet" : accountReadUnavailable ? accountLoaded ? "Last verified · refresh needed" : "Account unavailable"
    : !accountLoaded ? "Checking on-chain account"
    : !grant ? "No session" : !grant.active ? "Revoked" : !sessionReady ? "Reauthorize this tab" : "Ready";
  const positionStatus = position ? position.settled
    ? position.roundState === 2 ? `Refunded · ${formatSol(position.payout, 9)} SOL to Play Balance`
      : position.payout > 0n ? `Won · ${formatSol(position.payout, 9)} SOL to Play Balance` : "Settled · no payout"
    : position.roundState === 2 ? "Round cancelled · refund pending"
      : position.roundState === 1 ? position.requestedBps > 0 && position.crashBps !== null && position.requestedBps <= position.crashBps
        ? "Winning request · automatic settlement pending" : "Result revealed · automatic settlement pending"
        : position.requestedBps > 0 ? `Cashout recorded at ${formatMultiplier(position.requestedBps, 4)}`
          : pendingRelay?.action === "cashout" ? "Cashout sent · checking chain" : "Awaiting cashout request" : null;

  return <div className={styles.root}>
    {!accountAccessReady ? <div className={styles.preview} role="status"><strong>Play Balance unavailable</strong><p>{availability}</p><span>{live ? "Use the Wallet tab for a wallet-signed bet." : "New bets are paused until the game feed returns."}</span></div> : <>
      {!relayOnline && <div className={styles.preview} role="status"><strong>Play relay offline</strong><p>{availability} Wallet actions and position recovery remain available.</p></div>}
      <div className={styles.balance}><span>PLAY BALANCE</span><strong>{balance ? formatSol(balance.balance, 4) : accountLoaded ? "0.0000" : "—"}<small> SOL</small></strong><p>Separate from your wallet and bankroll shares. Bets draw from here; settled payouts return here.</p></div>
      {accountReadUnavailable && accountLoaded && <p className={styles.warning} role="status">Last verified balance shown. The current on-chain read is unavailable; refresh before funding or withdrawing.</p>}
      {!owner && <p className={styles.note}>Connect your wallet to fund Play Balance.</p>}
      {accountError && <p className={styles.error} role="alert">{accountError}</p>}
      {positionError && <p className={styles.warning} role="alert">Play Bet lookup unavailable: {positionError} Refresh the on-chain position before placing another bet.</p>}
      <div className={styles.session}><span>SESSION</span><strong>{sessionStatus}</strong><button type="button" onClick={() => void refresh(true)} aria-label="Refresh Play Balance" title="Refresh on-chain accounts"><RefreshCw size={14} /></button></div>
      {grant?.active && <p className={styles.limits}>Expires slot {String(grant.expiresAtSlot)} · {formatSol(grant.maxStake, 3)} SOL per bet · {formatSol(grant.maxCumulativeStake - grant.usedStake, 3)} SOL allowance left</p>}
      <details className={styles.controls}><summary>Fund, session & withdraw</summary>
        <label htmlFor="play-fund">Add SOL from wallet</label><div className={styles.inputRow}><input id="play-fund" type="number" min="0.001" step="0.001" inputMode="decimal" value={fundAmount} onChange={(event) => setFundAmount(event.target.value)} /><span>SOL</span></div>
        <div className={styles.limitGrid}><label>Per bet limit<input type="number" min="0.01" max="10" step="0.01" value={maxStakeInput} onChange={(event) => setMaxStakeInput(event.target.value)} /></label><label>Total spend limit<input type="number" min="0.01" step="0.01" value={budgetInput} onChange={(event) => setBudgetInput(event.target.value)} /></label><label>Session length · slots<input type="number" min="240" max="20000" step="100" value={expiryInput} onChange={(event) => setExpiryInput(event.target.value)} /></label></div>
        <p className={styles.note}>One wallet approval authorizes this tab’s temporary signer. It can only bet and request cashout within these limits. It cannot withdraw. Reloading loses the key and requires reauthorization.</p>
        {sessionChangePaused && <p className={styles.warning}>New authorizations pause while this bet is open. Revoking now removes popup-free cashout; the wallet fallback remains available.</p>}
        <div className={styles.actionRow}><button type="button" disabled={!sponsoredAvailable || !owner || !accountLoaded || !!busy || sessionChangePaused || !!accountError} onClick={() => void ownerAction("fund-authorize")}>{busy === "fund-authorize" ? "Confirm in wallet…" : "Fund & enable"}</button>{balance && <button type="button" disabled={!sponsoredAvailable || !owner || !!busy || !!accountError} onClick={() => void ownerAction("fund")}>Add only</button>}{balance && <button type="button" disabled={!sponsoredAvailable || !owner || !!busy || sessionChangePaused || !!accountError} onClick={() => void ownerAction("authorize")}>Reauthorize</button>}</div>
        {grant?.active && <button type="button" className={styles.textButton} disabled={!!busy} onClick={() => void ownerAction("revoke")}>Revoke session</button>}
        {balance && <div className={styles.withdraw}><label htmlFor="play-withdraw">Return SOL to wallet</label><div className={styles.inputRow}><input id="play-withdraw" type="number" min="0.000000001" step="any" inputMode="decimal" value={withdrawAmount} onChange={(event) => setWithdrawAmount(event.target.value)} /><button type="button" onClick={() => setWithdrawAmount(atomicInput(balance.balance))} disabled={!!accountError}>MAX</button></div><button type="button" disabled={!owner || !!busy || !withdrawAmount || !!accountError} onClick={() => void ownerAction("withdraw")}>{busy === "withdraw" ? "Confirm in wallet…" : "Withdraw to wallet"}</button></div>}
      </details>
      <div className={styles.betForm}><label htmlFor="play-bet-amount">BET AMOUNT <span>PLAY BALANCE</span></label><div className={styles.inputRow}><input id="play-bet-amount" type="number" min="0.01" max="10" step="0.001" inputMode="decimal" value={betAmount} onChange={(event) => setBetAmount(event.target.value)} /><span>SOL</span></div><label htmlFor="play-cap">CASHOUT CAP <span>×</span></label><div className={styles.inputRow}><input id="play-cap" type="number" min="1.0103" step="0.0001" inputMode="decimal" value={target} onChange={(event) => setTarget(event.target.value)} /><span>×</span></div>{round?.phase === "betting" && maxReachableBps !== null && <button className={styles.textButton} type="button" onClick={() => setTarget((maxReachableBps / 10_000).toFixed(4))}>Full flight · {formatMultiplier(maxReachableBps, 4)}</button>}
        <p className={styles.note}>The cap ends your request window; it does not cash out automatically. This flight’s outcome is revealed afterward.</p>
        {round?.phase === "betting" && <div className={styles.cutoff}>Bet must land before slot <strong>{round.startSlot}</strong>.</div>}
        <button type="button" className={styles.primary} disabled={!canPlace} onClick={() => void relayAction("place")}>{busy === "place" || pendingRelay?.action === "place" ? "Checking bet on-chain…" : "Place bet · no wallet popup"}<ArrowUpRight size={16} /></button>
        <p className={styles.note}>Standard wager · no referral payout.</p>
        {!canPlace && <p className={styles.note}>{pendingInvite ? "Link or dismiss the saved invite above before betting." : !relayOnline ? "Sponsored bets are paused until the play relay returns." : positionError ? "Refresh the on-chain Play Bet lookup before betting." : !sessionReady ? "Fund and enable a session to play." : !live ? "Waiting for a healthy round feed." : !balance || stake === null || balance.balance < stake ? "Fund Play Balance for this bet." : round?.phase !== "betting" ? "Betting opens next round." : "Review the cap, allowance, and start-slot cutoff."}</p>}
      </div>
      {position && <div className={styles.position}>
        <div className={styles.positionHead}>
          <strong>Round #{position.roundId}</strong>
          <span>{formatSol(position.stake, 3)} SOL</span>
        </div>
        <p role="status">{positionStatus}</p>
        {position.requestedBps > 0 && !position.settled &&
          <small>A recorded request wins only if the later revealed crash reaches its quote.</small>}
        {positionWindow && position.roundState === 0 && position.requestedBps === 0 &&
          <div className={styles.cutoff}>Request must land by slot <strong>{positionWindow.lastSlot}</strong>
            {sponsoredWindow && <> · no-popup request by <strong>{sponsoredWindow.lastSlot}</strong></>}
            {windowPhase === "open" ? ` · ${String(BigInt(positionWindow.lastSlot) - BigInt(ownerObservedSlot || positionWindow.lastSlot) + 1n)} observed slots left`
              : windowPhase === "closed" ? " · window closed" : " · waiting for flight"}</div>}
        {position.roundState === 0 && position.requestedBps === 0 && sessionReady && sponsoredAvailable && sponsoredPhase !== "closed" &&
          <button type="button" className={styles.cashout} disabled={!canCashout} onClick={() => void relayAction("cashout")}>
            {busy === "cashout" || pendingRelay?.action === "cashout" ? "Checking cashout on-chain…"
              : sponsoredPhase === "open" ? "Request cashout · no wallet popup" : "Waiting for flight"}
            <ArrowUpRight size={16} />
          </button>}
        {position.roundState === 0 && position.requestedBps === 0 && (!sessionReady || !sponsoredAvailable || sponsoredPhase === "closed") &&
          <button type="button" className={styles.cashout} disabled={!canOwnerCashout} onClick={() => void ownerCashout()}>
            {busy === "owner-cashout" ? "Confirm in wallet…" : "Cash out · approve in wallet"}
            <ArrowUpRight size={16} />
          </button>}
        {position.roundState === 0 && position.requestedBps === 0 && sessionReady && sponsoredAvailable && sponsoredPhase !== "closed" &&
          <button type="button" className={styles.textButton} disabled={!canOwnerCashout} onClick={() => void ownerCashout()}>
            Use wallet approval instead
          </button>}
        {pendingRelay?.action === "cashout" && position.roundState === 0 && position.requestedBps === 0 &&
          <small>Relay request is unconfirmed. Wallet cashout checks the bet again; if the relay request lands first, your wallet transaction may fail and still cost a network fee.</small>}
        {position.roundState === 0 && position.requestedBps === 0 &&
          <small>Clicking sends a request. The on-chain inclusion slot sets its quote; network delay can miss the cutoff.</small>}
        <Link href={`/fairness?round=${encodeURIComponent(position.roundId)}&bet=${encodeURIComponent(position.address.toBase58())}`}>
          Verify this bet <ArrowUpRight size={13} />
        </Link>
      </div>}
    </>}
    {notice && <div className={`${styles.notice} ${styles[notice.tone]}`} role={notice.tone === "error" ? "alert" : "status"}>{notice.message}{notice.signature && <a href={`https://explorer.solana.com/tx/${notice.signature}${explorerSuffix}`} target="_blank" rel="noreferrer"> View {shortAddress(notice.signature, 6)} <ArrowUpRight size={12} /></a>}</div>}
  </div>;
}
