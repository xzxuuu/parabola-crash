"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import type { Idl } from "@coral-xyz/anchor";
import { useConnection, useWallet } from "@solana/wallet-adapter-react";
import { PublicKey, Transaction } from "@solana/web3.js";
import { ArrowRight, ArrowUpRight, Check, Copy, Fingerprint, Link2, ShieldCheck } from "lucide-react";
import { engineUrl } from "@/lib/engine";
import { formatSol, shortAddress } from "@/lib/format";
import { bindReferralWallet } from "@/lib/referral-bind";
import { canAdvertiseReferralWagers } from "@/lib/referral-wager-mode";
import { assertPayableReferralAccount } from "@/lib/referral-recipient";
import { assertTransactionCluster } from "@/lib/cluster";
import { canonicalReferralCode, capturePendingReferralFromUrl, clearPendingReferral, readPendingReferral, resolveReferralCode, type PendingReferral } from "@/lib/referral-invite";
import { assertBindingCapability, bindReferrerInstruction, loadReferralPreviewIdl, parseBindingCapability, readFinalizedReferralBinding, REFERRAL_BINDING_ACCOUNT_BYTES, type BindingCapability, type FinalizedReferralBinding } from "@/lib/referral-onchain";
import { loadConfiguredV4DeploymentReview } from "@/lib/v4-game-browser";
import { readV4ReferralStats, type V4ReferralStats } from "@/lib/v4-referral-stats";
import { prepareV4ReferralClaim } from "@/lib/v4-referral-claim";
import { configuredProgramId, PROGRAM_ID_TEXT } from "@/lib/solana-program";
import { referralPageSections, type ReferralPageView }
  from "@/lib/referral-page-view";
import { PrototypeNotice, SiteFooter, SiteHeader } from "./site-chrome";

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

type CampaignActivity = {
  settledBets: number;
  settledVolumeLamports: string;
  pending: number;
  approved: number;
  rejected: number;
  paid: number;
  paidLamports: string;
};

