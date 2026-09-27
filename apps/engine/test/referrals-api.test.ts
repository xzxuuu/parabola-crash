import assert from "node:assert/strict";
import { createPrivateKey, randomBytes, sign } from "node:crypto";
import type { AddressInfo } from "node:net";
import { Keypair, PublicKey } from "@solana/web3.js";
import test from "node:test";
import { EngineApi, type ApiState } from "../src/api.ts";
import { ReferralService } from "../src/referrals.ts";
import { ReferralCampaignService, campaignIdHash, campaignPolicyHash,
  type CampaignProofVerifier } from "../src/referral-campaign.ts";
import { DEVNET_GENESIS_HASH } from "../src/cluster.ts";
import { EngineStore } from "../src/store.ts";

const ORIGIN = "http://localhost:3000";
const PRIVATE_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

function signedMessage(wallet: Keypair, message: string): string {
  const privateKey = createPrivateKey({
    key: Buffer.concat([PRIVATE_PREFIX, wallet.secretKey.subarray(0, 32)]),
    format: "der", type: "pkcs8",
  });
  return sign(null, Buffer.from(message), privateKey).toString("base64");
}

test("referral HTTP API is origin scoped, wallet signed, and explicitly non-rewarding", async () => {
  const store = new EngineStore(":memory:", randomBytes(32));
  const program = Keypair.generate().publicKey;
  const vault = Keypair.generate().publicKey;
  const player = Keypair.generate();
  const referrer = Keypair.generate();
  const service = new ReferralService(store, { getSlot: async () => 50, getParsedTransaction: async () => null }, program, vault, "devnet");
  const state: ApiState = {
    snapshot: () => ({ status: "ok", serverTime: new Date().toISOString(), currentSlot: "50", round: null, multiplierBps: null }),
    vault: async () => ({ address: vault.toBase58(), nextSeedCommitment: "0".repeat(64), activeRoundId: null,
      vaultLamports: "0", shareSupply: "0", slot: "50" }),
  };
  const api = new EngineApi(store, state, [ORIGIN], null, service);
  await api.listen("127.0.0.1", 0);
  const base = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
  const get = (path: string, origin = ORIGIN) => fetch(base + path, { headers: { Origin: origin } });
  const post = (path: string, body: unknown, origin = ORIGIN) => fetch(base + path, {
    method: "POST", headers: { Origin: origin, "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  try {
    const statusResponse = await get("/api/referrals/status");
    assert.equal(statusResponse.status, 200);
    assert.deepEqual(await statusResponse.json(), {
      enabled: true, network: "devnet", programId: program.toBase58(), vaultAddress: vault.toBase58(), rewardsEnabled: false,
    });
    const params = new URLSearchParams({ wallet: player.publicKey.toBase58(), action: "register", referrer: referrer.publicKey.toBase58() });
    const challengeResponse = await get(`/api/referrals/challenge?${params}`);
    assert.equal(challengeResponse.status, 200);
    const challenge = await challengeResponse.json() as { nonce: string; message: string; expiresAt: number };
    assert.match(challenge.message, /^PARABOLA referral pilot v1\n/);
    assert.equal(typeof challenge.expiresAt, "number");
    const body = { wallet: player.publicKey.toBase58(), referrer: referrer.publicKey.toBase58(),
      nonce: challenge.nonce, signature: signedMessage(player, challenge.message) };
    assert.equal((await post("/api/referrals/register", body, "https://evil.example")).status, 403);
    const registered = await post("/api/referrals/register", body);
    assert.equal(registered.status, 200);
    assert.equal((await registered.json()).registeredAtSlot, "50");
    assert.equal((await post("/api/referrals/register", body)).status, 401, "challenge cannot be replayed");
    const dashboardParams = new URLSearchParams({ wallet: referrer.publicKey.toBase58(), action: "dashboard" });
    const dashboardChallenge = await (await get(`/api/referrals/challenge?${dashboardParams}`)).json() as typeof challenge;
    const dashboard = await post("/api/referrals/dashboard", { wallet: referrer.publicKey.toBase58(),
      nonce: dashboardChallenge.nonce, signature: signedMessage(referrer, dashboardChallenge.message) });
    assert.equal(dashboard.status, 200);
    const details = await dashboard.json();
    assert.equal(details.referredWallets, 1);
    assert.equal(details.attributedBetCount, 0);
    assert.deepEqual(details.rewards, { status: "not-enabled", claimableLamports: "0" });
    assert.equal(details.invitePath, `/?ref=${referrer.publicKey.toBase58()}`);
    assert.equal((await get(`/api/referrals/handle?wallet=${referrer.publicKey.toBase58()}`)).status, 200);
    const handleParams = new URLSearchParams({ wallet: referrer.publicKey.toBase58(), handle: "JoE" });
    const handleChallengeResponse = await get(`/api/referrals/handle-challenge?${handleParams}`);
    assert.equal(handleChallengeResponse.status, 200);
    const handleChallenge = await handleChallengeResponse.json() as typeof challenge & { handle: string };
    assert.equal(handleChallenge.handle, "joe");
    assert.match(handleChallenge.message, /Action: claim-handle\n/);
    const handleBody = { wallet: referrer.publicKey.toBase58(), handle: "joe", nonce: handleChallenge.nonce,
      signature: signedMessage(referrer, handleChallenge.message) };
    assert.equal((await post("/api/referrals/handle", handleBody, "https://evil.example")).status, 403);
    const handleResponse = await post("/api/referrals/handle", handleBody);
    assert.equal(handleResponse.status, 200);
    assert.deepEqual(await handleResponse.json(), {
      wallet: referrer.publicKey.toBase58(), handle: "joe", status: "claimed", invitePath: "/?ref=joe",
    });
    assert.equal((await post("/api/referrals/handle", handleBody)).status, 401);
    assert.deepEqual(await (await get("/api/referrals/resolve?ref=JOE")).json(), {
      wallet: referrer.publicKey.toBase58(), handle: "joe", code: "joe",
    });
    assert.deepEqual(await (await get(`/api/referrals/resolve?ref=${referrer.publicKey.toBase58()}`)).json(), {
      wallet: referrer.publicKey.toBase58(), handle: "joe", code: referrer.publicKey.toBase58(),
    });
    assert.equal((await get("/api/referrals/resolve?ref=unknown")).status, 404);
    assert.equal((await post("/api/referrals/record-bet", { signature: "bad" })).status, 400);
    const preflight = await fetch(base + "/api/referrals/register", { method: "OPTIONS", headers: { Origin: ORIGIN } });
    assert.equal(preflight.status, 204);
    assert.match(preflight.headers.get("Access-Control-Allow-Methods") ?? "", /POST/);
  } finally {
    await api.close();
    store.close();
  }
});

test("settled-volume campaign activity is visible only to its signed referrer", async () => {
  const store = new EngineStore(":memory:", randomBytes(32));
  const program = Keypair.generate().publicKey;
  const [vault] = PublicKey.findProgramAddressSync([Buffer.from("vault")], program);
  const [treasury] = PublicKey.findProgramAddressSync(
    [Buffer.from("referral_escrow"), campaignIdHash("pilot")], program);
  const funder = Keypair.generate().publicKey;
  const referrer = Keypair.generate();
  const stranger = Keypair.generate();
  const invitee = Keypair.generate();
  const fundingSignature = "5".repeat(88);
  let escrowActive = true;
  const referrals = new ReferralService(store, { getSlot: async () => 50, getParsedTransaction: async () => null }, program, vault, "devnet");
  const proofs: CampaignProofVerifier = {
    verifySettledWager: async () => null,
    verifyReferralBinding: async () => null,
    verifyFeeCollection: async () => null,
    verifyEpochComplete: async () => ({ network: "devnet", programId: program.toBase58(),
      startSlot: 41n, endSlot: 50n, finalizedThroughSlot: 51n, betAddresses: [],
      feeCollectionKeys: [], evidenceDigest: "a".repeat(64) }),
    verifyCampaignEscrow: async () => ({ network: "devnet", programId: program.toBase58(),
      address: treasury.toBase58(), campaignIdHash: campaignIdHash("pilot").toString("hex"),
      policyHash: campaignPolicyHash(campaign.getPolicy("pilot")).toString("hex"),
      active: escrowActive, nextEpochIndex: 1n, totalFundedLamports: 2_000_000n,
      availableLamports: 2_000_000n, reservedLamports: 0n,
      totalPaidLamports: 0n, totalWithdrawnLamports: 0n,
      protocolFeeBps: 50, observedSlot: 60n }),
    verifyPublishedEpoch: async () => ({ network: "devnet", programId: program.toBase58(),
      campaignId: "pilot", epochIndex: 0n, endSlot: 50n,
      evidenceDigest: "a".repeat(64), poolLamports: 5_000n, approvedLamports: 0n }),
    verifyApprovedAward: async () => null,
    verifyCampaignFunding: async (signature) => signature === fundingSignature ? {
      signature, instructionIndex: 0, network: "devnet", source: funder.toBase58(),
      destination: treasury.toBase58(), amountLamports: 2_000_000n, slot: 40n,
    } : null,
    verifyCampaignPayout: async () => null,
  };
  const campaign = new ReferralCampaignService(store, proofs, "https://api.devnet.solana.com",
    DEVNET_GENESIS_HASH, false);
  campaign.createCampaign({ id: "pilot", network: "devnet", playerProgramId: program.toBase58(),
    houseVaultAddress: vault.toBase58(), promotionTreasuryAddress: treasury.toBase58(),
    promotionFunderAddress: funder.toBase58(), startsAtSlot: 41n, epochLengthSlots: 10n,
    volumeCommissionBps: 1, feeAllocationBps: 2_000, perPlayerCapLamports: 1_000_000n,
    minAwardLamports: 10n,
    maxEpochAwardLamports: 1_000_000n,
    budgetCapLamports: 2_000_000n });
  const state: ApiState = {
    snapshot: () => ({ status: "ok", serverTime: new Date().toISOString(), currentSlot: "50", round: null, multiplierBps: null }),
    vault: async () => ({ address: vault.toBase58(), nextSeedCommitment: "0".repeat(64), activeRoundId: null,
      vaultLamports: "0", shareSupply: "0", slot: "50" }),
  };
  const api = new EngineApi(store, state, [ORIGIN], null, referrals, null,
    { programId: program.toBase58(), genesisHash: DEVNET_GENESIS_HASH },
    { service: campaign, id: "pilot" });
  await api.listen("127.0.0.1", 0);
  const base = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
  const get = (path: string) => fetch(base + path, { headers: { Origin: ORIGIN } });
  const post = (path: string, body: unknown) => fetch(base + path, {
    method: "POST", headers: { Origin: ORIGIN, "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  const dashboard = async (wallet: Keypair) => {
    const query = new URLSearchParams({ wallet: wallet.publicKey.toBase58(), action: "dashboard" });
    const challenge = await (await get(`/api/referrals/challenge?${query}`)).json() as { nonce: string; message: string };
    return post("/api/referrals/dashboard", {
      wallet: wallet.publicKey.toBase58(), nonce: challenge.nonce, signature: signedMessage(wallet, challenge.message),
    });
  };
  try {
    assert.deepEqual(await (await get("/api/referrals/binding-capabilities")).json(), {
      version: 1, enabled: false, reason: "On-chain referral binding awaits a pinned program deployment.",
      programId: program.toBase58(), genesisHash: DEVNET_GENESIS_HASH,
    });
    assert.equal((await (await get("/api/referrals/status")).json()).rewardsEnabled, false);
    await campaign.recordFunding("pilot", fundingSignature);
    assert.equal((await (await get("/api/referrals/status")).json()).rewardsEnabled, false,
      "funding without a complete epoch cannot advertise rewards");
    // This test supplies a synthetic closed epoch to exercise authenticated API
    // isolation. Production epoch closure requires an independent complete index.
    store.db.prepare(`INSERT INTO referral_volume_epochs
      (campaign_id,epoch_index,start_slot,end_slot,evidence_digest,settled_bets,eligible_volume,collected_fees,earned_fees,pool_lamports,closed_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run("pilot", "0", "41", "50", "a".repeat(64), 1,
        "50000000", "1000000", "250000", "5000", Date.now());
    await campaign.setEnabled("pilot", true);
    assert.equal((await (await get("/api/referrals/status")).json()).rewardsEnabled, true);
    store.db.prepare(`INSERT INTO referral_volume_settlements
      (campaign_id,bet_address,owner,referrer,epoch_index,stake_lamports,payout_lamports,placement_slot,settlement_slot,
       placement_signature,placement_instruction_index,settlement_signature,settlement_instruction_index)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run("pilot", Keypair.generate().publicKey.toBase58(), invitee.publicKey.toBase58(),
        referrer.publicKey.toBase58(), "0", "50000000", "0", "43", "49", "6".repeat(88), 0, "7".repeat(88), 0);
    store.db.prepare(`INSERT INTO referral_volume_awards
      (campaign_id,epoch_index,owner,referrer,settled_volume_lamports,award_lamports,status)
      VALUES (?,?,?,?,?,?,'pending')`).run("pilot", "0", invitee.publicKey.toBase58(), referrer.publicKey.toBase58(),
        "50000000", "5000");
    const strangerView = await (await dashboard(stranger)).json();
    assert.deepEqual(strangerView.campaign.activity, {
      settledBets: 0, settledVolumeLamports: "0", pending: 0, approved: 0, rejected: 0, paid: 0, paidLamports: "0",
    });
    const response = await dashboard(referrer);
    assert.equal(response.status, 200);
    const raw = await response.text();
    const view = JSON.parse(raw);
    assert.deepEqual(view.campaign.activity, {
      settledBets: 1, settledVolumeLamports: "50000000", pending: 1, approved: 0, rejected: 0, paid: 0, paidLamports: "0",
    });
    assert.deepEqual(view.rewards, { status: "pilot-manual-review", claimableLamports: "0" });
    assert.equal(raw.includes(invitee.publicKey.toBase58()), false, "invitee identity stays private");
    assert.equal(raw.includes("6".repeat(88)), false, "placement signature stays private");
    const forgedQuery = new URLSearchParams({ wallet: referrer.publicKey.toBase58(), action: "dashboard" });
    const forgedChallenge = await (await get(`/api/referrals/challenge?${forgedQuery}`)).json() as
      { nonce: string; message: string };
    assert.equal((await post("/api/referrals/dashboard", {
      wallet: referrer.publicKey.toBase58(), nonce: forgedChallenge.nonce,
      signature: signedMessage(stranger, forgedChallenge.message),
    })).status, 401, "another wallet cannot read referrer activity");
    assert.equal((await get(`/api/referrals/dashboard?wallet=${referrer.publicKey.toBase58()}`)).status, 404);
    assert.equal((await post("/api/referrals/campaign/approve", { owner: invitee.publicKey.toBase58() })).status, 404);
    escrowActive = false;
    const paused = await (await dashboard(referrer)).json();
    assert.equal(paused.campaign, undefined);
    assert.equal(paused.campaignHistory.activity.settledVolumeLamports, "50000000",
      "signed historical activity remains visible during an on-chain escrow pause");
    escrowActive = true;
    await campaign.setEnabled("pilot", false);
    const disabled = await (await dashboard(referrer)).json();
    assert.equal(disabled.campaign, undefined);
    assert.deepEqual(disabled.rewards, { status: "not-enabled", claimableLamports: "0" });
    assert.deepEqual(disabled.campaignHistory.activity, {
      settledBets: 1, settledVolumeLamports: "50000000",
      pending: 1, approved: 0, rejected: 0, paid: 0, paidLamports: "0",
    }, "signed historical activity remains visible when the offer is paused");
  } finally {
    await api.close();
    store.close();
  }
});
