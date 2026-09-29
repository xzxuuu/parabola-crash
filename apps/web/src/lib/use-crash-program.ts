"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Program } from "@coral-xyz/anchor";
import { useAnchorWallet, type WalletContextState } from "@solana/wallet-adapter-react";
import { PublicKey, SystemProgram, type Connection } from "@solana/web3.js";
import { hex, multiplierAtSlot } from "@crash/fairness";
import { betPda, configuredProgramId, exitGuardPda, makeProgram, positionPda, PROGRAM_ID_TEXT, roundPda, toAtomic, toBN, vaultPda } from "./solana-program";
import { assertTransactionCluster } from "./cluster";
import { broadcastWalletTransactionHttp, confirmSignatureHttp, sendWalletTransactionHttp, UnknownSignedTransactionError } from "./http-transaction";
import { isRateLimitError, needsRpcCashoutSlot, retryRateLimited } from "./rpc-resilience";
import { isBetAlreadySettledError } from "./claim-error";
import { normalizeDecodedVault } from "./decoded-accounts";
import { quoteVaultDeposit, quoteVaultWithdrawal, type VaultQuoteInputs } from "./vault-quote";
import { verifySettledPayout } from "./settlement-receipt";
import { CrashProgramReadRequests, crashProgramValueForScope, isCrashProgramReadScopeCurrent, updateCrashProgramReadSnapshot,
  type CrashProgramReadScope, type CrashProgramReadSnapshot } from "./crash-program-read-scope";

type WalletReadValues = {
  walletLamports: string | null;
  positionShares: string | null;
  vaultUnsettledStakes: string | null;
  vaultQuoteInputs: VaultQuoteInputs | null;
  vaultQuoteError: string | null;
};
const emptyWalletReads: WalletReadValues = {
  walletLamports: null, positionShares: null, vaultUnsettledStakes: null,
  vaultQuoteInputs: null, vaultQuoteError: null,
};

export type ActiveBet = {
  address: string;
  roundAddress: string;
  roundId: string;
  nonce: string;
  stakeLamports: string;
  maxCashoutBps: number;
  requestedBps: number;
  roundState: number;
  crashBps: number | null;
  startSlot: string;
  endSlot: string;
  settled: boolean;
};

export type SettledBetReceipt = {
  owner: string;
  address: string;
  roundId: string;
  stakeLamports: string;
  requestedBps: number;
  crashBps: number | null;
  result: "win" | "loss" | "refund" | "mismatch";
  payoutLamports: string;
  expectedPayoutLamports: string;
  createdAt: number;
};

export type WalletSubmission = {
  kind: "bet" | "cashout";
  owner: string;
  programId: string;
  address: string;
  roundId: string;
  roundAddress: string;
  startSlot: string;
  endSlot: string;
  signature: string;
  lastValidBlockHeight: number;
  status: "submitted" | "unknown" | "confirmed" | "recorded" | "failed";
  createdAt: number;
};

const SUBMISSIONS_KEY = "parabola-wallet-submissions-v1";

function storedSubmissions(programId: string | null): WalletSubmission[] {
  if (!programId || typeof window === "undefined") return [];
  try {
    const raw = JSON.parse(window.sessionStorage.getItem(SUBMISSIONS_KEY) || "[]") as unknown;
    if (!Array.isArray(raw)) return [];
    return raw.filter((item): item is WalletSubmission => Boolean(item && typeof item === "object" &&
      (item.kind === "bet" || item.kind === "cashout") && item.programId === programId &&
      typeof item.owner === "string" && typeof item.address === "string" &&
      typeof item.signature === "string" && typeof item.roundId === "string" &&
      typeof item.roundAddress === "string" && typeof item.startSlot === "string" && typeof item.endSlot === "string" &&
      Number.isSafeInteger(item.lastValidBlockHeight) && Number.isSafeInteger(item.createdAt) &&
      item.createdAt <= Date.now() && Date.now() - item.createdAt < 24 * 60 * 60 * 1000 &&
      ["submitted", "unknown", "confirmed", "recorded", "failed"].includes(item.status)));
  } catch { return []; }
}

function accountAccessor(program: Program, name: string) {
  return (program.account as unknown as Record<string, {
    fetchNullable: (address: PublicKey, commitment?: "processed" | "confirmed") => Promise<Record<string, unknown> | null>;
    all: (filters?: Array<{ memcmp: { offset: number; bytes: string } } | { dataSize: number }>) => Promise<Array<{ publicKey: PublicKey; account: Record<string, unknown> }>>;
  }>)[name];
}

function bnString(value: unknown): string {
  return String(value ?? "0");
}

function randomNonce(): bigint {
  const words = new Uint32Array(2);
  crypto.getRandomValues(words);
  return (BigInt(words[0]) << 32n) | BigInt(words[1]);
}

