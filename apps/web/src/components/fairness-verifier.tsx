"use client";

import { Suspense, useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import { ArrowUpRight, Check, CircleAlert, Copy, Hash, LockKeyhole, Search, ShieldCheck } from "lucide-react";
import { useConnection } from "@solana/wallet-adapter-react";
import { PublicKey } from "@solana/web3.js";
import { BorshAccountsCoder } from "@coral-xyz/anchor";
import { hex, verifyBetSettlement, verifyRoundProof, type Verification } from "@crash/fairness";
import { useEngine } from "@/lib/engine";
import { formatMultiplier, formatSol } from "@/lib/format";
import { betPda, configuredProgramId, loadProgramIdl, roundPda, vaultPda } from "@/lib/solana-program";
import { normalizeDecodedBet, normalizeDecodedRound } from "@/lib/decoded-accounts";
import { decodePlayBetAccount, PLAY_BET_ACCOUNT_BYTES } from "@/lib/play-bet-account";
import { playBetPda } from "@/lib/play-session";
import { portableFairnessProofJson } from "@/lib/portable-fairness-proof";
import { readV4BetProof } from "@/lib/v4-bet-proof";
import { copyVerificationText, LatestVerificationRequest,
  roundProofState, verificationModeFromSearch, verificationStateForScope,
  type VerificationMode } from "@/lib/verifier-ui";
import { PrototypeNotice, SiteFooter, SiteHeader } from "./site-chrome";
import styles from "./page-controls.module.css";

type ProofBase = {
  roundId: string;
  address: string;
  commitment: string;
  portableProof: string;
};

type Proof = ProofBase & ({
  kind: "revealed";
  seed: string;
  slotHash: string;
  crashBps: number;
  verification: Verification;
} | { kind: "cancelled" });

type BetProof = {
  address: string;
  roundAddress: string;
  betType: "Wallet bet" | "Play balance bet" |
    "V4 invite wallet" | "V4 invite Play balance" |
    "V4 standard Play balance";
  roundId: string;
  player: string;
  stakeLamports: string;
  requestedBps: number;
  payoutLamports: string;
  expectedPayoutLamports: string | null;
  roundState: "revealed" | "cancelled";
  ok: boolean;
  errors: string[];
  portableProof: string;
  commitment: string;
  seed: string | null;
  slotHash: string | null;
  digest: string | null;
};

function MonoField({ label, value }: { label: string; value: string }) {
  const [copied, setCopied] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);
  useEffect(() => { setCopied(false); setCopyFailed(false); }, [value]);
  return <div className="proof-field"><span>{label}</span><div><code title={value}>{value}</code><button type="button" aria-label={`Copy ${label}`} onClick={async () => {
    const ok = await copyVerificationText(navigator.clipboard, value);
    setCopied(ok); setCopyFailed(!ok);
    if (ok) setTimeout(() => setCopied(false), 1600);
  }}>{copied ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}</button></div><small className={copyFailed ? undefined : styles.status} role="status">{copied ? `${label} copied.` : copyFailed ? "Clipboard unavailable. Select and copy the value below." : ""}</small>{copyFailed && <textarea className={`proof-manual-copy ${styles.manualProofValue}`} readOnly aria-label={`${label} for manual copy`} value={value} onFocus={(event) => event.currentTarget.select()} />}</div>;
}

function CopyProof({ value }: { value: string }) {
  const [copied, setCopied] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);
  useEffect(() => { setCopied(false); setCopyFailed(false); }, [value]);
  return <><button type="button" className="proof-export-button" onClick={async () => {
    const ok = await copyVerificationText(navigator.clipboard, value);
    setCopied(ok); setCopyFailed(!ok);
    if (ok) setTimeout(() => setCopied(false), 1600);
  }}>{copied ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}{copied ? "Copied" : copyFailed ? "Copy unavailable" : "Copy proof JSON"}</button><span className={styles.status} role="status">{copied ? "Proof JSON copied." : copyFailed ? "Clipboard unavailable. Select and copy the proof JSON below." : ""}</span>{copyFailed && <textarea className="proof-manual-copy" readOnly aria-label="Proof JSON for manual copy" value={value} onFocus={(event) => event.currentTarget.select()} />}</>;
}