type Challenge = { nonce: string; message: string; expiresAt: number };
type Registration = {
  wallet: string;
  referrer: string;
  registeredAtSlot: string;
  eligibleAfterSlot: string;
  status: "registered" | "already-registered";
};
type Dashboard = {
  source: "confirmed-solana-transaction-proofs";
  network: string;
  programId: string;
  wallet: string;
  handle: string | null;
  referralCode: string;
  invitePath: string;
  referredWallets: number;
  activeReferredWallets: number;
  attributedBetCount: number;
  attributedStakeLamports: string;
  proofCoverage: "submitted-transactions-only";
  rewards: { status: "not-enabled" | "pilot-manual-review"; claimableLamports: "0" };
  campaign?: CampaignOffer & { activity: CampaignActivity };
  campaignHistory?: { id: string; network: string; activity: CampaignActivity };
  binding: { referrer: string; registeredAtSlot: string } | null;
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

function base64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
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

function validCampaignActivity(value: unknown): value is CampaignActivity {
  if (!value || typeof value !== "object") return false;
  const activity = value as Record<string, unknown>;
  return count(activity.settledBets) && decimal(activity.settledVolumeLamports) &&
    count(activity.pending) && count(activity.approved) && count(activity.rejected) &&
    count(activity.paid) && decimal(activity.paidLamports);
}

function validDashboard(value: Record<string, unknown>, wallet: string, status: PilotStatus): value is Record<string, unknown> & Dashboard {
  const rewards = value.rewards as Record<string, unknown> | undefined;
  const handle = typeof value.handle === "string" && canonicalReferralCode(value.handle) === value.handle ? value.handle : null;
  const code = handle || wallet;
  const campaign = value.campaign as Record<string, unknown> | undefined;
  const history = value.campaignHistory as Record<string, unknown> | undefined;
  const campaignActivity = campaign?.activity;
  const historyMatches = history === undefined || (
    typeof history.id === "string" && /^[a-z0-9][a-z0-9-]{0,47}$/.test(history.id) &&
    history.network === status.network && validCampaignActivity(history.activity) &&
    (!campaign || campaign.id === history.id));
  const campaignMatches = status.campaign ? validCampaignOffer(campaign, status.network) &&
    campaign?.id === status.campaign.id &&
    campaign.volumeCommissionBps === status.campaign.volumeCommissionBps &&
    campaign.feeAllocationBps === status.campaign.feeAllocationBps &&
    campaign.perPlayerCapLamports === status.campaign.perPlayerCapLamports &&
    campaign.minAwardLamports === status.campaign.minAwardLamports &&
    campaign.acceptingWagers === status.campaign.acceptingWagers &&
    validCampaignActivity(campaignActivity) && history !== undefined && historyMatches &&
    JSON.stringify(campaignActivity) === JSON.stringify(history.activity) : campaign === undefined;
  return value.source === "confirmed-solana-transaction-proofs" &&
    value.wallet === wallet && value.programId === status.programId && value.network === status.network &&
    (value.handle === null || value.handle === handle) &&
    value.referralCode === code && value.invitePath === "/?ref=" + code &&
    Number.isSafeInteger(value.referredWallets) && Number(value.referredWallets) >= 0 &&
    Number.isSafeInteger(value.activeReferredWallets) && Number(value.activeReferredWallets) >= 0 &&
    Number.isSafeInteger(value.attributedBetCount) && Number(value.attributedBetCount) >= 0 &&
    typeof value.attributedStakeLamports === "string" && /^\d+$/.test(value.attributedStakeLamports) &&
    value.proofCoverage === "submitted-transactions-only" &&
    rewards?.status === (status.campaign ? "pilot-manual-review" : "not-enabled") &&
    rewards.claimableLamports === "0" && campaignMatches && historyMatches;
}

export function ReferralsPage({ view = "current" }: { view?: ReferralPageView }) {
  const sections = referralPageSections(view);
  const legacyView = view === "legacy";
  const v4GameEnabled = process.env.NEXT_PUBLIC_V4_GAME_ENABLED === "true";
  const { connection } = useConnection();
  const wallet = useWallet();
  const walletAddress = wallet.publicKey?.toBase58() || null;
  const programId = configuredProgramId();
  const [origin, setOrigin] = useState("");
  const [referrerInput, setReferrerInput] = useState("");
  const [pendingInvite, setPendingInvite] = useState<PendingReferral | null>(null);
  const [handle, setHandle] = useState<string | null>(null);
  const [handleInput, setHandleInput] = useState("");
  const [handleError, setHandleError] = useState<string | null>(null);
  const [status, setStatus] = useState<PilotStatus | null>(null);
  const statusContextRef = useRef<PilotStatus | null>(null);
  const [serviceError, setServiceError] = useState<string | null>(null);
  const [statusRetry, setStatusRetry] = useState(0);
  const [busy, setBusy] = useState<"register" | "review" | "bind" | "finalize" | "dashboard" | "record" | "handle" | null>(null);
  const bindingActionRef = useRef(false);
  const walletContextRef = useRef(walletAddress);
  const referrerContextRef = useRef(referrerInput);
  walletContextRef.current = walletAddress;
  referrerContextRef.current = referrerInput;
  const [registration, setRegistration] = useState<Registration | null>(null);
  const [bindingCapability, setBindingCapability] = useState<BindingCapability | null>(null);
  const [bindingIdl, setBindingIdl] = useState<Idl | null>(null);
  const [bindingAvailability, setBindingAvailability] = useState("Checking on-chain invite deployment…");
  const [capabilityRetry, setCapabilityRetry] = useState(0);
  const [finalizedBinding, setFinalizedBinding] = useState<FinalizedReferralBinding | null>(null);
  const [bindingLoading, setBindingLoading] = useState(false);
  const [reviewedInvite, setReviewedInvite] = useState<{ code: string; wallet: string } | null>(null);
  const [bindingRentLamports, setBindingRentLamports] = useState<number | null>(null);
  const [bindingConsent, setBindingConsent] = useState(false);
  const [pendingBinding, setPendingBinding] = useState<{ signature: string; lastValidBlockHeight: number } | null>(null);
  const [dashboard, setDashboard] = useState<Dashboard | null>(null);
  const [v4Stats, setV4Stats] = useState<V4ReferralStats | null>(null);
  const [v4Error, setV4Error] = useState<string | null>(null);
  const [v4Loading, setV4Loading] = useState(false);
  const [v4Refresh, setV4Refresh] = useState(0);
  const [claimingAward, setClaimingAward] = useState<string | null>(null);
  const [pendingAwardClaim, setPendingAwardClaim] = useState<{
    address: string; signature: string } | null>(null);
  const [signatureInput, setSignatureInput] = useState("");
  const [feedback, setFeedback] = useState<{ type: "success" | "error"; text: string; signature?: string } | null>(null);
  const [copied, setCopied] = useState(false);
  statusContextRef.current = status;

  useEffect(() => {
    setOrigin(window.location.origin);
    const pending = capturePendingReferralFromUrl() || readPendingReferral();
    setPendingInvite(pending);
    setReferrerInput(pending?.code || "");
  }, []);
  useEffect(() => { setRegistration(null); setFinalizedBinding(null); setReviewedInvite(null); setBindingRentLamports(null); setBindingConsent(false); setPendingBinding(null); setDashboard(null); setHandle(null); setHandleInput(""); setHandleError(null); setFeedback(null); setPendingAwardClaim(null); }, [walletAddress]);
  useEffect(() => {
    if (legacyView || !v4GameEnabled || !walletAddress) {
      setV4Stats(null); setV4Error(null); setV4Loading(false);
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
          setV4Stats(result); setV4Error(null);
          setPendingAwardClaim((pending) => pending &&
            !result.payableAwards.some((award) => award.address.toBase58() === pending.address)
            ? null : pending);
        }
      } catch (error) {
        if (!disposed) { setV4Stats(null); setV4Error(error instanceof Error
          ? error.message : "On-chain V4 awards could not be verified."); }
      } finally {
        active = false;
        if (!disposed) setV4Loading(false);
      }
    };
    void check();
    const timer = window.setInterval(() => void check(), 30_000);
    return () => { disposed = true; window.clearInterval(timer); };
  }, [connection, walletAddress, v4GameEnabled, v4Refresh, legacyView]);
  useEffect(() => {
    if (!engineUrl) { setStatus(null); setServiceError("Engine URL is not configured."); return; }
    const controller = new AbortController();
    let inFlight = false;
    const refreshStatus = async () => {
      if (inFlight || controller.signal.aborted) return;
      inFlight = true;
      try {
        const response = await fetch(engineUrl + "/api/referrals/status", { cache: "no-store", signal: controller.signal });
        const value = await responseJson(response);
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
          setDashboard((current) => current && (
            current.network !== nextStatus.network || current.programId !== nextStatus.programId ||
            (nextStatus.campaign && current.campaignHistory?.id !== nextStatus.campaign.id)
          ) ? null : current);
          setStatus(nextStatus);
          setServiceError(null);
        }
      } catch (error) {
        if (!controller.signal.aborted) {
          setStatus(null);
          setDashboard(null);
          setServiceError(error instanceof TypeError
            ? "Invite service is temporarily unavailable."
            : error instanceof Error ? error.message : "Referral service is unavailable.");
        }
      } finally { inFlight = false; }
    };
    void refreshStatus();
    const interval = window.setInterval(() => { void refreshStatus(); }, 15_000);
    return () => { controller.abort(); window.clearInterval(interval); };
  }, [statusRetry]);

  useEffect(() => {
    if (!status?.enabled || !walletAddress || !engineUrl) return;
    const controller = new AbortController();
    void (async () => {
      try {
        const response = await fetch(engineUrl + "/api/referrals/handle?wallet=" + encodeURIComponent(walletAddress), { cache: "no-store", signal: controller.signal });
        const value = await responseJson(response);
        if (value.wallet !== walletAddress || (value.handle !== null &&
          (typeof value.handle !== "string" || canonicalReferralCode(value.handle) !== value.handle))) {
          throw new Error("Handle lookup did not match this wallet.");
        }
        if (!controller.signal.aborted) { setHandle(value.handle as string | null); setHandleError(null); }
      } catch (error) {
        if (!controller.signal.aborted) setHandleError(error instanceof Error ? error.message : "Could not check your handle.");
      }
    })();
    return () => controller.abort();
  }, [status?.enabled, walletAddress]);

  useEffect(() => {
    if (!status?.enabled || !engineUrl) return;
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
  }, [connection, status?.enabled, capabilityRetry]);

  useEffect(() => {
    if (!bindingCapability?.enabled || !walletAddress) return;
    const configured = configuredProgramId();
    if (!configured) return;
    let cancelled = false;
    setFinalizedBinding(null);
    setBindingLoading(true);
    void readFinalizedReferralBinding(connection, configured, new PublicKey(walletAddress), bindingCapability.genesisHash)
      .then((binding) => { if (!cancelled) { setFinalizedBinding(binding); setBindingAvailability(""); } })
      .catch((error) => { if (!cancelled) setBindingAvailability(error instanceof Error ? error.message : "Could not verify your on-chain invite."); })
      .finally(() => { if (!cancelled) setBindingLoading(false); });
    return () => { cancelled = true; };
  }, [bindingCapability, connection, walletAddress]);

  useEffect(() => {
    if (!finalizedBinding || !pendingInvite) return;
    let cancelled = false;
    void resolveReferralCode(pendingInvite.code).then((resolved) => {
      if (cancelled) return;
      if (resolved.wallet === finalizedBinding.referrer) {
        clearPendingReferral();
        setPendingInvite(null);
      } else {
        setFeedback({ type: "error", text: `This wallet is already locked to ${shortAddress(finalizedBinding.referrer, 7)}. The saved invite cannot replace it. Remove that invite to play.` });
      }
    }).catch(() => { /* The on-chain binding remains authoritative even if handle lookup fails. */ });
    return () => { cancelled = true; };
  }, [finalizedBinding, pendingInvite]);

  const enabled = status?.enabled === true && !serviceError;
  const inviteCode = handle || walletAddress;
  const invitePath = inviteCode ? "/?ref=" + inviteCode : "";
  const inviteUrl = origin && invitePath ? origin + invitePath : "";
  const referrer = referrerInput.trim();
  const validReferrer = canonicalReferralCode(referrer) !== null;
  const requestedHandle = handleInput.trim().toLowerCase();
  const validHandle = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(requestedHandle) && requestedHandle.length >= 3 && requestedHandle.length <= 24;
  // The engine's offer alone cannot make V2 wallet or Play Balance bets payable.
  // A reviewed V4 browser route verifier must replace null during activation.
  const campaignOpen = canAdvertiseReferralWagers(status, null);
  const routeUnavailable = status?.enabled === true && status.rewardsEnabled === true && status.campaign?.acceptingWagers === true && !campaignOpen;
  const campaignRate = status?.campaign ? `${(status.campaign.volumeCommissionBps / 100).toFixed(2).replace(/\.?0+$/, "")}%` : null;
  const campaignActivity = dashboard?.campaignHistory?.activity || dashboard?.campaign?.activity;
  const onchainReady = Boolean(enabled && bindingCapability?.enabled && bindingIdl && programId && !bindingAvailability);

  async function signedProof() {
    if (!enabled || !status?.network || !status.programId) throw new Error("Referral pilot is unavailable.");
    if (!walletAddress || !wallet.signMessage) throw new Error("Connect a wallet that supports message signing.");
    const query = new URLSearchParams({ wallet: walletAddress, action: "dashboard" });
    const response = await fetch(engineUrl + "/api/referrals/challenge?" + query, { cache: "no-store" });
    const challenge = await responseJson(response) as unknown as Challenge;
    if (!/^[A-Za-z0-9_-]{32}$/.test(challenge.nonce) ||
      !Number.isSafeInteger(challenge.expiresAt) || challenge.expiresAt <= Date.now() ||
      challenge.expiresAt > Date.now() + 5 * 60_000) {
      throw new Error("Referral challenge is invalid or expired.");
    }
    const expectedMessage = [
      "PARABOLA referral pilot v1",
      "Origin: " + origin,
      "Program: " + status.programId,
      "Network: " + status.network,
      "Action: dashboard",
      "Wallet: " + walletAddress,
      "Referrer: none",
      "Nonce: " + challenge.nonce,
      "Expires: " + challenge.expiresAt,
      "This signature does not move funds or authorize a wager.",
    ].join("\n");
    if (challenge.message !== expectedMessage) throw new Error("Referral challenge did not match this wallet and site.");
    const signature = await wallet.signMessage(new TextEncoder().encode(challenge.message));
    return { wallet: walletAddress, nonce: challenge.nonce, signature: base64(signature) };
  }

  async function register() {
    if (!enabled || busy || bindingCapability?.enabled) return;
    if (!validReferrer) { setFeedback({ type: "error", text: "Enter a valid invite handle or Solana address." }); return; }
    if (!walletAddress) { setFeedback({ type: "error", text: "Connect your wallet to join through this invite." }); return; }
    setBusy("register");
    setFeedback(null);
    try {
      const resolved = await resolveReferralCode(referrer);
      if (walletAddress === resolved.wallet) throw new Error("A wallet cannot refer itself.");
      if (!wallet.signMessage) throw new Error("Connect a wallet that supports message signing.");
      const value = await bindReferralWallet({ walletAddress, referrerAddress: resolved.wallet, signMessage: wallet.signMessage });
      setRegistration(value);
      clearPendingReferral();
      setPendingInvite(null);
      setFeedback({ type: "success", text: "Devnet activity link saved. This message does not qualify for a payout." });
    } catch (error) {
      setFeedback({ type: "error", text: error instanceof Error ? error.message : "Could not link this referral." });
    } finally { setBusy(null); }
  }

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
    if (!bindingCapability?.enabled || !programId || !walletAddress) return;
    setBindingLoading(true);
    try {
      const binding = await readFinalizedReferralBinding(connection, programId, new PublicKey(walletAddress), bindingCapability.genesisHash);
      if (walletContextRef.current !== walletAddress) return;
      setFinalizedBinding(binding);
      setBindingAvailability("");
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
      setBindingAvailability(error instanceof Error ? error.message : "Could not verify your on-chain invite.");
      setFeedback({ type: "error", text: "Could not read finalized binding yet. Please refresh before trying again." });
    } finally { setBindingLoading(false); }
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
    setBusy("handle");
    setFeedback(null);
    try {
      const query = new URLSearchParams({ wallet: walletAddress, handle: requestedHandle });
      const challenge = await responseJson(await fetch(engineUrl + "/api/referrals/handle-challenge?" + query, { cache: "no-store" })) as unknown as Challenge & { handle: string };
      if (challenge.handle !== requestedHandle || !/^[A-Za-z0-9_-]{32}$/.test(challenge.nonce) ||
        !Number.isSafeInteger(challenge.expiresAt) || challenge.expiresAt <= Date.now() ||
        challenge.expiresAt > Date.now() + 5 * 60_000) throw new Error("Handle challenge is invalid or expired.");
      const expected = [
        "PARABOLA referral handle v1", "Origin: " + origin,
        "Program: " + status?.programId, "Network: " + status?.network,
        "Action: claim-handle", "Wallet: " + walletAddress,
        "Handle: " + requestedHandle, "Nonce: " + challenge.nonce,
        "Expires: " + challenge.expiresAt,
        "This signature does not move funds or authorize a wager.",
      ].join("\n");
      if (challenge.message !== expected) throw new Error("Handle challenge did not match this wallet and site.");
      const signature = base64(await wallet.signMessage(new TextEncoder().encode(challenge.message)));
      const value = await responseJson(await fetch(engineUrl + "/api/referrals/handle", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ wallet: walletAddress, handle: requestedHandle, nonce: challenge.nonce, signature }),
      }));
      if (value.wallet !== walletAddress || value.handle !== requestedHandle ||
        value.invitePath !== "/?ref=" + requestedHandle ||
        (value.status !== "claimed" && value.status !== "already-owned")) {
        throw new Error("Handle claim response did not match your wallet.");
      }
      setHandle(requestedHandle);
      window.dispatchEvent(new Event("parabola:handle-change"));
      setDashboard(null);
      setFeedback({ type: "success", text: "Handle claimed. Your shorter invite link is ready to share." });
    } catch (error) {
      setFeedback({ type: "error", text: error instanceof Error ? error.message : "Could not claim this handle." });
    } finally { setBusy(null); }
  }

  async function loadDashboard() {
    if (!enabled || busy) return;
    setBusy("dashboard");
    setFeedback(null);
    try {
      const proof = await signedProof();
      const response = await fetch(engineUrl + "/api/referrals/dashboard", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(proof),
      });
      const value = await responseJson(response);
      const latestStatus = statusContextRef.current;
      if (!walletAddress || walletContextRef.current !== walletAddress || !latestStatus ||
          !validDashboard(value, walletAddress, latestStatus)) {
        throw new Error("Referral dashboard did not match this wallet and program.");
      }
      setDashboard(value);
    } catch (error) {
      setFeedback({ type: "error", text: error instanceof Error ? error.message : "Could not verify referral activity." });
    } finally { setBusy(null); }
  }

  async function recordBet() {
    const signature = signatureInput.trim();
    if (!enabled || busy || !signature) return;
    setBusy("record");
    setFeedback(null);
    try {
      const response = await fetch(engineUrl + "/api/referrals/record-bet", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ signature }),
      });
      const value = await responseJson(response);
      if (value.signature !== signature || typeof value.attributed !== "number") throw new Error("Bet proof response is invalid.");
      setFeedback({ type: "success", text: Number(value.attributed) > 0
        ? "Confirmed bet proof attributed. Sign to refresh your dashboard."
        : "Transaction checked. No new invite activity was attributed." });
      setSignatureInput("");
      setDashboard(null);
    } catch (error) {
      setFeedback({ type: "error", text: error instanceof Error ? error.message : "Could not verify that bet signature." });
    } finally { setBusy(null); }
  }

  async function copyInvite() {
    if (!inviteUrl) return;
    try {
      await navigator.clipboard.writeText(inviteUrl);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch { setFeedback({ type: "error", text: "Clipboard access failed. Select and copy the link below." }); }
  }

  return <div className="site-frame">
    <SiteHeader />
    <main id="main-content" tabIndex={-1} className={`content referrals-content ${legacyView ? "referrals-legacy-content" : ""}`}>
      <PrototypeNotice />
      <section className="page-heading referrals-heading">
        <div><h1>{legacyView ? "Legacy activity" : "Invite"}<span className="heading-period">.</span></h1>
          <p>{legacyView ? "Earlier Devnet message-linked tracking. It is not a reward balance." : "Share a link. Check binding and on-chain awards."}</p></div>
      </section>
      {legacyView && status?.enabled && <div className={`referrals-status ${campaignOpen ? "is-open" : ""}`} role="status">
        <span className="referrals-status-dot" aria-hidden="true" />
        <div><strong>{campaignOpen ? "Volume campaign open" : routeUnavailable ? "Eligible wager route unavailable" : status?.campaign || dashboard?.campaignHistory ? "Volume campaign unavailable" : bindingCapability?.enabled ? "On-chain linking available · rewards off" : "Invite tracking only"}</strong>
          <p>{campaignOpen
            ? "Finalized, settled wagers can enter a reviewed award calculation. Only verified transfers count as paid."
            : routeUnavailable
              ? "The service reports a campaign, but this site cannot submit its eligible wager instructions. Standard bets do not qualify."
            : status?.campaign || dashboard?.campaignHistory
              ? "No new referral awards are offered now. Check Activity for any earlier verified transfers."
              : bindingCapability?.enabled
                ? "You can lock a referrer now. No referral payout campaign is active."
                : "Rewards are off. A future campaign would use verified settled wagers, not deposits or link clicks."}</p></div>
        <Link href="/docs#invites">How it works <ArrowUpRight size={13} /></Link>
      </div>}
      {serviceError && <div className="referrals-alert" role="alert"><span>{serviceError}</span><button type="button" onClick={() => { setServiceError(null); setStatus(null); setStatusRetry((attempt) => attempt + 1); }}>Retry</button></div>}
      {legacyView && status && !status.enabled && <div className="referrals-alert" role="status">Legacy tracking is unavailable. This page does not offer a paid referral bonus.</div>}
      {!legacyView && <div className="referrals-current-note" role="status">A link or deposit earns no reward. Only a funded campaign with an eligible settled V4 wager route can produce an award. <Link href="/docs#invites">Details <ArrowUpRight size={13} /></Link></div>}
      {pendingInvite && <div className="referrals-pending" role="status"><Link2 size={16} /><span>Invite <strong>{pendingInvite.code}</strong> saved. Review or remove it before betting; a link alone pays nothing.</span><button type="button" onClick={() => { clearPendingReferral(); setPendingInvite(null); setReferrerInput(""); }}>Remove</button></div>}
      {feedback && <div className={"referrals-feedback " + feedback.type} role={feedback.type === "error" ? "alert" : "status"}>{feedback.type === "success" ? <Check size={16} /> : <Fingerprint size={16} />}<span>{feedback.text}{feedback.signature && <a href={`https://explorer.solana.com/tx/${feedback.signature}${(process.env.NEXT_PUBLIC_SOLANA_NETWORK || "devnet") === "mainnet-beta" ? "" : `?cluster=${encodeURIComponent(process.env.NEXT_PUBLIC_SOLANA_NETWORK || "devnet")}`}`} target="_blank" rel="noreferrer"> View transaction <ArrowUpRight size={13} /></a>}</span></div>}
      <div className={`referrals-grid ${legacyView ? "referrals-grid-legacy" : ""}`}>
        {sections.share && <section className="panel referrals-share" aria-labelledby="share-heading">
          <h2 id="share-heading">Your link</h2>
          <div className="referrals-link-box"><span>{inviteUrl || "Connect a wallet to get your link."}</span><button type="button" onClick={() => void copyInvite()} disabled={!inviteUrl} aria-label="Copy invite link">{copied ? <Check size={18} /> : <Copy size={18} />}</button></div>
          {handleError && <div className="referrals-inline-error" role="status">Handle lookup is unavailable: {handleError}. The address link still works.</div>}
          <div className="referrals-handle"><label htmlFor="referral-handle">OPTIONAL HANDLE</label><div><input id="referral-handle" autoComplete="off" spellCheck={false} maxLength={24} value={handle || handleInput} onChange={(event) => setHandleInput(event.target.value)} placeholder="joe" disabled={!!handle} /><button type="button" onClick={() => void claimHandle()} disabled={!enabled || !walletAddress || !validHandle || !!handle || busy !== null}>{busy === "handle" ? "Check wallet…" : handle ? "Claimed" : "Claim handle"}</button></div><small>Permanent · 3–24 lowercase letters, numbers, or hyphens.</small></div>
        </section>}
        <section className="panel referrals-join" aria-labelledby="join-heading">
          <h2 id="join-heading">{legacyView ? "Message-linked invite" : "Lock an invite"}</h2>
          <p>{legacyView
            ? "Older tracking uses a wallet message. It creates no on-chain reward claim."
            : bindingCapability?.enabled
            ? "One wallet approval permanently locks your referrer on Solana."
            : "On-chain invite binding is unavailable until the deployment and service are verified."}</p>
          {((legacyView && !bindingCapability?.enabled) || (!legacyView && bindingCapability?.enabled)) && <><label htmlFor="referrer-address">INVITE CODE</label>
          <input id="referrer-address" autoComplete="off" spellCheck={false} value={referrerInput} onChange={(event) => { setReferrerInput(event.target.value); setReviewedInvite(null); setBindingRentLamports(null); setBindingConsent(false); }} placeholder="joe or Solana public address" disabled={!!finalizedBinding || (!!registration && !bindingCapability?.enabled)} /></>}
          {!legacyView && bindingCapability?.enabled ? <>
            {bindingLoading && <p className="referrals-binding-state" role="status">Checking finalized wallet binding…</p>}
            {finalizedBinding ? <div className="referrals-binding-state is-finalized" role="status"><ShieldCheck size={17} /><span>Locked to <strong>{shortAddress(finalizedBinding.referrer, 7)}</strong> at slot {finalizedBinding.boundAtSlot}. This referrer cannot be changed. {reviewedInvite && reviewedInvite.wallet !== finalizedBinding.referrer && "The entered invite is different and cannot replace it."}</span><a href={`https://explorer.solana.com/address/${finalizedBinding.address}${(process.env.NEXT_PUBLIC_SOLANA_NETWORK || "devnet") === "mainnet-beta" ? "" : `?cluster=${encodeURIComponent(process.env.NEXT_PUBLIC_SOLANA_NETWORK || "devnet")}`}`} target="_blank" rel="noreferrer">View account <ArrowUpRight size={13} /></a></div> : <>
              <button className="referrals-action" type="button" onClick={() => void reviewInvite()} disabled={!onchainReady || bindingLoading || busy !== null || !walletAddress || !validReferrer || walletAddress === referrer || !!pendingBinding}>
                {busy === "review" ? "Resolving…" : reviewedInvite ? "Review again" : "Review invite"}<ArrowUpRight size={17} />
              </button>
              {reviewedInvite && <div className="referrals-bind-review"><span>PERMANENT ON-CHAIN CHOICE</span><strong>{reviewedInvite.code}</strong><code>{reviewedInvite.wallet}</code><p>Your wallet pays {bindingRentLamports === null ? "account rent" : `${exactSol(String(bindingRentLamports))} SOL rent`} plus a network fee. No SOL goes to the referrer. This binding cannot be changed or closed through this app.</p><label><input type="checkbox" checked={bindingConsent} onChange={(event) => setBindingConsent(event.target.checked)} disabled={!!pendingBinding || busy !== null} /> I understand this referrer is permanent.</label><button type="button" onClick={() => void lockInvite()} disabled={!onchainReady || !bindingConsent || bindingRentLamports === null || !!pendingBinding || busy !== null || !walletAddress}>{busy === "bind" ? "Confirm in wallet…" : busy === "finalize" ? "Finalizing on Solana…" : "Lock referrer on Solana"}</button></div>}
              {pendingBinding && <div className="referrals-binding-state" role="status"><span>Transaction sent; waiting for finalized on-chain proof.</span><button type="button" onClick={() => void refreshBinding()} disabled={bindingLoading}>{bindingLoading ? "Checking…" : "Refresh binding"}</button></div>}
              {!pendingBinding && <button type="button" className="referrals-refresh-binding" onClick={() => void refreshBinding()} disabled={bindingLoading}>{bindingLoading ? "Checking wallet…" : "Refresh wallet binding"}</button>}
            </>}
            {bindingAvailability && <div className="referrals-inline-error" role="alert">Binding proof unavailable: {bindingAvailability} <button type="button" className="referrals-refresh-binding" onClick={() => setCapabilityRetry((value) => value + 1)}>Retry check</button></div>}
            <small>Binding alone pays nothing. <Link href="/docs#invites">How awards work</Link></small>
          </> : !legacyView ? <div className="referrals-binding-unavailable" role="status">{serviceError ? "On-chain binding needs the invite service. Retry when it reconnects." : bindingAvailability || "On-chain invite binding is unavailable."}</div> : bindingCapability?.enabled ? <div className="referrals-binding-unavailable" role="status">New message-linked sign-up is closed while on-chain binding is available. Earlier activity remains below.</div> : <>
            <button className="referrals-action" type="button" onClick={() => void register()} disabled={!enabled || !bindingCapability || busy !== null || !walletAddress || !validReferrer || walletAddress === referrer || !!registration || !!dashboard?.binding}>
              {busy === "register" ? "Check wallet…" : registration || dashboard?.binding ? "Tracking linked" : "Link for activity only"}<ArrowUpRight size={17} />
            </button>
            <small>Message signature only · no SOL moves · no referral payout.</small>
            {bindingAvailability && <div className="referrals-binding-unavailable" role="status">{bindingAvailability}</div>}
            {registration && <div className="referrals-bound"><Check size={15} /> Tracking linked to {shortAddress(registration.referrer, 7)} · no payout eligibility <Link href="/game">Open Crash <ArrowRight size={14} /></Link></div>}
          </>}
        </section>
      </div>
      {sections.awards && v4GameEnabled ? <section className="panel referrals-activity" aria-labelledby="activity-heading">
        <div className="referrals-activity-head"><h2 id="activity-heading">On-chain awards</h2>
          <button type="button" onClick={() => setV4Refresh((value) => value + 1)}
            disabled={!walletAddress || v4Loading}>{v4Loading ? "Checking…" : "Refresh"}<ArrowRight size={16} /></button></div>
        {!walletAddress ? <p className="referrals-empty">Connect a wallet to view awards sent to its address.</p>
          : v4Error ? <p className="referrals-inline-error" role="alert">{v4Error}</p>
            : !v4Stats ? <p className="referrals-empty">Checking finalized campaign accounts…</p>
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
      </section> : sections.awards ? <section className="panel referrals-activity" aria-labelledby="activity-heading"><h2 id="activity-heading">On-chain awards</h2><p className="referrals-empty">V4 award verification is not enabled on this deployment. A link or standard wager has no referral payout.</p></section> : sections.legacyActivity && <section className="panel referrals-activity" aria-labelledby="activity-heading">
        <div className="referrals-activity-head"><h2 id="activity-heading">Activity</h2>
          <button type="button" onClick={() => void loadDashboard()} disabled={!enabled || !walletAddress || busy !== null}>{busy === "dashboard" ? "Check wallet…" : "Sign to view"}<ArrowRight size={16} /></button></div>
        {dashboard ? <div className="referrals-stats">
          <div><span>MESSAGE-LINKED WALLETS</span><strong>{dashboard.referredWallets}</strong><small>Current Devnet activity tracker.</small></div>
          <div><span>WITH REPORTED BETS</span><strong>{dashboard.activeReferredWallets}</strong></div>
          <div><span>REPORTED BETS</span><strong>{dashboard.attributedBetCount}</strong></div>
          <div><span>REPORTED WAGER VOLUME</span><strong>{exactSol(dashboard.attributedStakeLamports)} SOL</strong><small>Submitted bet proofs; may include unsettled wagers.</small></div>
        </div> : <p className="referrals-empty">{walletAddress ? "Sign a message to view your activity." : "Connect a wallet to view activity."}</p>}
        {(status?.campaign || dashboard?.campaignHistory) && <div className="referrals-campaign">
          <div className="referrals-campaign-head"><span>VOLUME CAMPAIGN{dashboard?.campaignHistory ? ` · ${dashboard.campaignHistory.id}` : ""}</span><strong>{campaignOpen ? "Accepting wagers" : "Unavailable"}</strong></div>
          {routeUnavailable && <p>The service reports a campaign, but eligible wagers cannot be submitted from this site. Current Wallet and Play Balance bets are standard wagers.</p>}
          {status?.campaign && campaignOpen && <><div className="referrals-campaign-terms"><span>Up to {campaignRate} of eligible volume</span><span>{exactSol(status.campaign.perPlayerCapLamports)} SOL cap per invited player</span><span>{exactSol(status.campaign.minAwardLamports)} SOL minimum award</span></div>
          <p>Only finalized, settled wagers count. Deposits, cancelled rounds, and refunded wagers do not. Awards can be lower than the rate above because each epoch is limited by fees earned from losing wagers, fees actually collected, funded escrow, and campaign caps. Amounts below the published minimum are not awarded. Each award needs review and an on-chain claim to the referrer.</p></>}
          {campaignActivity && <div className="referrals-stats referrals-campaign-stats">
            <div><span>VERIFIED BETS</span><strong>{campaignActivity.settledBets}</strong></div>
            <div><span>VERIFIED SETTLED VOLUME</span><strong>{exactSol(campaignActivity.settledVolumeLamports)} SOL</strong></div>
            <div><span>PENDING REVIEW</span><strong>{campaignActivity.pending}</strong><small>Not payable yet.</small></div>
            <div><span>APPROVED</span><strong>{campaignActivity.approved}</strong><small>Awaiting verified transfer.</small></div>
            <div><span>SERVICE-REPORTED PAID</span><strong>{exactSol(campaignActivity.paidLamports)} SOL</strong><small>{campaignActivity.paid} reported transfer{campaignActivity.paid === 1 ? "" : "s"}; check on-chain.</small></div>
          </div>}
        </div>}
        <div className="referrals-proof-note"><ShieldCheck size={17} /><p>{status?.campaign || dashboard?.campaignHistory
          ? "The service reports a finalized epoch index. Reported bet volume above can be incomplete. Pending and approved awards are not a claimable balance; check any reported paid transfer on-chain."
          : "Reported bet activity uses submitted transaction proofs, can be incomplete, and is not an earnings balance."} <Link href="/docs#invites">Details</Link></p></div>
        {dashboard?.binding && <p className="referrals-own-binding">Devnet activity link: {shortAddress(dashboard.binding.referrer, 7)} at slot {dashboard.binding.registeredAtSlot}. This signed message is not a payable on-chain binding.</p>}
        <details className="referrals-recovery"><summary>Missing a bet?</summary><div className="referrals-recover"><div><span>Add a confirmed transaction signature. This cannot change the wager.</span></div><input aria-label="Confirmed bet transaction signature" value={signatureInput} onChange={(event) => setSignatureInput(event.target.value)} placeholder="Transaction signature" spellCheck={false} /><button type="button" onClick={() => void recordBet()} disabled={!enabled || busy !== null || !signatureInput.trim()}>{busy === "record" ? "Verifying…" : "Verify bet"}</button></div></details>
      </section>}
      <div className="referrals-view-link">{legacyView
        ? <Link href="/referrals">Current invites <ArrowUpRight size={14} /></Link>
        : <Link href="/referrals/legacy">Earlier Devnet activity <ArrowUpRight size={14} /></Link>}</div>
    </main>
    <SiteFooter />
  </div>;
}