export function useCrashProgram({ connection, wallet, roundId, enableVaultQuotes = false }: {
  connection: Connection;
  wallet: WalletContextState;
  roundId?: string;
  enableVaultQuotes?: boolean;
}) {
  const anchorWallet = useAnchorWallet();
  const [program, setProgram] = useState<Program | null>(null);
  const [ready, setReady] = useState(false);
  const [boundScope, setBoundScope] = useState<CrashProgramReadScope | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [walletReads, setWalletReads] = useState<CrashProgramReadSnapshot<WalletReadValues> | null>(null);
  const [vaultAbiReady, setVaultAbiReady] = useState(false);
  const vaultRent = useRef<CrashProgramReadSnapshot<bigint> | null>(null);
  const [activeBets, setActiveBets] = useState<ActiveBet[]>([]);
  const [recoveredBets, setRecoveredBets] = useState<Array<{ owner: string; bet: ActiveBet }>>([]);
  const [settledReceipts, setSettledReceipts] = useState<SettledBetReceipt[]>([]);
  const [submissions, setSubmissions] = useState<WalletSubmission[]>([]);
  const submissionsRef = useRef<WalletSubmission[]>([]);
  const watchedSignatures = useRef(new Set<string>());
  const cashoutGuards = useRef(new Set<string>());
  const [submissionsRestored, setSubmissionsRestored] = useState(false);
  const [betOwner, setBetOwner] = useState<string | null>(null);
  const [betQueryError, setBetQueryError] = useState<string | null>(null);
  const [chainSlot, setChainSlot] = useState<string | null>(null);
  const refreshRequests = useRef(new CrashProgramReadRequests());
  const pendingRef = useRef(false);
  const owner = wallet.connected ? wallet.publicKey : null;
  const programId = configuredProgramId();
  const ownerText = owner?.toBase58() || null;
  const adapter = wallet.wallet?.adapter;
  const rpcEndpoint = connection.rpcEndpoint;
  const readScope = useMemo<CrashProgramReadScope>(() => ({ owner: ownerText, adapter,
    connection, rpcEndpoint, programId: programId?.toBase58() || null, anchorWallet }),
  [ownerText, adapter, connection, rpcEndpoint, programId?.toBase58(), anchorWallet]);
  const readScopeRef = useRef(readScope);
  readScopeRef.current = readScope;
  const readyForOwner = ready && isCrashProgramReadScopeCurrent(boundScope, readScope);
  const { walletLamports, positionShares, vaultUnsettledStakes, vaultQuoteInputs, vaultQuoteError } =
    crashProgramValueForScope(walletReads, readScope) || emptyWalletReads;
  const publishWalletReads = useCallback((scope: CrashProgramReadScope, update: Partial<WalletReadValues>,
    current: () => boolean) => {
    setWalletReads((previous) => current() ? updateCrashProgramReadSnapshot(previous, scope,
      readScopeRef.current, emptyWalletReads, update) : previous);
  }, []);
  useEffect(() => () => refreshRequests.current.invalidate(), [readScope]);
  const scannedBets = betOwner === ownerText ? activeBets : [];
  const visibleBets = [...scannedBets, ...recoveredBets.filter((item) => item.owner === ownerText &&
    !scannedBets.some((bet) => bet.address === item.bet.address)).map((item) => item.bet)];
  const visibleSubmissions = submissions.filter((item) => item.owner === ownerText && item.programId === programId?.toBase58());
  const visibleSettledReceipts = settledReceipts.filter((item) => item.owner === ownerText);
  const pendingBetRoundIds = visibleSubmissions.filter((item) => item.kind === "bet" &&
    (item.status === "submitted" || item.status === "unknown" ||
      (item.status === "confirmed" && !visibleBets.some((bet) => bet.address === item.address))))
    .map((item) => item.roundId);
  const pendingCashoutAddresses = visibleSubmissions.filter((item) => item.kind === "cashout" &&
    item.status !== "failed").map((item) => item.address);

  const updateSubmissions = useCallback((update: (items: WalletSubmission[]) => WalletSubmission[]) => {
    const next = update(submissionsRef.current);
    submissionsRef.current = next;
    setSubmissions(next);
  }, []);

  useEffect(() => {
    const restored = storedSubmissions(programId?.toBase58() || null);
    submissionsRef.current = restored;
    setSubmissions(restored);
    cashoutGuards.current = new Set(restored.filter((item) => item.kind === "cashout" && item.status !== "failed")
      .map((item) => item.address));
    setSubmissionsRestored(true);
  }, [programId?.toBase58()]);
  useEffect(() => {
    if (!submissionsRestored) return;
    try { window.sessionStorage.setItem(SUBMISSIONS_KEY, JSON.stringify(submissions)); }
    catch { /* The current page can still guard duplicate wallet prompts. */ }
  }, [submissions, submissionsRestored]);

  useEffect(() => {
    let cancelled = false;
    setReady(false);
    setBoundScope(null);
    setProgram(null);
    setVaultAbiReady(false);
    if (!PROGRAM_ID_TEXT) { setError("Program not configured. Set NEXT_PUBLIC_PROGRAM_ID after deployment."); return; }
    if (!programId) { setError("NEXT_PUBLIC_PROGRAM_ID is not a valid Solana address."); return; }
    if (!anchorWallet || !isCrashProgramReadScopeCurrent(readScope, readScopeRef.current)) {
      setError("Connect a wallet to transact on-chain."); return;
    }
    (async () => {
      try {
        // Cluster identity is checked before accepting any program or vault account.
        // web3.js already retries 429 internally; this bounded extra attempt helps a
        // wallet connect recover from a short public RPC quota burst.
        const genesisHash = await retryRateLimited(() => connection.getGenesisHash(), { cancelled: () => cancelled });
        assertTransactionCluster(genesisHash, process.env.NEXT_PUBLIC_SOLANA_NETWORK || "devnet", process.env.NEXT_PUBLIC_ALLOW_MAINNET_TRANSACTIONS === "true", programId.toBase58());
        const [[programAccount, vaultAccount], client] = await Promise.all([
          retryRateLimited(() => connection.getMultipleAccountsInfo([programId, vaultPda(programId)], "confirmed"), { cancelled: () => cancelled }),
          makeProgram(connection, anchorWallet),
        ]);
        if (!programAccount?.executable) throw new Error("Configured program is not deployed or executable on this RPC network.");
        if (!vaultAccount || !vaultAccount.owner.equals(programId)) throw new Error("Vault is not initialized for the configured program.");
        if (!cancelled && isCrashProgramReadScopeCurrent(readScope, readScopeRef.current)) {
          const deposit = client.idl.instructions.find((item) => item.name === "deposit");
          const withdraw = client.idl.instructions.find((item) => item.name === "withdraw");
          setVaultAbiReady(deposit?.args.length === 2 && withdraw?.args.length === 2);
          setProgram(client); setBoundScope(readScope); setReady(true); setError(null);
        }
      } catch (cause) {
        if (!cancelled && isCrashProgramReadScopeCurrent(readScope, readScopeRef.current)) {
          setReady(false); setError(cause instanceof Error ? cause.message : "Program connection failed.");
        }
      }
    })();
    return () => { cancelled = true; };
  }, [readScope]);

  const readVaultQuoteInputs = useCallback(async (): Promise<VaultQuoteInputs> => {
    if (!program || !programId) throw new Error("Vault program is unavailable.");
    const account = await connection.getAccountInfo(vaultPda(programId), "confirmed");
    if (!account || !account.owner.equals(programId)) throw new Error("Vault account is unavailable on this network.");
    const decoded = normalizeDecodedVault(program.coder.accounts.decode("vault", account.data) as Record<string, unknown>);
    let rentReserve = crashProgramValueForScope(vaultRent.current, readScope);
    if (rentReserve === null) {
      rentReserve = BigInt(await connection.getMinimumBalanceForRentExemption(account.data.length, "confirmed"));
      if (isCrashProgramReadScopeCurrent(readScope, readScopeRef.current)) {
        vaultRent.current = { scope: readScope, value: rentReserve };
      }
    }
    return {
      lamports: BigInt(account.lamports), rentReserve,
      unsettledStakes: BigInt(decoded.unsettledStakes), accruedFees: BigInt(decoded.accruedFees),
      operatorBond: BigInt(decoded.operatorBond), totalShares: BigInt(decoded.totalShares),
    };
  }, [connection, program, programId?.toBase58(), readScope]);

  const refresh = useCallback(async () => {
    // Old receipt callbacks may still call their captured refresh. They must not
    // cancel a newer scope's read by advancing its shared refresh generation.
    if (readScope !== readScopeRef.current) return;
    if (!owner) { setActiveBets([]); setBetOwner(null); setBetQueryError(null); return; }
    const request = refreshRequests.current.begin(readScope, () => readScopeRef.current);
    if (!request) return;
    const current = request.isCurrent;
    try {
      const balance = await connection.getBalance(owner, "confirmed");
      if (current()) publishWalletReads(readScope, { walletLamports: String(balance) }, current);
    } catch { if (current()) publishWalletReads(readScope, { walletLamports: null }, current); }
    if (!current()) return;
    // A new scope may render while React still retains the previous client.
    // Program-derived reads wait for initialization in this exact scope.
    if (!program || !programId || boundScope !== readScope) {
      publishWalletReads(readScope, { positionShares: null, vaultUnsettledStakes: null,
        vaultQuoteInputs: null, vaultQuoteError: null }, current);
      setActiveBets([]); setBetOwner(owner.toBase58()); return;
    }
    try {
      const position = await accountAccessor(program, "position").fetchNullable(positionPda(programId, owner));
      if (current()) publishWalletReads(readScope, { positionShares: position ? bnString(position.shares) : "0" }, current);
    } catch { if (current()) publishWalletReads(readScope, { positionShares: null }, current); }
    if (!current()) return;
    try {
      const vault = await accountAccessor(program, "vault").fetchNullable(vaultPda(programId));
      if (current()) publishWalletReads(readScope, { vaultUnsettledStakes: vault ? bnString(vault.unsettledStakes) : null }, current);
    } catch { if (current()) publishWalletReads(readScope, { vaultUnsettledStakes: null }, current); }
    if (!current()) return;
    if (enableVaultQuotes) {
      try {
        const quoteInputs = await readVaultQuoteInputs();
        if (current()) publishWalletReads(readScope, { vaultQuoteInputs: quoteInputs, vaultQuoteError: null }, current);
      } catch (cause) {
        if (current()) {
          publishWalletReads(readScope, { vaultQuoteInputs: null,
            vaultQuoteError: cause instanceof Error ? cause.message : "Could not quote the vault from Solana." }, current);
        }
      }
    }
    if (!current()) return;
    try {
      // Bet layout (including discriminator): player starts at 40, settled bool at 120,
      // full account length is 122. Filter at RPC so historical settled bets do not grow this response.
      // The account query, not browser storage, recovers positions across devices.
      const accounts = await accountAccessor(program, "bet").all([
        { memcmp: { offset: 40, bytes: owner.toBase58() } },
        { memcmp: { offset: 120, bytes: "1" } }, // base58 for the single byte false (0x00)
        { dataSize: 122 },
      ]);
      const unresolved = accounts.filter(({ account }) => account.settled !== true);
      const roundCache = new Map<string, Promise<Record<string, unknown> | null>>();
      const itemResults = await Promise.allSettled(unresolved.map(async ({ publicKey, account }) => {
        const roundAddress = (account.round as PublicKey).toBase58();
        if (!roundCache.has(roundAddress)) roundCache.set(roundAddress, accountAccessor(program, "round").fetchNullable(new PublicKey(roundAddress)));
        const round = await roundCache.get(roundAddress)!;
        if (!round) throw new Error(`Round account ${roundAddress} is unavailable.`);
        return {
          address: publicKey.toBase58(), roundAddress, roundId: bnString(round.id), nonce: bnString(account.nonce),
          stakeLamports: bnString(account.stake), maxCashoutBps: Number(account.maxCashoutBps), requestedBps: Number(account.requestedBps || 0),
          roundState: Number(round.state), crashBps: Number(round.state) === 1 ? Number(round.crashBps) : null,
          startSlot: bnString(round.startSlot), endSlot: bnString(round.endSlot), settled: false,
        } as ActiveBet;
      }));
      if (current()) {
        const items = itemResults.map((result, index) => {
          if (result.status === "fulfilled") return result.value;
          const { publicKey, account } = unresolved[index];
          return {
            address: publicKey.toBase58(), roundAddress: (account.round as PublicKey).toBase58(), roundId: "?",
            nonce: bnString(account.nonce), stakeLamports: bnString(account.stake),
            maxCashoutBps: Number(account.maxCashoutBps), requestedBps: Number(account.requestedBps || 0),
            roundState: -1, crashBps: null, startSlot: "0", endSlot: "0", settled: false,
          } satisfies ActiveBet;
        });
        setActiveBets(items.sort((a, b) => a.roundId === "?" ? 1 : b.roundId === "?" ? -1 : BigInt(a.roundId) === BigInt(b.roundId) ? 0 : BigInt(a.roundId) < BigInt(b.roundId) ? 1 : -1));
        setRecoveredBets((known) => known.filter((item) => item.owner !== owner.toBase58() ||
          !items.some((bet) => bet.address === item.bet.address)));
        setBetOwner(owner.toBase58());
        setBetQueryError(itemResults.some((result) => result.status === "rejected") ? "One or more related round accounts could not be read. Refresh to retry." : null);
      }
    } catch (cause) {
      if (current()) {
        setBetQueryError(cause instanceof Error ? cause.message : "Could not read on-chain bets. Refresh to retry.");
      }
    }
  }, [connection, owner, program, programId?.toBase58(), roundId, enableVaultQuotes, readVaultQuoteInputs,
    boundScope, readScope, publishWalletReads]);

  const watchSubmission = useCallback((item: WalletSubmission) => {
    if (watchedSignatures.current.has(item.signature)) return;
    watchedSignatures.current.add(item.signature);
    void confirmSignatureHttp(connection, item.signature, item.lastValidBlockHeight)
      .then(() => {
        updateSubmissions((items) => items.map((entry) => entry.signature === item.signature
          ? { ...entry, status: item.kind === "cashout" ? "recorded" : "confirmed" } : entry));
        void refresh();
      })
      .catch(async (cause: unknown) => {
        const definitiveFailure = cause instanceof Error && /failed on-chain:/.test(cause.message);
        if (definitiveFailure && item.kind === "bet") {
          updateSubmissions((items) => items.map((entry) => entry.signature === item.signature ? { ...entry, status: "failed" } : entry));
          return;
        }
        if (definitiveFailure && item.kind === "cashout" && program) {
          try {
            const bet = await accountAccessor(program, "bet").fetchNullable(new PublicKey(item.address), "confirmed");
            const round = await accountAccessor(program, "round").fetchNullable(new PublicKey(item.roundAddress), "confirmed");
            if (bet && Number(bet.requestedBps) > 0) {
              updateSubmissions((items) => items.map((entry) => entry.signature === item.signature ? { ...entry, status: "recorded" } : entry));
              void refresh();
              return;
            }
            if (bet && round && Number(round.state) === 0 && Number(bet.requestedBps) === 0) {
              cashoutGuards.current.delete(item.address);
              updateSubmissions((items) => items.map((entry) => entry.signature === item.signature ? { ...entry, status: "failed" } : entry));
              void refresh();
              return;
            }
          } catch { /* An uncertain account read must retain the duplicate guard. */ }
        }
        updateSubmissions((items) => items.map((entry) => entry.signature === item.signature ? { ...entry, status: "unknown" } : entry));
      });
  }, [connection, program, refresh, updateSubmissions]);

  useEffect(() => {
    if (!submissionsRestored) return;
    for (const item of submissions) {
      if (item.status === "submitted" || item.status === "unknown") watchSubmission(item);
    }
  }, [submissions, submissionsRestored, watchSubmission]);

  useEffect(() => {
    if (!program || !programId || !ownerText || !submissionsRestored) return;
    const targets = submissions.filter((item) => item.owner === ownerText && item.programId === programId.toBase58() &&
      (item.kind === "bet"
        ? item.status !== "failed" && item.status !== "recorded" && !activeBets.some((bet) => bet.address === item.address)
        : item.status === "submitted" || item.status === "unknown"));
    if (targets.length === 0) return;
    let disposed = false;
    let inFlight = false;
    const poll = async () => {
      if (disposed || inFlight) return;
      inFlight = true;
      try {
        await Promise.all(targets.map(async (item) => {
          try {
            const address = new PublicKey(item.address);
            const roundAddress = new PublicKey(item.roundAddress);
            const [bet, round] = await Promise.all([
              accountAccessor(program, "bet").fetchNullable(address, "processed"),
              accountAccessor(program, "round").fetchNullable(roundAddress, "processed"),
            ]);
            if (disposed || !bet || !round) return;
            if (bet.settled === true) {
              setRecoveredBets((known) => known.filter((entry) => entry.bet.address !== item.address));
              if (item.kind === "bet") updateSubmissions((items) => items.map((entry) => entry.signature === item.signature ? { ...entry, status: "recorded" } : entry));
              return;
            }
            if (!(bet.player as PublicKey).equals(new PublicKey(item.owner)) ||
              !(bet.round as PublicKey).equals(roundAddress) ||
              !betPda(programId, roundAddress, new PublicKey(item.owner), BigInt(bnString(bet.nonce))).equals(address) ||
              bnString(round.id) !== item.roundId) return;
            const recovered: ActiveBet = {
              address: item.address, roundAddress: item.roundAddress, roundId: item.roundId,
              nonce: bnString(bet.nonce), stakeLamports: bnString(bet.stake),
              maxCashoutBps: Number(bet.maxCashoutBps), requestedBps: Number(bet.requestedBps || 0),
              roundState: Number(round.state), crashBps: Number(round.state) === 1 ? Number(round.crashBps) : null,
              startSlot: bnString(round.startSlot),
              endSlot: bnString(round.endSlot), settled: false,
            };
            setRecoveredBets((known) => [...known.filter((entry) => entry.bet.address !== item.address), { owner: item.owner, bet: recovered }]);
            if (item.kind === "cashout" && recovered.requestedBps > 0) {
              updateSubmissions((items) => items.map((entry) => entry.signature === item.signature ? { ...entry, status: "recorded" } : entry));
            }
          } catch { /* A lagging RPC should not hide an already recovered position. */ }
        }));
      } finally { inFlight = false; }
    };
    void poll();
    const timer = setInterval(() => void poll(), 1_500);
    return () => { disposed = true; clearInterval(timer); };
  }, [activeBets, ownerText, program, programId?.toBase58(), submissions, submissionsRestored, updateSubmissions]);

  useEffect(() => {
    if (!program || !programId || !ownerText || !submissionsRestored) return;
    // Only signatures created in this browser tab are known without a historical
    // wallet index. Each receipt still comes from a confirmed on-chain Bet account.
    const targets = submissions.filter((item) => item.kind === "bet" && item.owner === ownerText &&
      item.programId === programId.toBase58() && item.status !== "failed")
      .slice(-4).filter((item) => !settledReceipts.some((receipt) => receipt.address === item.address) &&
        !activeBets.some((bet) => bet.address === item.address));
    if (targets.length === 0) return;
    let disposed = false;
    let inFlight = false;
    const poll = async () => {
      if (disposed || inFlight) return;
      inFlight = true;
      try {
        for (const item of targets) {
          try {
            const address = new PublicKey(item.address);
            const roundAddress = new PublicKey(item.roundAddress);
            const bet = await accountAccessor(program, "bet").fetchNullable(address, "confirmed");
            if (disposed || !bet || bet.settled !== true) continue;
            if (!(bet.player as PublicKey).equals(new PublicKey(item.owner)) ||
              !(bet.round as PublicKey).equals(roundAddress) ||
              !betPda(programId, roundAddress, new PublicKey(item.owner), BigInt(bnString(bet.nonce))).equals(address)) continue;
            const round = await accountAccessor(program, "round").fetchNullable(roundAddress, "confirmed");
            if (disposed || !round || bnString(round.id) !== item.roundId) continue;
            const roundState = Number(round.state);
            const verified = verifySettledPayout({
              settled: true, roundState, crashBps: roundState === 1 ? Number(round.crashBps) : null,
              stakeLamports: bnString(bet.stake), requestedBps: Number(bet.requestedBps || 0),
              payoutLamports: bnString(bet.payout),
            });
            if (!verified) continue;
            setSettledReceipts((known) => [...known.filter((entry) => entry.address !== item.address), {
              owner: item.owner, address: item.address, roundId: item.roundId,
              stakeLamports: bnString(bet.stake), requestedBps: Number(bet.requestedBps || 0),
              crashBps: roundState === 1 ? Number(round.crashBps) : null,
              ...verified, createdAt: item.createdAt,
            }].sort((a, b) => b.createdAt - a.createdAt).slice(0, 4));
          } catch { /* Retain the unknown state until RPC can verify the account. */ }
        }
      } finally { inFlight = false; }
    };
    void poll();
    const timer = setInterval(() => void poll(), 6_000);
    return () => { disposed = true; clearInterval(timer); };
  }, [activeBets, ownerText, program, programId?.toBase58(), settledReceipts, submissions, submissionsRestored]);

  useEffect(() => { void refresh(); }, [refresh]);
  useEffect(() => {
    const interval = setInterval(() => void refresh(), 10_000);
    return () => clearInterval(interval);
  }, [refresh]);
  const hasOpenBet = visibleBets.some((bet) => bet.roundState === 0 && bet.requestedBps === 0);
  useEffect(() => {
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let nextDelay = 3_500;
    const updateSlot = async () => {
      if (disposed) return;
      if (!needsRpcCashoutSlot({ hasOpenBet })) {
        setChainSlot(null);
        nextDelay = 3_500;
      } else {
        try {
          const slot = await connection.getSlot("processed");
          if (!disposed) setChainSlot(String(slot));
          nextDelay = 3_500;
        } catch (cause) {
          if (!disposed) setChainSlot(null);
          nextDelay = isRateLimitError(cause) ? Math.min(nextDelay * 2, 15_000) : 5_000;
        }
      }
      if (!disposed) timer = setTimeout(() => void updateSlot(), nextDelay);
    };
    void updateSlot();
    return () => { disposed = true; if (timer) clearTimeout(timer); };
  }, [connection, hasOpenBet]);

  async function transact<T>(action: () => Promise<T>): Promise<T> {
    if (!readyForOwner || !isCrashProgramReadScopeCurrent(boundScope, readScopeRef.current) ||
        !program || !programId || !owner) throw new Error(error || "Connect a wallet and configure the program.");
    if (pendingRef.current) throw new Error("Another wallet transaction is still pending.");
    pendingRef.current = true;
    setPending(true);
    try { return await action(); }
    finally { pendingRef.current = false; setPending(false); void refresh(); }
  }

  async function placeBet({ amountSol, maxCashoutBps, roundId: selectedRoundId, expectedCommitment, expectedStartSlot, expectedEndSlot }: { amountSol: string; maxCashoutBps: number; roundId: string; expectedCommitment: string; expectedStartSlot: string; expectedEndSlot: string }) {
    return transact(async () => {
      if (submissionsRef.current.some((item) => item.kind === "bet" && item.owner === ownerText &&
        item.roundId === selectedRoundId && (item.status === "submitted" || item.status === "unknown" ||
          (item.status === "confirmed" && !visibleBets.some((bet) => bet.address === item.address))))) {
        throw new Error("This round already has a signed bet pending. Check its transaction status before betting again.");
      }
      const stake = toAtomic(amountSol);
      if (stake < 10_000_000n || stake > 10_000_000_000n) throw new Error("Bet must be between 0.01 and 10 SOL.");
      if (!Number.isInteger(maxCashoutBps) || maxCashoutBps < 10_103 || maxCashoutBps > 1_000_000) throw new Error("Cashout cap must be 1.0103× to 100×.");
      if (selectedRoundId !== roundId) throw new Error("The round changed. Review the next round before betting.");
      const round = roundPda(programId!, selectedRoundId);
      const roundAccount = await accountAccessor(program!, "round").fetchNullable(round);
      if (!roundAccount || Number(roundAccount.state) !== 0) throw new Error("On-chain round is not open.");
      if (bnString(roundAccount.startSlot) !== expectedStartSlot || bnString(roundAccount.endSlot) !== expectedEndSlot) throw new Error("Engine round slots differ from the on-chain round. Refresh before betting.");
      const reachableBps = multiplierAtSlot(bnString(roundAccount.startSlot), bnString(roundAccount.endSlot), bnString(roundAccount.endSlot));
      if (maxCashoutBps > reachableBps) throw new Error(`Cashout cap exceeds this round's reachable ${reachableBps / 10_000}× maximum.`);
      const currentSlot = await connection.getSlot("processed");
      if (BigInt(currentSlot) >= BigInt(bnString(roundAccount.startSlot))) throw new Error("Betting is closed on-chain.");
      if (!/^[0-9a-f]{64}$/i.test(expectedCommitment)) throw new Error("Engine round commitment is invalid.");
      const actual = hex(Uint8Array.from(roundAccount.seedCommitment as number[]));
      if (actual !== expectedCommitment.toLowerCase()) throw new Error("Engine commitment differs from the on-chain round.");
      const nonce = randomNonce();
      const bet = betPda(programId!, round, owner!, nonce);
      const transaction = await program!.methods.placeBet(toBN(nonce), toBN(stake), maxCashoutBps).accountsStrict({
        vault: vaultPda(programId!), round, bet, player: owner!, systemProgram: SystemProgram.programId,
      }).transaction();
      let sent: { signature: string; lastValidBlockHeight: number };
      let status: WalletSubmission["status"] = "submitted";
      try { sent = await broadcastWalletTransactionHttp(connection, anchorWallet!, owner!, transaction); }
      catch (cause) {
        if (!(cause instanceof UnknownSignedTransactionError)) throw cause;
        sent = { signature: cause.signature, lastValidBlockHeight: cause.lastValidBlockHeight };
        status = "unknown";
      }
      const submission: WalletSubmission = {
        kind: "bet", owner: ownerText!, programId: programId!.toBase58(),
        address: bet.toBase58(), roundId: selectedRoundId, roundAddress: round.toBase58(),
        startSlot: expectedStartSlot, endSlot: expectedEndSlot,
        signature: sent.signature, lastValidBlockHeight: sent.lastValidBlockHeight,
        status, createdAt: Date.now(),
      };
      updateSubmissions((items) => [...items.filter((item) => item.signature !== submission.signature), submission]);
      watchSubmission(submission);
      if (status === "unknown") throw new UnknownSignedTransactionError(sent.signature, sent.lastValidBlockHeight, "RPC acknowledgement could not be established");
      return sent.signature;
    });
  }

  async function cashout(address: string) {
    return transact(async () => {
      if (cashoutGuards.current.has(address)) throw new Error("A cashout for this bet is already signed or recorded. Check its transaction status before trying again.");
      cashoutGuards.current.add(address);
      let signed = false;
      try {
      const selected = visibleBets.find((item) => item.address === address);
      if (!selected) throw new Error("Bet not found on-chain.");
      if (selected.requestedBps > 0) throw new Error("Cashout was already requested.");
      const round = new PublicKey(selected.roundAddress);
      const [onChainRound, onChainBet, slot] = await Promise.all([
        accountAccessor(program!, "round").fetchNullable(round, "processed"),
        accountAccessor(program!, "bet").fetchNullable(new PublicKey(selected.address), "processed"),
        connection.getSlot("processed"),
      ]);
      if (!onChainBet || onChainBet.settled === true || Number(onChainBet.requestedBps) !== 0) throw new Error("Cashout is already requested or the bet was settled.");
      if (!onChainRound || Number(onChainRound.state) !== 0 || BigInt(slot) <= BigInt(bnString(onChainRound.startSlot)) || BigInt(slot) > BigInt(bnString(onChainRound.endSlot))) throw new Error("The on-chain cashout window is closed.");
      if (multiplierAtSlot(bnString(onChainRound.startSlot), String(slot), bnString(onChainRound.endSlot)) > Number(onChainBet.maxCashoutBps)) throw new Error("The on-chain quote has passed this bet's cashout cap.");
      const bet = betPda(programId!, round, owner!, BigInt(selected.nonce));
      const transaction = await program!.methods.requestCashout().accountsStrict({ round, bet, player: owner! }).transaction();
      let sent: { signature: string; lastValidBlockHeight: number };
      let status: WalletSubmission["status"] = "submitted";
      try { sent = await broadcastWalletTransactionHttp(connection, anchorWallet!, owner!, transaction); }
      catch (cause) {
        if (!(cause instanceof UnknownSignedTransactionError)) throw cause;
        sent = { signature: cause.signature, lastValidBlockHeight: cause.lastValidBlockHeight };
        status = "unknown";
      }
      signed = true;
      const submission: WalletSubmission = {
        kind: "cashout", owner: ownerText!, programId: programId!.toBase58(),
        address, roundId: selected.roundId, roundAddress: selected.roundAddress,
        startSlot: selected.startSlot, endSlot: selected.endSlot,
        signature: sent.signature, lastValidBlockHeight: sent.lastValidBlockHeight,
        status, createdAt: Date.now(),
      };
      updateSubmissions((items) => [...items.filter((item) => item.signature !== submission.signature), submission]);
      watchSubmission(submission);
      if (status === "unknown") throw new UnknownSignedTransactionError(sent.signature, sent.lastValidBlockHeight, "RPC acknowledgement could not be established");
      return sent.signature;
      } finally {
        if (!signed) cashoutGuards.current.delete(address);
      }
    });
  }

  async function settleBet(address: string) {
    return transact(async () => {
      const selected = visibleBets.find((item) => item.address === address);
      if (!selected) throw new Error("Bet not found in this wallet's on-chain positions.");
      const betAddress = new PublicKey(selected.address);
      const betAccount = await accountAccessor(program!, "bet").fetchNullable(betAddress);
      if (!betAccount || betAccount.settled === true) throw new Error("Bet already settled or closed on-chain. Refreshing positions.");
      const roundAccount = await accountAccessor(program!, "round").fetchNullable(new PublicKey(selected.roundAddress));
      if (!roundAccount || Number(roundAccount.state) !== 1) throw new Error("Bet's round has not revealed on-chain. Refresh positions to retry.");
      const settleShape = program!.idl.instructions.find((instruction) => instruction.name === "settle_bet")?.args;
      if (!settleShape || (settleShape.length !== 0 &&
          !(settleShape.length === 1 && settleShape[0].name === "expected_payout" && settleShape[0].type === "u64"))) {
        throw new Error("Settlement interface does not match this program.");
      }
      const stake = BigInt(bnString(betAccount.stake));
      const requestedBps = Number(betAccount.requestedBps);
      const crashBps = Number(roundAccount.crashBps);
      if (!Number.isSafeInteger(requestedBps) || requestedBps < 0 || requestedBps > 1_000_000 ||
          !Number.isSafeInteger(crashBps) || crashBps < 10_000 || crashBps > 1_000_000) {
        throw new Error("On-chain settlement quote is invalid.");
      }
      const payout = requestedBps > 0 && requestedBps <= crashBps
        ? stake * BigInt(requestedBps) / 10_000n : 0n;
      const method = settleShape.length === 1
        ? program!.methods.settleBet(toBN(payout)) : program!.methods.settleBet();
      const transaction = await method.accountsStrict({
        vault: vaultPda(programId!), exitGuard: exitGuardPda(programId!), round: new PublicKey(selected.roundAddress), bet: betAddress, player: owner!,
      }).transaction();
      let signature: string;
      try { signature = await sendWalletTransactionHttp(connection, anchorWallet!, owner!, transaction); }
      catch (cause) {
        if (isBetAlreadySettledError(cause)) throw new Error("Bet already settled on-chain. Refreshing positions.");
        throw cause;
      }
      await refresh();
      return signature;
    });
  }

  async function refundBet(address: string) {
    return transact(async () => {
      const selected = visibleBets.find((item) => item.address === address);
      if (!selected) throw new Error("Bet not found in this wallet's on-chain positions.");
      const betAddress = new PublicKey(selected.address);
      const betAccount = await accountAccessor(program!, "bet").fetchNullable(betAddress);
      if (!betAccount || betAccount.settled === true) throw new Error("Bet already refunded or closed on-chain. Refreshing positions.");
      const roundAccount = await accountAccessor(program!, "round").fetchNullable(new PublicKey(selected.roundAddress));
      if (!roundAccount || Number(roundAccount.state) !== 2) throw new Error("Bet's round is not cancelled on-chain. Refresh positions to retry.");
      const transaction = await program!.methods.refundBet().accountsStrict({
        vault: vaultPda(programId!), exitGuard: exitGuardPda(programId!), round: new PublicKey(selected.roundAddress), bet: betAddress, player: owner!,
      }).transaction();
      let signature: string;
      try { signature = await sendWalletTransactionHttp(connection, anchorWallet!, owner!, transaction); }
      catch (cause) {
        if (isBetAlreadySettledError(cause)) throw new Error("Bet already settled on-chain. Refreshing positions.");
        throw cause;
      }
      await refresh();
      return signature;
    });
  }

  async function deposit(amountSol: string, minSharesOut: bigint) {
    return transact(async () => {
      if (!vaultAbiReady) throw new Error("Vault safety upgrade is pending. Deposits are temporarily unavailable.");
      const input = await readVaultQuoteInputs();
      if (input.unsettledStakes > 0n) throw new Error("Vault staking is paused until all bets settle or refund.");
      const amount = toAtomic(amountSol);
      const fresh = quoteVaultDeposit(input, amount);
      if (minSharesOut <= 0n || fresh.quoted < minSharesOut) throw new Error("Vault share quote changed. Review the new estimate before signing.");
      const transaction = await program!.methods.deposit(toBN(amount), toBN(minSharesOut)).accountsStrict({
        vault: vaultPda(programId!), position: positionPda(programId!, owner!), staker: owner!, systemProgram: SystemProgram.programId,
      }).transaction();
      const signature = await sendWalletTransactionHttp(connection, anchorWallet!, owner!, transaction);
      await refresh();
      return signature;
    });
  }

  async function withdraw(shares: string, minLamportsOut: bigint) {
    return transact(async () => {
      if (!vaultAbiReady) throw new Error("Vault safety upgrade is pending. Withdrawals are temporarily unavailable.");
      const input = await readVaultQuoteInputs();
      if (input.unsettledStakes > 0n) throw new Error("Vault staking is paused until all bets settle or refund.");
      const atomicShares = toAtomic(shares);
      if (positionShares !== null && atomicShares > BigInt(positionShares)) throw new Error("Amount exceeds your vault shares.");
      const fresh = quoteVaultWithdrawal(input, atomicShares);
      if (minLamportsOut <= 0n || fresh.quoted < minLamportsOut) throw new Error("Vault SOL quote changed. Review the new estimate before signing.");
      const transaction = await program!.methods.withdraw(toBN(atomicShares), toBN(minLamportsOut)).accountsStrict({
        vault: vaultPda(programId!), position: positionPda(programId!, owner!), staker: owner!,
      }).transaction();
      const signature = await sendWalletTransactionHttp(connection, anchorWallet!, owner!, transaction);
      await refresh();
      return signature;
    });
  }

  return { ready: readyForOwner, error, pending, walletLamports, positionShares, vaultUnsettledStakes,
    vaultQuoteInputs, vaultQuoteError, vaultAbiReady: readyForOwner && vaultAbiReady,
    activeBets: visibleBets, activeBet: visibleBets.find((bet) => bet.roundId === roundId) || null,
    settledReceipts: visibleSettledReceipts,
    submissions: visibleSubmissions, pendingBetRoundIds, pendingCashoutAddresses,
    betQueryError, chainSlot, programId: programId?.toBase58() || null,
    refresh, placeBet, cashout, settleBet, refundBet, deposit, withdraw };
}