function FairnessVerifierContent() {
  const { connection } = useConnection();
  const search = useSearchParams().toString();
  const { rounds, connectionStatus, state } = useEngine();
  const live = connectionStatus === "live" && state?.status === "ok";
  const [roundId, setRoundId] = useState("");
  const [mode, setMode] = useState<VerificationMode>("round");
  const [roundProof, setProof] = useState<Proof | null>(null);
  const [betAddress, setBetAddress] = useState("");
  const [betPayoutProof, setBetProof] = useState<BetProof | null>(null);
  const [roundWorking, setWorking] = useState(false);
  const [betPayoutWorking, setBetWorking] = useState(false);
  const [roundError, setError] = useState<string | null>(null);
  const [betPayoutError, setBetError] = useState<string | null>(null);
  const latestLoaded = useRef(false);
  const roundRequest = useRef(new LatestVerificationRequest());
  const betRequest = useRef(new LatestVerificationRequest());
  const programId = configuredProgramId();
  const network = process.env.NEXT_PUBLIC_SOLANA_NETWORK || "devnet";
  const explorerSuffix = network === "mainnet-beta" ? "" : `?cluster=${encodeURIComponent(network)}`;
  const programAddress = programId?.toBase58() ?? null;
  const readScope = useMemo(() => ({ connection, search, network, programAddress }),
    [connection, search, network, programAddress]);
  const readScopeRef = useRef(readScope);
  readScopeRef.current = readScope;
  const [roundScope, setRoundScope] = useState<typeof readScope | null>(null);
  const [betScope, setBetScope] = useState<typeof readScope | null>(null);
  const proof = verificationStateForScope({ scope: roundScope, value: roundProof }, readScope);
  const betProof = verificationStateForScope({ scope: betScope, value: betPayoutProof }, readScope);
  const working = verificationStateForScope({ scope: roundScope, value: roundWorking }, readScope) ?? false;
  const betWorking = verificationStateForScope({ scope: betScope, value: betPayoutWorking }, readScope) ?? false;
  const error = verificationStateForScope({ scope: roundScope, value: roundError }, readScope);
  const betError = verificationStateForScope({ scope: betScope, value: betPayoutError }, readScope);

  useEffect(() => {
    roundRequest.current.invalidate(); betRequest.current.invalidate();
    setProof(null); setBetProof(null); setError(null); setBetError(null);
    setWorking(false); setBetWorking(false); setRoundId(""); setBetAddress("");
    latestLoaded.current = false;
    const params = new URLSearchParams(search);
    const requestedMode = verificationModeFromSearch(search);
    setMode(requestedMode);
    const requested = params.get("round");
    if (requested && /^\d+$/.test(requested)) {
      setRoundId(requested);
      if (requestedMode === "round") void verify(requested);
    }
    const requestedBet = params.get("bet");
    if (requestedBet) {
      setBetAddress(requestedBet);
      if (requestedMode === "bet") void verifyBet(requestedBet);
    }
  }, [readScope]);
  useEffect(() => () => {
    roundRequest.current.invalidate();
    betRequest.current.invalidate();
  }, []);
  useEffect(() => {
    if (!latestLoaded.current && !roundId &&
        !new URLSearchParams(search).has("round") &&
        verificationModeFromSearch(search) === "round") {
      const latest = rounds.find((round) => round.phase === "revealed");
      if (latest) {
        latestLoaded.current = true;
        setRoundId(latest.id);
        void verify(latest.id);
      }
    }
  }, [rounds, roundId, readScope]);

  async function verify(selectedRoundId = roundId) {
    const request = roundRequest.current.begin(readScope);
    setRoundScope(readScope);
    setProof(null);
    setError(null);
    setWorking(false);
    if (!programId) { setError("Configure NEXT_PUBLIC_PROGRAM_ID to verify an on-chain round."); return; }
    if (!/^(0|[1-9]\d*)$/.test(selectedRoundId)) { setError("Enter a decimal round ID."); return; }
    setWorking(true);
    try {
      const address = roundPda(programId, selectedRoundId);
      const [observed, genesisHash] = await Promise.all([
        connection.getAccountInfoAndContext(address, "finalized"),
        connection.getGenesisHash().catch(() => null),
      ]);
      const account = observed.value;
      if (!account || !account.owner.equals(programId)) throw new Error("Round account was not found for this program and network.");
      const coder = new BorshAccountsCoder(await loadProgramIdl());
      const data = normalizeDecodedRound(coder.decode("Round", account.data) as Record<string, unknown>);
      if (data.id !== selectedRoundId) throw new Error("Round account ID does not match the requested round.");
      if (!data.vault.equals(vaultPda(programId))) throw new Error("Round is not linked to this program's vault PDA.");
      const proofState = roundProofState(Number(data.state), data.entropyCaptured);
      if (proofState === "pending") throw new Error("This round has not revealed or cancelled on-chain yet.");
      const commitment = hex(data.seedCommitment);
      if (proofState === "cancelled") {
        const portableProof = portableFairnessProofJson({
          kind: "round", networkHint: network, genesisHash,
          programId: programId.toBase58(),
          accounts: [{ role: "round", address: address.toBase58(),
            owner: account.owner.toBase58(), data: account.data,
            contextSlot: observed.context.slot }],
          inputs: { roundId: selectedRoundId, roundState: "cancelled", commitment },
          check: { roundState: "cancelled", crashMathAvailable: false },
        });
        if (roundRequest.current.isCurrent(request, readScopeRef.current)) setProof({
          kind: "cancelled", roundId: selectedRoundId,
          address: address.toBase58(), commitment, portableProof,
        });
        return;
      }
      const seed = hex(data.revealedSeed);
      const slotHash = hex(data.entropyHash);
      const crashBps = data.crashBps;
      const verification = await verifyRoundProof({ roundId: selectedRoundId, seed, commitment, slotHash, crashBps });
      const portableProof = portableFairnessProofJson({
        kind: "round", networkHint: network, genesisHash, programId: programId.toBase58(),
        accounts: [{ role: "round", address: address.toBase58(),
          owner: account.owner.toBase58(), data: account.data,
          contextSlot: observed.context.slot }],
        inputs: { roundId: selectedRoundId, commitment, seed, slotHash, crashBps },
        check: { ok: verification.ok, computedCrashBps: verification.computedCrashBps,
          computedCommitment: verification.computedCommitment,
          digest: verification.digest, errors: verification.errors },
      });
      if (roundRequest.current.isCurrent(request, readScopeRef.current)) setProof({ kind: "revealed", roundId: selectedRoundId,
        address: address.toBase58(), commitment, seed, slotHash, crashBps,
        verification, portableProof });
    } catch (cause) {
      if (roundRequest.current.isCurrent(request, readScopeRef.current)) setError(
        cause instanceof Error ? cause.message : "Verification failed.");
    } finally { if (roundRequest.current.isCurrent(request, readScopeRef.current)) setWorking(false); }
  }

  async function verifyBet(selectedBetAddress = betAddress) {
    const request = betRequest.current.begin(readScope);
    setBetScope(readScope);
    setBetProof(null);
    setBetError(null);
    setBetWorking(false);
    if (!programId) { setBetError("Configure NEXT_PUBLIC_PROGRAM_ID to verify a bet."); return; }
    setBetWorking(true);
    try {
      const address = new PublicKey(selectedBetAddress.trim());
      const [betObserved, genesisHash] = await Promise.all([
        connection.getAccountInfoAndContext(address, "finalized"),
        connection.getGenesisHash().catch(() => null),
      ]);
      const betInfo = betObserved.value;
      if (!betInfo || !betInfo.owner.equals(programId)) throw new Error("Bet account was not found for this program and network.");
      if ([234, 298].includes(betInfo.data.length) ||
          process.env.NEXT_PUBLIC_V4_GAME_ENABLED === "true" &&
            betInfo.data.length === 186) {
        const result = await verifyV4Bet(address);
        if (betRequest.current.isCurrent(request, readScopeRef.current)) setBetProof(result);
        return;
      }
      const coder = new BorshAccountsCoder(await loadProgramIdl());
      const isPlayBet = betInfo.data.length === PLAY_BET_ACCOUNT_BYTES;
      const bet = isPlayBet
        ? decodePlayBetAccount(betInfo.data)
        : normalizeDecodedBet(coder.decode("Bet", betInfo.data) as Record<string, unknown>);
      const roundAddress = bet.round;
      const player = bet.player;
      const expectedAddress = isPlayBet
        ? playBetPda(programId, roundAddress, player)
        : betPda(programId, roundAddress, player, BigInt((bet as ReturnType<typeof normalizeDecodedBet>).nonce));
      if (!expectedAddress.equals(address)) throw new Error("Bet address does not match its round and player PDA.");
      const roundObserved = await connection.getAccountInfoAndContext(roundAddress, "finalized");
      const roundInfo = roundObserved.value;
      if (!roundInfo || !roundInfo.owner.equals(programId)) throw new Error("Related round account is missing or owned by another program.");
      const round = normalizeDecodedRound(coder.decode("Round", roundInfo.data) as Record<string, unknown>);
      const roundId = round.id;
      if (!roundPda(programId, roundId).equals(roundAddress)) throw new Error("Round address does not match its round ID PDA.");
      if (!round.vault.equals(vaultPda(programId))) throw new Error("Round is not linked to this program's vault PDA.");
      const roundState = Number(round.state) === 1 ? "revealed" : Number(round.state) === 2 ? "cancelled" : null;
      if (!roundState) throw new Error("The round has not settled or been cancelled on-chain.");
      if (!bet.settled) throw new Error("This bet has not been settled on-chain yet.");
      const stakeLamports = bet.stake;
      const payoutLamports = bet.payout;
      const requestedBps = bet.requestedBps;
      const settlement = verifyBetSettlement({
        startSlot: round.startSlot, endSlot: round.endSlot,
        stakeLamports, maxCashoutBps: bet.maxCashoutBps, maxPayoutLamports: bet.maxPayout,
        requestedBps, cashoutSlot: bet.cashoutSlot, payoutLamports, settled: true,
        roundState, ...(roundState === "revealed" ? { crashBps: round.crashBps } : {}),
      });
      const errors = [...settlement.errors];
      let roundVerification: Verification | null = null;
      if (roundState === "revealed") {
        roundVerification = await verifyRoundProof({
          roundId, seed: hex(round.revealedSeed),
          commitment: hex(round.seedCommitment),
          slotHash: hex(round.entropyHash), crashBps: round.crashBps,
        });
        errors.push(...roundVerification.errors);
      }
      const portableProof = portableFairnessProofJson({
        kind: "bet", networkHint: network, genesisHash, programId: programId.toBase58(),
        accounts: [
          { role: "bet", address: address.toBase58(), owner: betInfo.owner.toBase58(),
            data: betInfo.data, contextSlot: betObserved.context.slot },
          { role: "round", address: roundAddress.toBase58(), owner: roundInfo.owner.toBase58(),
            data: roundInfo.data, contextSlot: roundObserved.context.slot },
        ],
        inputs: { betType: isPlayBet ? "play-balance" : "wallet", roundId,
          player: player.toBase58(), stakeLamports, maxCashoutBps: bet.maxCashoutBps,
          maxPayoutLamports: bet.maxPayout, requestedBps, cashoutSlot: bet.cashoutSlot,
          payoutLamports, settled: bet.settled, roundState,
          startSlot: round.startSlot, endSlot: round.endSlot, crashBps: round.crashBps,
          commitment: hex(round.seedCommitment), seed: hex(round.revealedSeed),
          slotHash: hex(round.entropyHash) },
        check: { ok: errors.length === 0,
          expectedPayoutLamports: settlement.expectedPayoutLamports,
          computedCrashBps: roundVerification?.computedCrashBps ?? null,
          digest: roundVerification?.digest ?? null, errors },
      });
      if (betRequest.current.isCurrent(request, readScopeRef.current)) setBetProof({ address: address.toBase58(),
        roundAddress: roundAddress.toBase58(), betType: isPlayBet ? "Play balance bet" : "Wallet bet",
        roundId, player: player.toBase58(), stakeLamports, requestedBps, payoutLamports,
        expectedPayoutLamports: settlement.expectedPayoutLamports,
        roundState, ok: errors.length === 0, errors, portableProof,
        commitment: hex(round.seedCommitment),
        seed: roundState === "revealed" ? hex(round.revealedSeed) : null,
        slotHash: roundState === "revealed" ? hex(round.entropyHash) : null,
        digest: roundVerification?.digest ?? null });
    } catch (cause) { if (betRequest.current.isCurrent(request, readScopeRef.current)) setBetError(
      cause instanceof Error ? cause.message : "Bet verification failed."); }
    finally { if (betRequest.current.isCurrent(request, readScopeRef.current)) setBetWorking(false); }
  }

  async function verifyV4Bet(address: PublicKey): Promise<BetProof> {
    if (!programId) throw new Error("Configure a program ID to verify V4 play.");
    const evidence = await readV4BetProof({ connection, programId, address });
    const position = evidence.position;
    if (!["won", "lost", "refunded"].includes(position.outcome)) {
      throw new Error("This V4 bet has not settled on-chain yet.");
    }
    const coder = new BorshAccountsCoder(await loadProgramIdl());
    const round = normalizeDecodedRound(coder.decode("Round",
      evidence.round.data) as Record<string, unknown>);
    const roundId = position.roundId.toString();
    if (round.id !== roundId ||
        !roundPda(programId, roundId).equals(position.round) ||
        !round.vault.equals(vaultPda(programId)) ||
        (position.roundState === "revealed" &&
          (Number(round.state) !== 1 || !round.entropyCaptured)) ||
        (position.roundState === "cancelled" && Number(round.state) !== 2)) {
      throw new Error("V4 round proof differs from the checked PlayBet snapshot.");
    }
    const roundState = position.roundState;
    if (roundState === "open") {
      throw new Error("The V4 round has not revealed or cancelled on-chain.");
    }
    const maxPayout = position.stake *
      BigInt(position.maxCashoutBps) / 10_000n;
    const settlement = verifyBetSettlement({
      startSlot: position.startSlot.toString(),
      endSlot: position.endSlot.toString(),
      stakeLamports: position.stake.toString(),
      maxCashoutBps: position.maxCashoutBps,
      maxPayoutLamports: maxPayout.toString(),
      requestedBps: position.requestedBps,
      cashoutSlot: position.cashoutSlot.toString(),
      payoutLamports: position.payout.toString(), settled: true,
      roundState,
      ...(roundState === "revealed" ? { crashBps: round.crashBps } : {}),
    });
    const errors = [...settlement.errors];
    let roundVerification: Verification | null = null;
    if (roundState === "revealed") {
      roundVerification = await verifyRoundProof({ roundId,
        seed: hex(round.revealedSeed),
        commitment: hex(round.seedCommitment),
        slotHash: hex(round.entropyHash), crashBps: round.crashBps });
      errors.push(...roundVerification.errors);
    }
    const player = new PublicKey(evidence.bet.data.subarray(40, 72));
    const portableProof = portableFairnessProofJson({
      kind: "bet", networkHint: network,
      genesisHash: evidence.genesisHash, programId: programId.toBase58(),
      accounts: [
        { role: "bet", address: address.toBase58(),
          owner: evidence.bet.owner.toBase58(), data: evidence.bet.data,
          contextSlot: evidence.contextSlot },
        { role: "round", address: position.round.toBase58(),
          owner: evidence.round.owner.toBase58(), data: evidence.round.data,
          contextSlot: evidence.contextSlot },
      ],
      inputs: { betType: evidence.route === "referral"
        ? "v4-referral-play" : evidence.route === "wallet-referral"
          ? "v4-referral-wallet" : "v4-unbound-play", roundId,
        player: player.toBase58(),
        nonce: evidence.route === "wallet-referral"
          ? evidence.position.nonce.toString() : null,
        stakeLamports: position.stake.toString(),
        maxCashoutBps: position.maxCashoutBps,
        maxPayoutLamports: maxPayout.toString(),
        requestedBps: position.requestedBps,
        cashoutSlot: position.cashoutSlot.toString(),
        payoutLamports: position.payout.toString(), settled: true,
        roundState, startSlot: position.startSlot.toString(),
        endSlot: position.endSlot.toString(), crashBps: round.crashBps,
        commitment: hex(round.seedCommitment),
        seed: hex(round.revealedSeed), slotHash: hex(round.entropyHash) },
      check: { ok: errors.length === 0,
        expectedPayoutLamports: settlement.expectedPayoutLamports,
        computedCrashBps: roundVerification?.computedCrashBps ?? null,
        digest: roundVerification?.digest ?? null, errors },
    });
    return { address: address.toBase58(), roundAddress: position.round.toBase58(),
      betType: evidence.route === "referral" ? "V4 invite Play balance"
        : evidence.route === "wallet-referral" ? "V4 invite wallet"
          : "V4 standard Play balance",
      roundId, player: player.toBase58(),
      stakeLamports: position.stake.toString(),
      requestedBps: position.requestedBps,
      payoutLamports: position.payout.toString(),
      expectedPayoutLamports: settlement.expectedPayoutLamports,
      roundState, ok: errors.length === 0, errors, portableProof,
      commitment: hex(round.seedCommitment),
      seed: roundState === "revealed" ? hex(round.revealedSeed) : null,
      slotHash: roundState === "revealed" ? hex(round.entropyHash) : null,
      digest: roundVerification?.digest ?? null };
  }

  return <div className={`site-frame verifier-page ${styles.verifyPage}`}>
    <SiteHeader live={live} />
    <main id="main-content" tabIndex={-1} className="verifier-main">
      <PrototypeNotice />
      <div className="verifier-hero"><h1>Verify<span className="heading-period">.</span></h1><p>Check a round or settled bet against finalized Solana accounts.</p></div>
      <div className="verify-mode-switch" role="group" aria-label="Proof type">
        <button type="button" aria-pressed={mode === "round"} onClick={() => setMode("round")}>Round</button>
        <button type="button" aria-pressed={mode === "bet"} onClick={() => setMode("bet")}>Bet payout</button>
      </div>
      <div className={styles.status} role="status" aria-atomic="true">{mode === "round"
        ? working ? "Checking finalized round accounts…" : proof
          ? `Round ${proof.roundId}: ${proof.kind === "cancelled" ? "cancelled; no crash result" : proof.verification.ok ? "math matches" : "verification failed"}.`
          : ""
        : betWorking ? "Checking finalized bet accounts…" : betProof
          ? `Bet payout for round ${betProof.roundId}: ${betProof.ok ? "math matches" : "verification failed"}.`
          : ""}</div>
      {mode === "round" && <>
        <div className="verifier-grid">
          <section className="verify-card panel" aria-labelledby="round-proof-heading">
            <h2 id="round-proof-heading">Round</h2>
            <form onSubmit={(event) => { event.preventDefault(); if (!working && programId) void verify(); }}>
              <label className="field-label" htmlFor="round-id">ROUND ID</label>
              <div className="input-shell"><Hash size={17} color="#8ce8f3" aria-hidden="true" /><input id="round-id" type="text" inputMode="numeric" pattern="[0-9]*" autoComplete="off" required aria-describedby={error ? "round-verification-error" : undefined} value={roundId} onChange={(event) => { roundRequest.current.invalidate(); setWorking(false); setProof(null); setError(null); setRoundId(event.target.value); }} placeholder="e.g. 42" /></div>
              <button type="submit" className="primary-button verify-button" disabled={working || !programId || !roundId.trim()}>{working ? "Checking chain…" : "Verify round"}<Search size={17} aria-hidden="true" /></button>
            </form>
            {error && <div id="round-verification-error" className="verification-error" role="alert"><CircleAlert size={17} aria-hidden="true" />{error}</div>}
            {!programId && <div className="verification-hint">Program not configured for verification.</div>}
          </section>
          <section className="verify-results panel" aria-busy={working}><div className="verify-results-top"><h2>Result</h2><ShieldCheck size={23} color="#8ce8f3" /></div>{proof ? <>{proof.kind === "cancelled" ? <><div className="proof-verdict cancelled"><div className="proof-verdict-icon"><CircleAlert size={23} /></div><div><strong>Round cancelled</strong><span>This RPC reports a cancelled round. No crash multiplier was revealed. A settled bet can show its cancellation payout.</span></div></div><div className="proof-comparison"><div><span>RPC STATE</span><strong>Cancelled</strong></div><div><span>CRASH RESULT</span><strong>—</strong></div></div><button type="button" className="secondary-button" onClick={() => setMode("bet")}>Verify a bet payout <ArrowUpRight size={16} /></button></> : <><div className={`proof-verdict ${proof.verification.ok ? "passed" : "failed"}`}><div className="proof-verdict-icon">{proof.verification.ok ? <Check size={23} /> : <CircleAlert size={23} />}</div><div><strong>{proof.verification.ok ? "Math matches" : "Verification failed"}</strong><span>{proof.verification.ok ? "Finalized RPC account values agree with the formula." : proof.verification.errors.join(" · ")}</span></div></div><div className="proof-comparison"><div><span>RPC RESULT</span><strong>{formatMultiplier(proof.crashBps, 4)}</strong></div><div><span>RECALCULATED</span><strong>{formatMultiplier(proof.verification.computedCrashBps, 4)}</strong></div></div></>}<MonoField label="ROUND ACCOUNT" value={proof.address} /><MonoField label="SEED COMMITMENT" value={proof.commitment} />{proof.kind === "revealed" && <><MonoField label="REVEALED SEED" value={proof.seed} /><MonoField label="POSTFLIGHT SLOT HASH" value={proof.slotHash} />{proof.verification.digest && <MonoField label="CRASH DIGEST" value={proof.verification.digest} />}</>}<div className="proof-export-row"><CopyProof value={proof.portableProof} /><span>Compare with another finalized RPC.</span></div><a className="explorer-link" href={`https://explorer.solana.com/address/${proof.address}${explorerSuffix}`} target="_blank" rel="noreferrer">Inspect round on Solana Explorer <ArrowUpRight size={17} /></a></> : <div className="proof-empty"><LockKeyhole size={34} aria-hidden="true" /><strong>{working ? "Checking chain…" : "No result yet"}</strong><p>{working ? "Reading finalized round accounts." : "Choose a revealed or cancelled round."}</p></div>}</section>
        </div>
        <details className="verify-method-details"><summary>How it works</summary><section className="verify-method"><div><span>COMMIT</span><p>The round stores a hash of the hidden seed before betting.</p></div><div><span>ENTROPY</span><p>After the flight, the program captures a future slot hash. Validators may influence it.</p></div><div><span>REVEAL</span><p>The browser checks the seed and recomputes the crash point.</p></div></section></details>
      </>}
      {mode === "bet" && <section className="bet-verifier panel"><div className="bet-verifier-heading"><h2>Bet payout</h2><ShieldCheck size={23} color="#8ce8f3" /></div><form onSubmit={(event) => { event.preventDefault(); if (programId && betAddress.trim() && !betWorking) void verifyBet(); }}>
        <label className="field-label" htmlFor="bet-account">BET ACCOUNT ADDRESS</label>
        <div className="bet-verify-row"><div className="input-shell"><Hash size={17} color="#8ce8f3" aria-hidden="true" /><input id="bet-account" type="text" autoComplete="off" autoCapitalize="none" spellCheck={false} required aria-describedby={`bet-retention-note${betError ? " bet-verification-error" : ""}`} value={betAddress} onChange={(event) => { betRequest.current.invalidate(); setBetWorking(false); setBetProof(null); setBetError(null); setBetAddress(event.target.value); }} placeholder="Solana public address" /></div><button type="submit" className="secondary-button" disabled={!programId || !betAddress.trim() || betWorking}>{betWorking ? "Checking…" : "Verify bet"}<Search size={16} aria-hidden="true" /></button></div>
      </form><p id="bet-retention-note" className="bet-retention-note">Available while the bet account remains on-chain.</p>{betError && <div id="bet-verification-error" className="verification-error" role="alert"><CircleAlert size={17} aria-hidden="true" />{betError}</div>}{betProof && <div className="bet-proof-result"><div className={`proof-verdict ${betProof.ok ? "passed" : "failed"}`}><div className="proof-verdict-icon">{betProof.ok ? <Check size={21} /> : <CircleAlert size={21} />}</div><div><strong>{betProof.ok ? "Payout math matches" : "Bet verification failed"}</strong><span>{betProof.ok ? `${betProof.roundState === "cancelled" ? "Cancellation payout" : "Settlement"} arithmetic matches this site's RPC values.` : betProof.errors.join(" · ")}</span></div></div><div className="proof-comparison"><div><span>RPC PAYOUT</span><strong>{formatSol(betProof.payoutLamports, 9)} SOL</strong></div><div><span>RECALCULATED</span><strong>{formatSol(betProof.expectedPayoutLamports, 9)} SOL</strong></div></div><div className="bet-proof-meta"><span>{betProof.betType}</span><span>Round #{betProof.roundId}</span><span>Stake {formatSol(betProof.stakeLamports, 9)} SOL</span><span>{betProof.requestedBps > 0 ? `Requested ${formatMultiplier(betProof.requestedBps, 4)}` : "No cashout request"}</span></div><MonoField label="BET ACCOUNT" value={betProof.address} /><MonoField label="PLAYER" value={betProof.player} /><MonoField label="ROUND ACCOUNT" value={betProof.roundAddress} /><MonoField label="SEED COMMITMENT" value={betProof.commitment} />{betProof.seed && <MonoField label="REVEALED SEED" value={betProof.seed} />}{betProof.slotHash && <MonoField label="POSTFLIGHT SLOT HASH" value={betProof.slotHash} />}{betProof.digest && <MonoField label="CRASH DIGEST" value={betProof.digest} />}<div className="proof-export-row"><CopyProof value={betProof.portableProof} /><span>Compare account bytes with another finalized RPC.</span></div><a className="explorer-link" href={`https://explorer.solana.com/address/${betProof.address}${explorerSuffix}`} target="_blank" rel="noreferrer">Inspect bet on Solana Explorer <ArrowUpRight size={17} /></a></div>}</section>}
      <div className="trust-limit" id="trust-limits" tabIndex={-1}><CircleAlert size={18} aria-hidden="true" /><p><strong>Proof limit:</strong> this reads finalized account bytes reported by this site&apos;s configured RPC. Revealed results and bet payouts get arithmetic checks; cancelled rounds have no crash math to check. This does not independently prove canonical transaction history, timely capture, or unbiased entropy. Compare the copied bytes with another finalized RPC or archival node. <a href="/docs/fairness.md" target="_blank" rel="noreferrer">Details <ArrowUpRight size={13} aria-hidden="true" /></a></p></div>
    </main>
    <SiteFooter />
  </div>;
}

export function FairnessVerifier() {
  return <Suspense fallback={<div className="site-frame verifier-page"><SiteHeader /><main id="main-content" tabIndex={-1} className="verifier-main"><PrototypeNotice /><div className="verifier-hero"><h1>Verify<span className="heading-period">.</span></h1><p role="status">Loading the account verifier…</p></div></main><SiteFooter /></div>}><FairnessVerifierContent /></Suspense>;
}
