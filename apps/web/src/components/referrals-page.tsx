"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import type { Idl } from "@coral-xyz/anchor";
import { useConnection, useWallet } from "@solana/wallet-adapter-react";
import { PublicKey, Transaction } from "@solana/web3.js";
import { ArrowRight, ArrowUpRight, Check, Copy, Fingerprint, Link2, ShieldCheck } from "lucide-react";
import { engineUrl } from "@/lib/engine";
import { formatSol, shortAddress } from "@/lib/format";
import { assertPayableReferralAccount } from "@/lib/referral-recipient";
import { assertTransactionCluster } from "@/lib/cluster";
import { canonicalReferralCode, capturePendingReferralFromUrl, clearPendingReferral, readPendingReferral, resolveReferralCode, type PendingReferral } from "@/lib/referral-invite";
import { assertBindingCapability, bindReferrerInstruction, loadReferralPreviewIdl, parseBindingCapability, readFinalizedReferralBinding, REFERRAL_BINDING_ACCOUNT_BYTES, type BindingCapability, type FinalizedReferralBinding } from "@/lib/referral-onchain";
import { loadConfiguredV4DeploymentReview } from "@/lib/v4-game-browser";
import { readV4ReferralStats, type V4ReferralStats } from "@/lib/v4-referral-stats";
import { prepareV4ReferralClaim } from "@/lib/v4-referral-claim";
import { readReviewedV4ReferralBinding } from "@/lib/v4-invite-binding";
import { configuredProgramId, PROGRAM_ID_TEXT } from "@/lib/solana-program";
import { copyVerificationText, LatestVerificationRequest, verificationStateForScope } from "@/lib/verifier-ui";
import { claimReferralHandle, ReferralHandleRequest } from "@/lib/referral-handle-claim";
import { handleForReadScope, ReferralHandleReads,
  type ReferralHandleSnapshot } from "@/lib/referral-handle-read";
import { readReferralService } from "@/lib/referral-service-read";
import { PrototypeNotice, SiteFooter, SiteHeader } from "./site-chrome";
import styles from "./page-controls.module.css";

type PilotStatus = {
  enabled: boolean;
  network?: string;
  programId?: string;
  vaultAddress?: string;
  rewardsEnabled: boolean;
  campaign?: CampaignOffer;
};

type CampaignOffer = {
  id: string;
  network: string;
  volumeCommissionBps: number;
  feeAllocationBps: number;
  perPlayerCapLamports: string;
  minAwardLamports: string;
  acceptingWagers: boolean;
  review: "manual";
  proofCoverage: "complete-finalized-epoch-index";
};

async function responseJson(response: Response): Promise<Record<string, unknown>> {
  const raw = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = raw && typeof raw === "object" && typeof raw.error === "string" ? raw.error : "Referral service is unavailable.";
    throw new Error(error);
  }
  if (!raw || typeof raw !== "object") throw new Error("Referral service returned an invalid response.");
  return raw as Record<string, unknown>;
}

function decimal(value: unknown): value is string {
  return typeof value === "string" && /^(0|[1-9][0-9]*)$/.test(value);
}

function count(value: unknown): value is number {
  return Number.isSafeInteger(value) && Number(value) >= 0;
}

function exactSol(value: string): string {
  const [whole, fraction] = formatSol(value, 9).split(".");
  const significant = fraction?.replace(/0+$/, "");
  return significant ? `${whole}.${significant}` : whole;
}

function validCampaignOffer(value: unknown, network: string | undefined): value is CampaignOffer {
  if (!value || typeof value !== "object") return false;
  const offer = value as Record<string, unknown>;
  return typeof offer.id === "string" && /^[a-z0-9][a-z0-9-]{0,47}$/.test(offer.id) &&
    offer.network === network && count(offer.volumeCommissionBps) &&
    Number(offer.volumeCommissionBps) >= 1 && Number(offer.volumeCommissionBps) <= 100 &&
    count(offer.feeAllocationBps) && Number(offer.feeAllocationBps) >= 1 &&
    Number(offer.feeAllocationBps) <= 10_000 && decimal(offer.perPlayerCapLamports) &&
    offer.perPlayerCapLamports.length <= 20 && offer.perPlayerCapLamports !== "0" &&
    decimal(offer.minAwardLamports) && offer.minAwardLamports.length <= 20 &&
    BigInt(offer.perPlayerCapLamports as string) <= 0xffff_ffff_ffff_ffffn &&
    BigInt(offer.minAwardLamports as string) > 0n &&
    BigInt(offer.minAwardLamports as string) <= BigInt(offer.perPlayerCapLamports as string) &&
    typeof offer.acceptingWagers === "boolean" && offer.review === "manual" &&
    offer.proofCoverage === "complete-finalized-epoch-index";
}

export function ReferralsPage() {
  const v4GameEnabled = process.env.NEXT_PUBLIC_V4_GAME_ENABLED === "true";
  const { connection } = useConnection();
  const wallet = useWallet();
  const walletAddress = wallet.connected ? wallet.publicKey?.toBase58() || null : null;
  const walletAdapter = wallet.wallet?.adapter || null;
  const network = process.env.NEXT_PUBLIC_SOLANA_NETWORK || "devnet";
  const programId = configuredProgramId();
  const [origin, setOrigin] = useState("");
  const [referrerInput, setReferrerInput] = useState("");
  const [pendingInvite, setPendingInvite] = useState<PendingReferral | null>(null);
  const readScope = useMemo(() => ({ owner: walletAddress, adapter: walletAdapter,
    connection, network, programId: PROGRAM_ID_TEXT, serviceUrl: engineUrl || null }),
  [walletAddress, walletAdapter, connection, network]);
  const readScopeRef = useRef(readScope);
  readScopeRef.current = readScope;
  const [handleSnapshot, setHandleSnapshot] = useState<ReferralHandleSnapshot | null>(null);
  const [claimedHandle, setClaimedHandle] = useState<{ scope: typeof readScope; value: string } | null>(null);
  const handle = (claimedHandle ? verificationStateForScope(claimedHandle, readScope) : null)
    || handleForReadScope(handleSnapshot, readScope);
  const handleReads = useRef(new ReferralHandleReads());
  const [handleReadRetry, setHandleReadRetry] = useState(0);
  const [handleInput, setHandleInput] = useState("");
  const [handleErrorSnapshot, setHandleErrorSnapshot] = useState<{ scope: typeof readScope; value: string } | null>(null);
  const handleError = handleErrorSnapshot ? verificationStateForScope(handleErrorSnapshot, readScope) : null;
  const setHandleError = (value: string | null) => setHandleErrorSnapshot(value === null ? null : { scope: readScope, value });
  const [status, setStatus] = useState<PilotStatus | null>(null);
  const [serviceError, setServiceError] = useState<string | null>(null);
  const [statusChecking, setStatusChecking] = useState(true);
  const [statusRetry, setStatusRetry] = useState(0);
  const [busy, setBusy] = useState<"review" | "bind" | "finalize" | "handle" | null>(null);
  const bindingActionRef = useRef(false);
  const walletContextRef = useRef(walletAddress);
  const referrerContextRef = useRef(referrerInput);
  walletContextRef.current = walletAddress;
  referrerContextRef.current = referrerInput;
  const [bindingCapability, setBindingCapability] = useState<BindingCapability | null>(null);
  const [bindingIdl, setBindingIdl] = useState<Idl | null>(null);
  const [bindingAvailability, setBindingAvailability] = useState("Checking on-chain invite deployment…");
  const [capabilityRetry, setCapabilityRetry] = useState(0);
  const [bindingSnapshot, setBindingSnapshot] = useState<{ scope: typeof readScope; value: FinalizedReferralBinding } | null>(null);
  const finalizedBinding = bindingSnapshot ? verificationStateForScope(bindingSnapshot, readScope) : null;
  const setFinalizedBinding = (value: FinalizedReferralBinding | null) => setBindingSnapshot(value === null ? null : { scope: readScope, value });
  const [bindingReadState, setBindingReadState] = useState<"idle" | "checking" | "verified" | "error">("idle");
  const [bindingReadScope, setBindingReadScope] = useState<typeof readScope | null>(null);
  const bindingRequests = useRef(new LatestVerificationRequest());
  const [bindingReadError, setBindingReadError] = useState<string | null>(null);
  const [bindingRefresh, setBindingRefresh] = useState(0);
  const [reviewedInvite, setReviewedInvite] = useState<{ code: string; wallet: string } | null>(null);
  const [bindingRentLamports, setBindingRentLamports] = useState<number | null>(null);
  const [bindingConsent, setBindingConsent] = useState(false);
  const [pendingBinding, setPendingBinding] = useState<{ signature: string; lastValidBlockHeight: number } | null>(null);
  const [v4Snapshot, setV4Snapshot] = useState<{ scope: typeof readScope;
    value: { stats: V4ReferralStats | null; error: string | null } } | null>(null);
  const v4View = v4Snapshot ? verificationStateForScope(v4Snapshot, readScope) : null;
  const v4Stats = v4View?.stats ?? null;
  const v4Error = v4View?.error ?? null;
  const [v4Loading, setV4Loading] = useState(false);
  const [v4Refresh, setV4Refresh] = useState(0);
  const [claimingAward, setClaimingAward] = useState<string | null>(null);
  const [pendingAwardClaim, setPendingAwardClaim] = useState<{
    address: string; signature: string } | null>(null);
  const [feedback, setFeedback] = useState<{ type: "success" | "error"; text: string; signature?: string } | null>(null);
  const [copyFeedback, setCopyFeedback] = useState<{ scope: string;
    value: { copied: boolean; failed: boolean } } | null>(null);
  const copyRequest = useRef(new LatestVerificationRequest());
  const handleScopeRef = useRef({ owner: walletAddress, adapter: walletAdapter,
    connection, network, programId: PROGRAM_ID_TEXT, origin });
  handleScopeRef.current = { owner: walletAddress, adapter: walletAdapter,
    connection, network, programId: PROGRAM_ID_TEXT, origin };
  const handleRequests = useRef(new ReferralHandleRequest(() => handleScopeRef.current));

  useEffect(() => {
    setOrigin(window.location.origin);
    const pending = capturePendingReferralFromUrl() || readPendingReferral();
    setPendingInvite(pending);
    setReferrerInput(pending?.code || "");
  }, []);
  useEffect(() => { setFinalizedBinding(null); setBindingReadState("idle"); setBindingReadScope(null); setBindingReadError(null); setReviewedInvite(null); setBindingRentLamports(null); setBindingConsent(false); setPendingBinding(null); setFeedback(null); setPendingAwardClaim(null); }, [walletAddress]);
  useEffect(() => {
    handleRequests.current.invalidate();
    setClaimedHandle(null); setHandleSnapshot(null); setHandleInput(""); setHandleError(null);
    setBusy((action) => action === "handle" ? null : action);
    return () => { handleRequests.current.invalidate(); };
  }, [walletAddress, walletAdapter, connection, network, origin]);
  useEffect(() => {
    if (!v4GameEnabled || !walletAddress) {
      setV4Snapshot(null); setV4Loading(false);
      return;
    }
    let disposed = false;
    let active = false;
    const check = async () => {
      if (active || disposed) return;
      active = true;
      setV4Loading(true);
      try {
        const deployment = await loadConfiguredV4DeploymentReview(connection);
        const result = await readV4ReferralStats({ connection, deployment,
          referrer: new PublicKey(walletAddress) });
        if (!disposed) {
          setV4Snapshot({ scope: readScope, value: { stats: result, error: null } });
          setPendingAwardClaim((pending) => pending &&
            !result.payableAwards.some((award) => award.address.toBase58() === pending.address)
            ? null : pending);
        }
      } catch (error) {
        if (!disposed) setV4Snapshot({ scope: readScope, value: { stats: null,
          error: error instanceof Error ? error.message : "On-chain V4 awards could not be verified." } });
      } finally {
        active = false;
        if (!disposed) setV4Loading(false);
      }
    };
    void check();
    const timer = window.setInterval(() => void check(), 30_000);
    return () => { disposed = true; window.clearInterval(timer); };
  }, [readScope, v4GameEnabled, v4Refresh]);
  useEffect(() => {
    if (!engineUrl) { setStatus(null); setServiceError("Invite service is unavailable."); setStatusChecking(false); return; }
    const controller = new AbortController();
    let inFlight = false;
    const refreshStatus = async () => {
      if (inFlight || controller.signal.aborted) return;
      inFlight = true;
      setStatusChecking(true);
      try {
        const value = await readReferralService(async (signal) => responseJson(
          await fetch(engineUrl + "/api/referrals/status", { cache: "no-store", signal })),
        controller.signal);
        if (typeof value.enabled !== "boolean" || typeof value.rewardsEnabled !== "boolean" ||
          (value.campaign !== undefined && !validCampaignOffer(value.campaign, value.network as string | undefined)) ||
          (value.rewardsEnabled && (!value.campaign || !(value.campaign as CampaignOffer).acceptingWagers))) {
          throw new Error("Referral status is invalid.");
        }
        if (value.enabled && (value.network !== process.env.NEXT_PUBLIC_SOLANA_NETWORK ||
          value.programId !== PROGRAM_ID_TEXT || typeof value.vaultAddress !== "string")) {
          throw new Error("Referral service does not match this site's Solana program or network.");
        }
        if (!controller.signal.aborted) {
          const nextStatus = value as PilotStatus;
          setStatus(nextStatus);
          setServiceError(null);
        }
      } catch (error) {
        if (!controller.signal.aborted) {
          setStatus(null);
          setServiceError(error instanceof TypeError
            ? "Invite service is temporarily unavailable."
            : error instanceof Error ? error.message : "Referral service is unavailable.");
        }
      } finally { inFlight = false; if (!controller.signal.aborted) setStatusChecking(false); }
    };
    void refreshStatus();
    const interval = window.setInterval(() => { void refreshStatus(); }, 15_000);
    return () => { controller.abort(); window.clearInterval(interval); };
  }, [statusRetry]);

  useEffect(() => {
    if (!status?.enabled || !walletAddress || !engineUrl) {
      handleReads.current.invalidate();
      setHandleSnapshot(null);
      setHandleError(null);
      return;
    }
    const reads = handleReads.current;
    let disposed = false;
    void (async () => {
      try {
        const snapshot = await reads.refresh(readScope, async (signal) => responseJson(
          await fetch(engineUrl + "/api/referrals/handle?wallet=" + encodeURIComponent(walletAddress),
            { cache: "no-store", signal })));
        if (!disposed && snapshot && reads.isCurrent(snapshot) && readScopeRef.current === readScope) {
          setHandleSnapshot(snapshot); setHandleError(null);
        }
      } catch (error) {
        if (!disposed && readScopeRef.current === readScope) setHandleError(error instanceof Error ? error.message : "Could not check your handle.");
      }
    })();
    return () => { disposed = true; reads.invalidate(); };
  }, [status?.enabled, readScope, handleReadRetry]);

  useEffect(() => {
    if (!status?.enabled || !engineUrl) {
      setBindingCapability(null);
      setBindingIdl(null);
      setBindingAvailability(serviceError || "Binding actions need the invite service.");
      return;
    }
    const controller = new AbortController();
    void (async () => {
      try {
        const response = await fetch(engineUrl + "/api/referrals/binding-capabilities", { cache: "no-store", signal: controller.signal });
        if (!response.ok) throw new Error("On-chain invite deployment could not be verified.");
        const capability = parseBindingCapability(await response.json());
        if (!capability.enabled) {
          if (!controller.signal.aborted) {
            setBindingCapability(capability);
            setBindingIdl(null);
            setBindingAvailability(capability.reason || "On-chain invite binding is not deployed on this network.");
          }
          return;
        }
        const configured = configuredProgramId();
        if (!configured) throw new Error("The Solana program is not configured.");
        const [genesisHash, idl] = await Promise.all([connection.getGenesisHash(), loadReferralPreviewIdl()]);
        assertTransactionCluster(genesisHash, process.env.NEXT_PUBLIC_SOLANA_NETWORK || "devnet",
          process.env.NEXT_PUBLIC_ALLOW_MAINNET_TRANSACTIONS === "true", configured.toBase58());
        assertBindingCapability(capability, configured, genesisHash);
        if (!controller.signal.aborted) {
          setBindingCapability(capability);
          setBindingIdl(idl);
          setBindingAvailability("");
        }
      } catch (error) {
        if (!controller.signal.aborted) {
          setBindingCapability(null);
          setBindingIdl(null);
          setBindingAvailability(error instanceof Error ? error.message : "On-chain invite deployment could not be verified.");
        }
      }
    })();
    return () => controller.abort();
  }, [connection, status?.enabled, serviceError, capabilityRetry]);

  useEffect(() => {
    if (!v4GameEnabled || !walletAddress) {
      setFinalizedBinding(null);
      setBindingReadState("idle");
      setBindingReadScope(null);
      setBindingReadError(null);
      return;
    }
    let cancelled = false;
    const request = bindingRequests.current.begin(readScope);
    setBindingReadScope(readScope);
    setBindingReadState("checking");
    setBindingReadError(null);
    void readReviewedV4ReferralBinding(connection, new PublicKey(walletAddress))
      .then((binding) => {
        if (!cancelled && bindingRequests.current.isCurrent(request, readScopeRef.current)) {
          setFinalizedBinding(binding);
          setBindingReadState("verified");
        }
      })
      .catch((error) => {
        if (!cancelled && bindingRequests.current.isCurrent(request, readScopeRef.current)) {
          setFinalizedBinding(null);
          setBindingReadError(error instanceof Error ? error.message : "Could not verify your on-chain invite.");
          setBindingReadState("error");
        }
      });
    return () => { cancelled = true; bindingRequests.current.invalidate(); };
  }, [v4GameEnabled, readScope, bindingRefresh]);

  useEffect(() => {
    if (!finalizedBinding || !pendingInvite) return;
    let cancelled = false;
    void resolveReferralCode(pendingInvite.code).then((resolved) => {
      if (cancelled || readScopeRef.current !== readScope) return;
      if (resolved.wallet === finalizedBinding.referrer) {
        clearPendingReferral();
        setPendingInvite(null);
      } else {
        setFeedback({ type: "error", text: `This wallet is already locked to ${shortAddress(finalizedBinding.referrer, 7)}. The saved invite cannot replace it. Remove that invite to play.` });
      }
    }).catch(() => { /* The on-chain binding remains authoritative even if handle lookup fails. */ });
    return () => { cancelled = true; };
  }, [finalizedBinding, pendingInvite, readScope]);

  const enabled = status?.enabled === true && !serviceError;
  const inviteCode = handle || walletAddress;
  const invitePath = inviteCode ? "/?ref=" + inviteCode : "";
  const inviteUrl = origin && invitePath ? origin + invitePath : "";
  const inviteUrlRef = useRef(inviteUrl);
  inviteUrlRef.current = inviteUrl;
  const copyView = copyFeedback ? verificationStateForScope(copyFeedback, inviteUrl) : null;
  const copied = copyView?.copied ?? false;
  const copyFailed = copyView?.failed ?? false;
  const referrer = referrerInput.trim();
  const validReferrer = canonicalReferralCode(referrer) !== null;
  const requestedHandle = handleInput.trim().toLowerCase();
  const validHandle = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(requestedHandle) && requestedHandle.length >= 3 && requestedHandle.length <= 24;
  const walletBindingReadState = bindingReadScope === readScope ? bindingReadState : "idle";
  const onchainReady = Boolean(enabled && bindingCapability?.enabled && bindingIdl &&
    programId && !bindingAvailability && walletBindingReadState === "verified" && !finalizedBinding);
  useEffect(() => {
    copyRequest.current.invalidate(); setCopyFeedback(null);
    return () => { copyRequest.current.invalidate(); };
  }, [inviteUrl]);

  async function reviewInvite() {
    if (!enabled || busy || !validReferrer) return;
    if (!walletAddress) { setFeedback({ type: "error", text: "Connect your wallet to review this invite." }); return; }
    setBusy("review");
    setFeedback(null);
    try {
      const resolved = await resolveReferralCode(referrer);
      if (resolved.wallet === walletAddress) throw new Error("A wallet cannot refer itself.");
      const [rent, recipient, recipientRent] = await Promise.all([
        connection.getMinimumBalanceForRentExemption(REFERRAL_BINDING_ACCOUNT_BYTES, "confirmed"),
        connection.getAccountInfo(new PublicKey(resolved.wallet), "confirmed"),
        connection.getMinimumBalanceForRentExemption(0, "confirmed"),
      ]);
      if (!Number.isSafeInteger(rent) || rent <= 0) throw new Error("Could not verify the on-chain account rent.");
      assertPayableReferralAccount(recipient, recipientRent);
      if (walletContextRef.current !== walletAddress || referrerContextRef.current.trim() !== referrer) {
        throw new Error("Wallet or invite changed. Review the invite again.");
      }
      setReviewedInvite({ code: referrer, wallet: resolved.wallet });
      setBindingRentLamports(rent);
      setBindingConsent(false);
    } catch (error) {
      setReviewedInvite(null);
      setBindingRentLamports(null);
      setFeedback({ type: "error", text: error instanceof Error ? error.message : "Could not resolve this invite." });
    } finally { setBusy(null); }
  }

  async function refreshBinding() {
    if (!v4GameEnabled || !walletAddress || walletBindingReadState === "checking") return;
    const request = bindingRequests.current.begin(readScope);
    setBindingReadScope(readScope);
    setBindingReadState("checking");
    setBindingReadError(null);
    try {
      const binding = await readReviewedV4ReferralBinding(connection, new PublicKey(walletAddress));
      if (!bindingRequests.current.isCurrent(request, readScopeRef.current)) return;
      setFinalizedBinding(binding);
      setBindingReadState("verified");
      if (binding) {
        setPendingBinding(null);
        if (reviewedInvite?.wallet === binding.referrer) {
          clearPendingReferral();
          setPendingInvite(null);
        }
        setFeedback({ type: "success", text: `On-chain invite finalized at slot ${binding.boundAtSlot}. A later verified V4 wager route may use this binding.` });
      } else if (pendingBinding) {
        const [statuses, height] = await Promise.all([
          connection.getSignatureStatuses([pendingBinding.signature], { searchTransactionHistory: true }),
          connection.getBlockHeight("finalized"),
        ]);
        if (!bindingRequests.current.isCurrent(request, readScopeRef.current)) return;
        const item = statuses.value[0];
        if (item?.err) {
          setPendingBinding(null);
          setFeedback({ type: "error", text: "The binding transaction failed on-chain. You can review and try again.", signature: pendingBinding.signature });
        } else if (item?.confirmationStatus === "finalized") {
          setFeedback({ type: "error", text: "The transaction finalized, but this RPC did not return the expected binding account. Do not retry until the account is checked.", signature: pendingBinding.signature });
        } else if (height > pendingBinding.lastValidBlockHeight) {
          setPendingBinding(null);
          setFeedback({ type: "error", text: "The binding transaction expired without a finalized account. You can review and try again.", signature: pendingBinding.signature });
        } else {
          setFeedback({ type: "success", text: "Binding transaction sent; waiting for finalized account proof.", signature: pendingBinding.signature });
        }
      }
    } catch (error) {
      if (!bindingRequests.current.isCurrent(request, readScopeRef.current)) return;
      setBindingReadError(error instanceof Error ? error.message : "Could not verify your on-chain invite.");
      setBindingReadState("error");
      setFeedback({ type: "error", text: "Could not read finalized binding yet. Please refresh before trying again." });
    }
  }

  async function lockInvite() {
    if (!onchainReady || !bindingCapability || !bindingIdl || !programId || !wallet.publicKey ||
        !walletAddress || !reviewedInvite || !bindingRentLamports || !bindingConsent || finalizedBinding || pendingBinding || busy || bindingActionRef.current ||
        reviewedInvite.code !== referrer) return;
    bindingActionRef.current = true;
    setBusy("bind");
    setFeedback(null);
    let signature: string | null = null;
    let definitiveFailure = false;
    try {
      const owner = wallet.publicKey;
      const selectedReferrer = new PublicKey(reviewedInvite.wallet);
      const genesisHash = await connection.getGenesisHash();
      assertTransactionCluster(genesisHash, process.env.NEXT_PUBLIC_SOLANA_NETWORK || "devnet",
        process.env.NEXT_PUBLIC_ALLOW_MAINNET_TRANSACTIONS === "true", programId.toBase58());
      assertBindingCapability(bindingCapability, programId, genesisHash);
      const currentCapabilityResponse = await fetch(engineUrl + "/api/referrals/binding-capabilities", { cache: "no-store" });
      if (!currentCapabilityResponse.ok) throw new Error("Could not recheck the deployed referral program before signing.");
      assertBindingCapability(parseBindingCapability(await currentCapabilityResponse.json()), programId, genesisHash);
      if (walletContextRef.current !== owner.toBase58()) throw new Error("Wallet changed. Review the invite again.");
      const [recipient, recipientRent] = await Promise.all([
        connection.getAccountInfo(selectedReferrer, "confirmed"),
        connection.getMinimumBalanceForRentExemption(0, "confirmed"),
      ]);
      assertPayableReferralAccount(recipient, recipientRent);
      if (await connection.getMinimumBalanceForRentExemption(REFERRAL_BINDING_ACCOUNT_BYTES, "confirmed") !== bindingRentLamports) {
        throw new Error("Account rent changed. Review the invite again before signing.");
      }
      const existing = await readFinalizedReferralBinding(connection, programId, owner, genesisHash);
      if (existing) {
        setFinalizedBinding(existing);
        throw new Error(existing.referrer === selectedReferrer.toBase58()
          ? "This wallet is already bound to this referrer. No transaction was sent."
          : `This wallet is already bound to ${shortAddress(existing.referrer, 7)}. Its referrer cannot be changed.`);
      }
      const blockhash = await connection.getLatestBlockhash("confirmed");
      const tx = new Transaction({ feePayer: owner, recentBlockhash: blockhash.blockhash })
        .add(bindReferrerInstruction(bindingIdl, programId, owner, selectedReferrer));
      signature = await wallet.sendTransaction(tx, connection, { preflightCommitment: "confirmed" });
      if (walletContextRef.current !== owner.toBase58()) throw new Error("Wallet changed after submission. Check the transaction and reconnect.");
      setBusy("finalize");
      setPendingBinding({ signature, lastValidBlockHeight: blockhash.lastValidBlockHeight });
      const confirmation = await connection.confirmTransaction({ signature, ...blockhash }, "finalized");
      if (confirmation.value.err) {
        definitiveFailure = true;
        setPendingBinding(null);
        throw new Error("The binding transaction failed on-chain.");
      }
      const binding = await readFinalizedReferralBinding(connection, programId, owner, genesisHash);
      if (walletContextRef.current !== owner.toBase58()) return;
      if (!binding || binding.referrer !== selectedReferrer.toBase58()) {
        throw new Error("Transaction finalized, but the expected binding account could not be verified yet.");
      }
      setFinalizedBinding(binding);
      setPendingBinding(null);
      setBindingConsent(false);
      clearPendingReferral();
      setPendingInvite(null);
      setFeedback({ type: "success", text: `On-chain invite locked at slot ${binding.boundAtSlot}. A later verified V4 wager route may use it.`, signature });
    } catch (error) {
      if (walletContextRef.current !== walletAddress) return;
      if (signature && !definitiveFailure) {
        setFeedback({ type: "success", text: "Binding was sent, but finalized account proof is still pending. Refresh the binding before retrying.", signature });
      } else {
        setFeedback({ type: "error", text: error instanceof Error ? error.message : "Could not lock this invite.", signature: signature || undefined });
      }
    } finally { bindingActionRef.current = false; setBusy(null); }
  }

  async function claimV4Award(address: string) {
    if (!v4GameEnabled || !wallet.publicKey || !walletAddress ||
        !v4Stats || claimingAward || pendingAwardClaim) return;
    setClaimingAward(address);
    setFeedback(null);
    let signature: string | null = null;
    let definitiveFailure = false;
    try {
      const referrer = wallet.publicKey;
      const deployment = await loadConfiguredV4DeploymentReview(connection);
      // Re-read finalized accounts immediately before wallet approval. A
      // previous tab or another claimant may already have delivered an award.
      const fresh = await readV4ReferralStats({ connection, deployment,
        referrer });
      if (walletContextRef.current !== referrer.toBase58()) {
        throw new Error("Wallet changed before the award claim.");
      }
      const awardAddress = new PublicKey(address);
      const instruction = await prepareV4ReferralClaim({ deployment,
        stats: fresh, referrer, awardAddress });
      const blockhash = await connection.getLatestBlockhash("confirmed");
      const tx = new Transaction({ feePayer: referrer,
        recentBlockhash: blockhash.blockhash }).add(instruction);
      signature = await wallet.sendTransaction(tx, connection,
        { preflightCommitment: "confirmed" });
      if (walletContextRef.current !== referrer.toBase58()) return;
      setPendingAwardClaim({ address, signature });
      const confirmation = await connection.confirmTransaction({
        signature, ...blockhash }, "finalized");
      if (confirmation.value.err) {
        definitiveFailure = true;
        setPendingAwardClaim(null);
        throw new Error("The award claim failed on-chain.");
      }
      setFeedback({ type: "success",
        text: "Award claim finalized. Refreshing on-chain totals.", signature });
      setV4Refresh((value) => value + 1);
    } catch (error) {
      if (walletContextRef.current !== walletAddress) return;
      setFeedback({ type: "error", text: signature && !definitiveFailure
        ? "Claim was submitted, but its final result is not verified here. Refresh the on-chain awards before taking another action."
        : error instanceof Error ? error.message : "Could not prepare award claim.",
        signature: signature || undefined });
    } finally { setClaimingAward(null); }
  }

  async function claimHandle() {
    if (!enabled || busy || !walletAddress || !wallet.signMessage) return;
    if (!validHandle) { setFeedback({ type: "error", text: "Use 3–24 lowercase letters, numbers, and single hyphens, starting with a letter." }); return; }
    let request;
    try { request = handleRequests.current.begin(); }
    catch { return; }
    handleReads.current.invalidate();
    setBusy("handle");
    setFeedback(null);
    try {
      const query = new URLSearchParams({ wallet: walletAddress, handle: requestedHandle });
      const claimed = await claimReferralHandle({ request, requests: handleRequests.current,
        handle: requestedHandle,
        readChallenge: async () => responseJson(await fetch(
          engineUrl + "/api/referrals/handle-challenge?" + query, { cache: "no-store" })),
        getGenesisHash: () => connection.getGenesisHash(),
        signMessage: wallet.signMessage,
        postClaim: async (body) => responseJson(await fetch(engineUrl + "/api/referrals/handle", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        })),
      });
      if (!handleRequests.current.isCurrent(request)) return;
      handleReads.current.invalidate();
      setClaimedHandle({ scope: readScope, value: claimed });
      window.dispatchEvent(new Event("parabola:handle-change"));
      setFeedback({ type: "success", text: "Handle claimed. Your shorter invite link is ready to share." });
    } catch (error) {
      if (handleRequests.current.isCurrent(request)) setFeedback({ type: "error", text: error instanceof Error ? error.message : "Could not claim this handle." });
    } finally { if (handleRequests.current.finish(request)) {
      setBusy((action) => action === "handle" ? null : action);
      setHandleReadRetry((attempt) => attempt + 1);
    } }
  }

  async function copyInvite() {
    if (!inviteUrl) return;
    const request = copyRequest.current.begin(inviteUrl);
    const ok = await copyVerificationText(navigator.clipboard, inviteUrl);
    if (!copyRequest.current.isCurrent(request, inviteUrlRef.current)) return;
    setCopyFeedback({ scope: inviteUrl, value: { copied: ok, failed: !ok } });
    if (ok) window.setTimeout(() => {
      if (copyRequest.current.isCurrent(request, inviteUrlRef.current)) {
        setCopyFeedback({ scope: inviteUrl, value: { copied: false, failed: false } });
      }
    }, 1800);
  }

  return <div className="site-frame">
    <SiteHeader />
    <main id="main-content" tabIndex={-1} className={`content referrals-content ${styles.invitePage}`}>
      <PrototypeNotice />
      <section className="page-heading referrals-heading">
        <div><h1>Invite<span className="heading-period">.</span></h1>
          <p>Share a link. Check binding and on-chain awards.</p></div>
      </section>
      <div className="referrals-current-note" role="status">Referral rewards are disabled in this Devnet pilot. A link or deposit earns no reward. <Link href="/docs#invites">Details <ArrowUpRight size={13} aria-hidden="true" /></Link></div>
      {pendingInvite && <div className="referrals-pending" role="status"><Link2 size={16} /><span>Invite <strong>{pendingInvite.code}</strong> saved. Review or remove it before betting; a link alone pays nothing.</span><button type="button" onClick={() => { clearPendingReferral(); setPendingInvite(null); setReferrerInput(""); }}>Remove</button></div>}
      {feedback && <div className={"referrals-feedback " + feedback.type} role={feedback.type === "error" ? "alert" : "status"}>{feedback.type === "success" ? <Check size={16} /> : <Fingerprint size={16} />}<span>{feedback.text}{feedback.signature && <a href={`https://explorer.solana.com/tx/${feedback.signature}${(process.env.NEXT_PUBLIC_SOLANA_NETWORK || "devnet") === "mainnet-beta" ? "" : `?cluster=${encodeURIComponent(process.env.NEXT_PUBLIC_SOLANA_NETWORK || "devnet")}`}`} target="_blank" rel="noreferrer"> View transaction <ArrowUpRight size={13} /></a>}</span></div>}
      <div className="referrals-grid">
        <section className="panel referrals-share" aria-labelledby="share-heading">
          <h2 id="share-heading">Your link</h2>
          <div className="referrals-link-box"><span>{inviteUrl || "Connect a wallet to get your link."}</span><button type="button" onClick={() => void copyInvite()} disabled={!inviteUrl} aria-label="Copy invite link">{copied ? <Check size={18} aria-hidden="true" /> : <Copy size={18} aria-hidden="true" />}</button></div>
          <span className={copyFailed ? styles.manualCopyHint : styles.status} role="status">{copied ? "Invite link copied." : copyFailed ? "Clipboard unavailable. Select and copy your link below." : ""}</span>
          {copyFailed && <textarea className={styles.manualCopy} readOnly aria-label="Invite link for manual copy" value={inviteUrl} onFocus={(event) => event.currentTarget.select()} />}
          {handleError && <div className="referrals-inline-error" role="status">Handle lookup is unavailable: {handleError}. {handle ? "The saved handle link still works." : "The address link still works."}</div>}
          <form className="referrals-handle" onSubmit={(event) => { event.preventDefault(); if (enabled && walletAddress && wallet.signMessage && validHandle && !handle && !busy) void claimHandle(); }}><label htmlFor="referral-handle">OPTIONAL HANDLE</label><div><input id="referral-handle" autoComplete="off" autoCapitalize="none" spellCheck={false} aria-describedby="referral-handle-hint" maxLength={24} value={handle || handleInput} onChange={(event) => setHandleInput(event.target.value)} placeholder="joe" disabled={!!handle || busy !== null} /><button type="submit" disabled={!enabled || !walletAddress || !wallet.signMessage || !validHandle || !!handle || busy !== null}>{busy === "handle" ? "Check wallet…" : handle ? "Claimed" : "Claim handle"}</button></div><small id="referral-handle-hint">Permanent · 3–24 characters; start with a letter. Lowercase letters, numbers, and single hyphens.{walletAddress && !wallet.signMessage ? " This wallet cannot sign the required message." : ""}</small></form>
          {(serviceError || statusChecking && !status) && <div className="referrals-inline-error" role="status">{statusChecking ? "Checking invite service…" : "Handle service unavailable."} {walletAddress ? "Your wallet-address link still works." : "Connect a wallet to use an address link."} <button type="button" disabled={statusChecking} onClick={() => setStatusRetry((attempt) => attempt + 1)}>{statusChecking ? "Checking…" : "Retry"}</button></div>}
        </section>
        <section className="panel referrals-join" aria-labelledby="join-heading">
          <h2 id="join-heading">Lock an invite</h2>
          {!walletAddress ? <p className="referrals-binding-unavailable">Connect a wallet to check its on-chain binding.</p>
            : !v4GameEnabled ? <p className="referrals-binding-unavailable">V4 binding verification is not enabled on this deployment.</p>
              : walletBindingReadState === "checking" || walletBindingReadState === "idle"
                ? <p className="referrals-binding-state" role="status">Checking finalized on-chain binding…</p>
                : walletBindingReadState === "error"
                  ? <div className="referrals-inline-error" role="alert">Existing binding could not be verified: {bindingReadError} {pendingBinding && <span>A submitted binding may still finalize; check its account before trying again. </span>}<button type="button" className="referrals-refresh-binding" onClick={() => setBindingRefresh((value) => value + 1)}>Retry chain read</button></div>
                  : finalizedBinding
                    ? <div className="referrals-binding-state is-finalized" role="status"><ShieldCheck size={17} aria-hidden="true" /><span>Locked to <strong>{finalizedBinding.referrer}</strong> at slot {finalizedBinding.boundAtSlot}. This referrer cannot be changed.</span><a href={`https://explorer.solana.com/address/${finalizedBinding.address}${(process.env.NEXT_PUBLIC_SOLANA_NETWORK || "devnet") === "mainnet-beta" ? "" : `?cluster=${encodeURIComponent(process.env.NEXT_PUBLIC_SOLANA_NETWORK || "devnet")}`}`} target="_blank" rel="noreferrer">View account <ArrowUpRight size={13} aria-hidden="true" /></a></div>
                    : <>
            <p>No invite locked on-chain yet. One wallet approval can lock a referrer when the invite service is available.</p>
            {pendingBinding && <div className="referrals-binding-state" role="status"><span>Binding transaction sent; finalized account proof is pending.</span><button type="button" onClick={() => void refreshBinding()}>Check transaction</button></div>}
            {bindingCapability?.enabled && <><form onSubmit={(event) => { event.preventDefault(); if (onchainReady && !busy && validReferrer && walletAddress !== referrer && !pendingBinding) void reviewInvite(); }}><label htmlFor="referrer-address">INVITE CODE</label>
              <input id="referrer-address" autoComplete="off" autoCapitalize="none" spellCheck={false} disabled={!!pendingBinding || busy !== null} aria-describedby="referrer-choice-hint" value={referrerInput} onChange={(event) => { setReferrerInput(event.target.value); setReviewedInvite(null); setBindingRentLamports(null); setBindingConsent(false); }} placeholder="joe or Solana public address" />
              <button className="referrals-action" type="submit" disabled={!onchainReady || busy !== null || !validReferrer || walletAddress === referrer || !!pendingBinding}>
                {busy === "review" ? "Resolving…" : reviewedInvite ? "Review again" : "Review invite"}<ArrowUpRight size={17} />
              </button></form>
              {reviewedInvite && <div className="referrals-bind-review"><span>PERMANENT ON-CHAIN CHOICE</span><strong>{reviewedInvite.code}</strong><code id="referrer-review-wallet">{reviewedInvite.wallet}</code><p id="referrer-review-cost">Your wallet pays {bindingRentLamports === null ? "account rent" : `${exactSol(String(bindingRentLamports))} SOL rent`} plus a network fee. No SOL goes to the referrer. This binding cannot be changed or closed through this app.</p><span className={styles.status} role="status">Invite {reviewedInvite.code} reviewed. Check the permanent referrer and account cost before approving.</span><label><input type="checkbox" aria-describedby="referrer-review-wallet referrer-review-cost" checked={bindingConsent} onChange={(event) => setBindingConsent(event.target.checked)} disabled={!!pendingBinding || busy !== null} /> I understand this referrer is permanent.</label><button type="button" onClick={() => void lockInvite()} disabled={!onchainReady || !bindingConsent || bindingRentLamports === null || !!pendingBinding || busy !== null || !walletAddress}>{busy === "bind" ? "Confirm in wallet…" : busy === "finalize" ? "Finalizing on Solana…" : "Lock referrer on Solana"}</button></div>}
            </>}
            {!pendingBinding && <button type="button" className="referrals-refresh-binding" onClick={() => void refreshBinding()}>Refresh chain binding</button>}
            {!bindingCapability?.enabled && <div className="referrals-binding-unavailable" role="status">New binding is unavailable: {bindingAvailability || "invite service check pending"}. Existing bindings and awards still read from Solana. <button type="button" className="referrals-refresh-binding" onClick={() => setCapabilityRetry((value) => value + 1)}>Retry action check</button></div>}
            {bindingCapability?.enabled && bindingAvailability && <div className="referrals-inline-error" role="alert">Binding action unavailable: {bindingAvailability} <button type="button" className="referrals-refresh-binding" onClick={() => setCapabilityRetry((value) => value + 1)}>Retry action check</button></div>}
            <small id="referrer-choice-hint">Binding alone pays nothing. <Link href="/docs#invites">How awards work</Link></small>
          </>}
        </section>
      </div>
      {v4GameEnabled ? <section className="panel referrals-activity" aria-labelledby="activity-heading">
        <div className="referrals-activity-head"><h2 id="activity-heading">On-chain awards</h2>
          <button type="button" onClick={() => setV4Refresh((value) => value + 1)}
            disabled={!walletAddress || v4Loading}>{v4Loading ? "Checking…" : "Refresh"}<ArrowRight size={16} /></button></div>
        {!walletAddress ? <p className="referrals-empty">Connect a wallet to view awards sent to its address.</p>
          : v4Error ? <p className="referrals-inline-error" role="alert">{v4Error}</p>
            : !v4Stats ? <p className="referrals-empty" role="status">Checking finalized campaign accounts…</p>
              : <><div className="referrals-stats">
                <div><span>REFERRED WALLETS</span><strong>{v4Stats.referredWallets}</strong><small>Unique owners in this campaign.</small></div>
                <div><span>SETTLED V4 VOLUME</span><strong>{exactSol(v4Stats.settledVolume.toString())} SOL</strong><small>Refunds do not count.</small></div>
                <div><span>UNPAID AWARDS</span><strong>{exactSol(v4Stats.claimable.toString())} SOL</strong><small>{v4Stats.claimableAwards} finalized award{v4Stats.claimableAwards === 1 ? "" : "s"}.</small></div>
                <div><span>PAID ON-CHAIN</span><strong>{exactSol(v4Stats.paid.toString())} SOL</strong><small>{v4Stats.paidAwards} claimed award{v4Stats.paidAwards === 1 ? "" : "s"}.</small></div>
              </div>
              {v4Stats.payableAwards.length > 0 && <div className="referrals-awards">
                <h3>Ready to collect</h3>
                <p>Each award needs one wallet approval and a network fee. SOL goes only to this wallet.</p>
                {v4Stats.payableAwards.map((award) => <div className="referrals-award" key={award.address.toBase58()}>
                  <span>{shortAddress(award.owner.toBase58(), 6)} · {exactSol(award.amount.toString())} SOL</span>
                  <button type="button" onClick={() => void claimV4Award(award.address.toBase58())}
                    disabled={!!claimingAward || !!pendingAwardClaim}>
                    {claimingAward === award.address.toBase58() ? "Confirm in wallet…"
                      : pendingAwardClaim?.address === award.address.toBase58()
                        ? "Checking finality…" : "Collect"}
                  </button>
                </div>)}
                {pendingAwardClaim && <small>Claim submitted. Refresh to check finalized account state before trying another.</small>}
              </div>}
              <div className="referrals-proof-note"><ShieldCheck size={17} /><p>Finalized campaign accounts · {v4Stats.cohortRecords} records across {v4Stats.epochs} epochs · {v4Stats.phase}. {v4Stats.pendingFinalizations > 0 ? `${v4Stats.pendingFinalizations} awaiting finalization. ` : ""}Verified by a bounded RPC scan and the on-chain award formula. <a href={`https://explorer.solana.com/address/${v4Stats.escrow.toBase58()}${(process.env.NEXT_PUBLIC_SOLANA_NETWORK || "devnet") === "mainnet-beta" ? "" : `?cluster=${encodeURIComponent(process.env.NEXT_PUBLIC_SOLANA_NETWORK || "devnet")}`}`} target="_blank" rel="noreferrer">View campaign</a></p></div></>}
      </section> : <section className="panel referrals-activity" aria-labelledby="activity-heading"><h2 id="activity-heading">On-chain awards</h2><p className="referrals-empty">V4 award verification is not enabled on this deployment. A link or standard wager has no referral payout.</p></section>}
    </main>
    <SiteFooter />
  </div>;
}
