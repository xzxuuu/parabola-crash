import assert from "node:assert/strict";
import { createPrivateKey, randomBytes, sign } from "node:crypto";
import test from "node:test";
import { Keypair, PublicKey } from "@solana/web3.js";
import { DEVNET_GENESIS_HASH, MAINNET_GENESIS_HASH } from "../src/cluster.ts";
import {
  CampaignError, ReferralCampaignService, campaignIdHash, campaignPolicyHash,
  type CampaignPolicy, type CampaignProofVerifier, type VerifiedCampaignEscrow, type VerifiedCampaignFunding,
  type VerifiedCampaignPayout, type VerifiedEpochCompleteness, type VerifiedFeeCollection,
  type VerifiedSettledWager,
} from "../src/referral-campaign.ts";
import { ReferralService } from "../src/referrals.ts";
import { EngineStore } from "../src/store.ts";

const PRIVATE_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");
const ORIGIN = "http://localhost:3000";
const FUND_SIG = "2".repeat(88);
const FEE_SIG = "3".repeat(88);
const A_PLACE = "4".repeat(88);
const A_SETTLE = "5".repeat(88);
const B_PLACE = "6".repeat(88);
const B_SETTLE = "7".repeat(88);
const PAYOUT_SIG = "8".repeat(88);

function walletSignature(wallet: Keypair, message: string): string {
  const key = createPrivateKey({ key: Buffer.concat([PRIVATE_PREFIX, wallet.secretKey.subarray(0, 32)]),
    format: "der", type: "pkcs8" });
  return sign(null, Buffer.from(message), key).toString("base64");
}

function fixture(overrides: Partial<CampaignPolicy> = {}) {
  const store = new EngineStore(":memory:", randomBytes(32));
  const a = Keypair.generate();
  const b = Keypair.generate();
  const refA = Keypair.generate();
  const refB = Keypair.generate();
  const program = Keypair.generate().publicKey;
  const [vault] = PublicKey.findProgramAddressSync([Buffer.from("vault")], program);
  const [treasury] = PublicKey.findProgramAddressSync(
    [Buffer.from("referral_escrow"), campaignIdHash("devnet-volume")], program);
  const feeRecipient = Keypair.generate().publicKey;
  const refs = new ReferralService(store, { getSlot: async () => 100, getParsedTransaction: async () => null },
    program, vault, "devnet");
  const policy: CampaignPolicy = {
    id: "devnet-volume", network: "devnet", playerProgramId: program.toBase58(),
    houseVaultAddress: vault.toBase58(), promotionTreasuryAddress: treasury.toBase58(),
    promotionFunderAddress: feeRecipient.toBase58(), startsAtSlot: 101n, epochLengthSlots: 20n,
    volumeCommissionBps: 1, feeAllocationBps: 2000,
    perPlayerCapLamports: 150_000n, minAwardLamports: 10n,
    maxEpochAwardLamports: 300_000n, budgetCapLamports: 1_000_000n,
    ...overrides,
  };
  const roundId = 1n;
  const roundBytes = Buffer.alloc(8);
  roundBytes.writeBigUInt64LE(roundId);
  const [round] = PublicKey.findProgramAddressSync([Buffer.from("round"), roundBytes], program);
  const [aBet] = PublicKey.findProgramAddressSync([Buffer.from("play_bet"), round.toBuffer(), a.publicKey.toBuffer()], program);
  const [bBet] = PublicKey.findProgramAddressSync([Buffer.from("play_bet"), round.toBuffer(), b.publicKey.toBuffer()], program);
  const wagers: VerifiedSettledWager[] = [
    { network: "devnet", programId: policy.playerProgramId, betKind: "play", betAddress: aBet.toBase58(),
      roundAddress: round.toBase58(), roundId, owner: a.publicKey.toBase58(), stakeLamports: 1_000_000_000n,
      payoutLamports: 1_300_000_000n, placementSignature: A_PLACE, placementInstructionIndex: 0,
      placementSlot: 102n, settlementSignature: A_SETTLE, settlementInstructionIndex: 0, settlementSlot: 110n },
    { network: "devnet", programId: policy.playerProgramId, betKind: "play", betAddress: bBet.toBase58(),
      roundAddress: round.toBase58(), roundId, owner: b.publicKey.toBase58(), stakeLamports: 1_000_000_000n,
      payoutLamports: 0n, placementSignature: B_PLACE, placementInstructionIndex: 0,
      placementSlot: 103n, settlementSignature: B_SETTLE, settlementInstructionIndex: 1, settlementSlot: 111n },
  ];
  const funding: VerifiedCampaignFunding = {
    signature: FUND_SIG, instructionIndex: 0, network: "devnet",
    source: policy.promotionFunderAddress, destination: policy.promotionTreasuryAddress,
    amountLamports: 1_000_000n, slot: 101n,
  };
  const fee: VerifiedFeeCollection = {
    signature: FEE_SIG, instructionIndex: 0, network: "devnet", programId: policy.playerProgramId,
    vaultAddress: policy.houseVaultAddress, feeRecipientAddress: policy.promotionFunderAddress,
    amountLamports: 5_000_000n, slot: 115n,
  };
  const payout: VerifiedCampaignPayout = {
    signature: PAYOUT_SIG, instructionIndex: 0, network: "devnet",
    source: policy.promotionTreasuryAddress, destination: refA.publicKey.toBase58(),
    amountLamports: 100_000n, awardReference: policy.id + ":0:" + a.publicKey.toBase58(),
  };
  let complete: VerifiedEpochCompleteness | null = null;
  const escrowState: VerifiedCampaignEscrow = {
    network: "devnet", programId: policy.playerProgramId,
    address: policy.promotionTreasuryAddress, campaignIdHash: campaignIdHash(policy.id).toString("hex"),
    policyHash: campaignPolicyHash(policy).toString("hex"), active: true, nextEpochIndex: 1n,
    totalFundedLamports: 1_000_000n, availableLamports: 1_000_000n, reservedLamports: 0n,
    totalPaidLamports: 0n, totalWithdrawnLamports: 0n, protocolFeeBps: 50, observedSlot: 130n,
  };
  const proof: CampaignProofVerifier = {
    verifySettledWager: async (place, settle) => wagers.find((wager) =>
      wager.placementSignature === place && wager.settlementSignature === settle) ?? null,
    verifyReferralBinding: async (owner) => {
      const binding = store.db.prepare("SELECT referrer,registered_at_slot FROM referral_bindings WHERE wallet = ?")
        .get(owner) as { referrer: string; registered_at_slot: string } | undefined;
      return binding ? { network: "devnet", programId: policy.playerProgramId, owner,
        referrer: binding.referrer, boundSlot: BigInt(binding.registered_at_slot) } : null;
    },
    verifyCampaignEscrow: async () => escrowState,
    verifyPublishedEpoch: async () => ({ network: "devnet", programId: policy.playerProgramId,
      campaignId: policy.id, epochIndex: 0n, endSlot: 120n,
      evidenceDigest: "a".repeat(64), poolLamports: 200_000n, approvedLamports: 0n }),
    verifyApprovedAward: async (epochIndex, owner) => ({ network: "devnet", programId: policy.playerProgramId,
      campaignId: policy.id, epochIndex, owner,
      referrer: owner === a.publicKey.toBase58() ? refA.publicKey.toBase58() : refB.publicKey.toBase58(),
      settledVolumeLamports: 1_000_000_000n, amountLamports: 100_000n, claimed: false }),
    verifyFeeCollection: async (signature) => signature === fee.signature ? fee : null,
    verifyEpochComplete: async () => complete,
    verifyCampaignFunding: async (signature) => signature === funding.signature ? funding : null,
    verifyCampaignPayout: async (signature) => signature === payout.signature ? payout : null,
  };
  const service = new ReferralCampaignService(store, proof, "https://api.devnet.solana.com", DEVNET_GENESIS_HASH);
  service.createCampaign(policy);
  const register = async (owner: Keypair, referrer: Keypair) => {
    const challenge = refs.createChallenge(owner.publicKey.toBase58(), "register", referrer.publicKey.toBase58(), ORIGIN);
    await refs.register({ wallet: owner.publicKey.toBase58(), referrer: referrer.publicKey.toBase58(),
      nonce: challenge.nonce, signature: walletSignature(owner, challenge.message) }, ORIGIN);
  };
  const allowComplete = (betAddresses = [aBet.toBase58(), bBet.toBase58()],
    feeCollectionKeys?: string[], epochIndex = 0n) => {
    const startSlot = policy.startsAtSlot + epochIndex * policy.epochLengthSlots;
    const endSlot = startSlot + policy.epochLengthSlots - 1n;
    complete = {
      network: "devnet", programId: policy.playerProgramId, startSlot, endSlot,
      finalizedThroughSlot: endSlot + 1n, betAddresses,
      feeCollectionKeys: feeCollectionKeys ?? (store.db.prepare(
        "SELECT signature,instruction_index,slot FROM referral_volume_fee_collections WHERE campaign_id = ?")
        .all(policy.id) as Array<{ signature: string; instruction_index: number; slot: string }>)
        .filter((row) => BigInt(row.slot) >= startSlot && BigInt(row.slot) <= endSlot)
        .map((row) => row.signature + ":" + row.instruction_index),
      settlementProofs: (store.db.prepare("SELECT bet_address,placement_signature,settlement_signature " +
        "FROM referral_volume_settlements WHERE campaign_id = ? AND epoch_index = ?")
        .all(policy.id, epochIndex.toString()) as Array<{
          bet_address: string; placement_signature: string; settlement_signature: string;
        }>).map((row) => ({ placementSignature: row.placement_signature,
        settlementSignature: row.settlement_signature, betAddress: row.bet_address })),
      evidenceDigest: "a".repeat(64),
    };
  };
  return { store, service, proof, policy, refs, a, b, refA, refB, wagers, funding, fee, payout,
    escrowState, register, allowComplete };
}

test("volume campaign is Devnet/localnet only, separate from house vault, and cannot reuse legacy deposit terms", async () => {
  const f = fixture();
  try {
    assert.throws(() => new ReferralCampaignService(f.store, {} as CampaignProofVerifier,
      "https://api.mainnet-beta.solana.com", MAINNET_GENESIS_HASH), /Mainnet|restricted/);
    assert.throws(() => f.service.createCampaign({ ...f.policy, id: "unsafe",
      promotionTreasuryAddress: f.policy.houseVaultAddress }), /separate/);
    assert.equal("minimumFirstDepositLamports" in f.service.getPolicy(f.policy.id), false);
    assert.equal("recordFirstDeposit" in f.service, false);
    assert.throws(() => f.service.createCampaign({ ...f.policy, epochLengthSlots: 2001n }),
      /full replay limit of 2000 slots/);
    assert.equal(await f.service.publicOffer(f.policy.id), null);
  } finally { f.store.close(); }
});

test("campaign ID V1 and earned-fee policy V2 hashes have fixed vectors", () => {
  const program = new PublicKey("11111111111111111111111111111111");
  const id = "local-volume";
  const [vault] = PublicKey.findProgramAddressSync([Buffer.from("vault")], program);
  const [escrow] = PublicKey.findProgramAddressSync(
    [Buffer.from("referral_escrow"), campaignIdHash(id)], program);
  const policy: CampaignPolicy = {
    id, network: "localnet", playerProgramId: program.toBase58(),
    houseVaultAddress: vault.toBase58(), promotionTreasuryAddress: escrow.toBase58(),
    promotionFunderAddress: "SysvarRent111111111111111111111111111111111",
    startsAtSlot: 101n, epochLengthSlots: 20n, volumeCommissionBps: 1,
    feeAllocationBps: 2000, perPlayerCapLamports: 1_000_000n,
    minAwardLamports: 1_000n, maxEpochAwardLamports: 1_000_000n,
    budgetCapLamports: 2_000_000n,
  };
  assert.equal(campaignIdHash(id).toString("hex"),
    "e219e7678a2145e01cb0d0aa350c78fad0ba13b385e60b6803b0ea7623108169");
  assert.equal(escrow.toBase58(), "F9nu9bBLLBwrKp8mPcByGWqRTQyb2domXULKTRRozTzN");
  assert.equal(campaignPolicyHash(policy).toString("hex"),
    "54d1f2b3c8bab5a6a5c933888490f91d9a3a3260afe8aca4536711045d841c5a");
  assert.notEqual(campaignPolicyHash({ ...policy, minAwardLamports: 1_001n }).toString("hex"),
    campaignPolicyHash(policy).toString("hex"));
});

test("finalized settled volume includes winners and losers; no epoch awards without complete index and collected fees", async () => {
  const f = fixture();
  try {
    await f.register(f.a, f.refA);
    await f.register(f.b, f.refB);
    await f.service.recordFunding(f.policy.id, FUND_SIG);
    await f.service.recordSettlement(f.policy.id, A_PLACE, A_SETTLE);
    await f.service.recordSettlement(f.policy.id, B_PLACE, B_SETTLE);
    assert.equal((await f.service.recordSettlement(f.policy.id, A_PLACE, A_SETTLE))?.stakeLamports, 1_000_000_000n);
    await assert.rejects(f.service.closeEpoch(f.policy.id, 0n), /complete finalized epoch index proof is unavailable/);
    await assert.rejects(f.service.setEnabled(f.policy.id, true), /complete finalized epoch proof/);
    f.allowComplete();
    const noFees = await f.service.closeEpoch(f.policy.id, 0n);
    assert.deepEqual(noFees, {
      settledBets: 2, eligibleVolumeLamports: 2_000_000_000n,
      collectedFeesLamports: 0n, earnedFeesLamports: 5_000_000n,
      poolLamports: 0n, awardedLamports: 0n,
    });
    assert.equal(f.service.getAward(f.policy.id, 0n, f.a.publicKey.toBase58()), null);
    assert.equal(f.service.getAward(f.policy.id, 0n, f.b.publicKey.toBase58()), null);
  } finally { f.store.close(); }
});

test("complete epoch allocates collected-fee-capped pool pro rata by all settled volume, including a winning player", async () => {
  const f = fixture();
  try {
    await f.register(f.a, f.refA);
    await f.register(f.b, f.refB);
    await f.service.recordFunding(f.policy.id, FUND_SIG);
    await f.service.recordFeeCollection(f.policy.id, FEE_SIG);
    await f.service.recordFeeCollection(f.policy.id, FEE_SIG);
    await f.service.recordSettlement(f.policy.id, A_PLACE, A_SETTLE);
    await f.service.recordSettlement(f.policy.id, B_PLACE, B_SETTLE);
    f.allowComplete();
    const closed = await f.service.closeEpoch(f.policy.id, 0n);
    assert.deepEqual(closed, {
      settledBets: 2, eligibleVolumeLamports: 2_000_000_000n,
      collectedFeesLamports: 5_000_000n, earnedFeesLamports: 5_000_000n,
      poolLamports: 200_000n, awardedLamports: 200_000n,
    });
    assert.equal(f.service.getAward(f.policy.id, 0n, f.a.publicKey.toBase58())?.awardLamports, 100_000n);
    assert.equal(f.service.getAward(f.policy.id, 0n, f.b.publicKey.toBase58())?.awardLamports, 100_000n);
    assert.equal(f.service.getAward(f.policy.id, 0n, f.a.publicKey.toBase58())?.status, "pending");
    const onchainAward = f.proof.verifyApprovedAward;
    f.proof.verifyApprovedAward = async () => null;
    await f.service.reviewAward(f.policy.id, 0n, f.a.publicKey.toBase58(), "review", "reviewer");
    f.proof.verifyApprovedAward = onchainAward;
    assert.equal((await f.service.recordSettlement(f.policy.id, A_PLACE, A_SETTLE))?.stakeLamports,
      1_000_000_000n, "finalized receipt replay remains idempotent after epoch closure");
    assert.deepEqual(f.service.budget(f.policy.id), {
      fundedLamports: 1_000_000n, reservedLamports: 200_000n,
      paidLamports: 0n, availableLamports: 800_000n,
    });
    await f.service.setEnabled(f.policy.id, true);
    assert.equal((await f.service.publicOffer(f.policy.id))?.proofCoverage, "complete-finalized-epoch-index");
    f.escrowState.nextEpochIndex = 2n;
    assert.equal(await f.service.publicOffer(f.policy.id), null,
      "an on-chain epoch ahead of local replay halts the offer");
    f.escrowState.nextEpochIndex = 1n;
    const published = f.proof.verifyPublishedEpoch;
    f.proof.verifyPublishedEpoch = async (index) => ({ ...(await published(index))!, evidenceDigest: "b".repeat(64) });
    assert.equal(await f.service.publicOffer(f.policy.id), null,
      "latest on-chain digest must match the replayed epoch");
    f.proof.verifyPublishedEpoch = async (index) => ({ ...(await published(index))!, poolLamports: 1n });
    assert.equal(await f.service.publicOffer(f.policy.id), null,
      "latest on-chain pool must match the replayed epoch");
    f.proof.verifyPublishedEpoch = published;
    f.escrowState.observedSlot = 161n;
    assert.equal(await f.service.publicOffer(f.policy.id), null,
      "an index lagging more than two epochs cannot advertise new rewards");
    f.escrowState.observedSlot = 130n;
    assert.deepEqual(await f.service.referrerActivity(f.policy.id, f.refA.publicKey.toBase58()), {
      settledBets: 1, settledVolumeLamports: "1000000000",
      pending: 0, approved: 1, rejected: 0, paid: 0, paidLamports: "0",
    });
    f.escrowState.active = false;
    assert.equal(await f.service.publicOffer(f.policy.id), null);
    assert.equal((await f.service.referrerActivity(f.policy.id, f.refA.publicKey.toBase58())).approved, 1,
      "reviewed history remains visible during an escrow pause");
    f.escrowState.active = true;
    await assert.rejects(f.service.reviewAward(f.policy.id, 0n, f.a.publicKey.toBase58(), "reject", "reviewer"),
      /reserved on-chain award/);
    assert.equal((await f.service.reviewAward(f.policy.id, 0n, f.a.publicKey.toBase58(), "approve", "reviewer")).status, "approved");
    assert.equal((await f.service.recordPayout(f.policy.id, 0n, f.a.publicKey.toBase58(), PAYOUT_SIG)).status, "paid");
    assert.equal((await f.service.recordPayout(f.policy.id, 0n, f.a.publicKey.toBase58(), PAYOUT_SIG)).status, "paid");
    assert.deepEqual(f.service.budget(f.policy.id), {
      fundedLamports: 1_000_000n, reservedLamports: 100_000n,
      paidLamports: 100_000n, availableLamports: 800_000n,
    });
    await assert.rejects(f.service.closeEpoch(f.policy.id, 0n), /already closed/);
  } finally { f.store.close(); }
});

test("rejecting one epoch does not suppress a later candidate or its fresh review", async () => {
  const f = fixture();
  try {
    const owner = f.a.publicKey.toBase58();
    await f.register(f.a, f.refA);
    await f.register(f.b, f.refB);
    await f.service.recordFunding(f.policy.id, FUND_SIG);
    await f.service.recordFeeCollection(f.policy.id, FEE_SIG);
    await f.service.recordSettlement(f.policy.id, A_PLACE, A_SETTLE);
    await f.service.recordSettlement(f.policy.id, B_PLACE, B_SETTLE);
    f.allowComplete();
    await f.service.closeEpoch(f.policy.id, 0n);
    f.proof.verifyApprovedAward = async () => null;
    assert.equal((await f.service.reviewAward(f.policy.id, 0n, owner, "reject", "reviewer")).status,
      "rejected");

    const roundId = 2n;
    const roundBytes = Buffer.alloc(8);
    roundBytes.writeBigUInt64LE(roundId);
    const program = new PublicKey(f.policy.playerProgramId);
    const [round] = PublicKey.findProgramAddressSync([Buffer.from("round"), roundBytes], program);
    const [bet] = PublicKey.findProgramAddressSync(
      [Buffer.from("play_bet"), round.toBuffer(), f.a.publicKey.toBuffer()], program);
    const place = "9".repeat(88);
    const settle = "A".repeat(88);
    const feeSignature = "B".repeat(88);
    f.wagers.push({ ...f.wagers[0], roundId, roundAddress: round.toBase58(),
      betAddress: bet.toBase58(), payoutLamports: 0n, placementSignature: place,
      settlementSignature: settle, placementSlot: 122n, settlementSlot: 130n });
    const originalFeeProof = f.proof.verifyFeeCollection;
    f.proof.verifyFeeCollection = async (signature) => signature === feeSignature
      ? { ...f.fee, signature, slot: 131n } : originalFeeProof(signature);
    await f.service.recordSettlement(f.policy.id, place, settle);
    await f.service.recordFeeCollection(f.policy.id, feeSignature);
    f.allowComplete([bet.toBase58()], undefined, 1n);
    const epoch = await f.service.closeEpoch(f.policy.id, 1n);
    assert.equal(epoch.earnedFeesLamports, 5_000_000n);
    assert.equal(epoch.awardedLamports, 100_000n);
    const candidate = f.service.getAward(f.policy.id, 1n, owner);
    assert.equal(candidate?.status, "pending");
    assert.equal(candidate?.awardLamports, 100_000n);
    const beforeReview = f.store.db.prepare("SELECT reviewer,reviewed_at FROM referral_volume_awards " +
      "WHERE campaign_id = ? AND epoch_index = '1' AND owner = ?")
      .get(f.policy.id, owner) as { reviewer: string | null; reviewed_at: number | null };
    assert.equal(beforeReview.reviewer, null, "prior rejection does not carry review to a new epoch");
    assert.equal(beforeReview.reviewed_at, null);
    assert.equal((await f.service.reviewAward(f.policy.id, 1n, owner, "review", "reviewer")).status,
      "pending");
    const afterReview = f.store.db.prepare("SELECT reviewer,reviewed_at FROM referral_volume_awards " +
      "WHERE campaign_id = ? AND epoch_index = '1' AND owner = ?")
      .get(f.policy.id, owner) as { reviewer: string | null; reviewed_at: number | null };
    assert.equal(afterReview.reviewer, "reviewer");
    assert.ok(afterReview.reviewed_at && afterReview.reviewed_at > 0);
    assert.equal(f.service.getAward(f.policy.id, 0n, owner)?.status, "rejected");
  } finally { f.store.close(); }
});

test("a timed collection of older fees cannot exceed fees earned by this epoch's losses", async () => {
  const f = fixture();
  try {
    await f.register(f.a, f.refA);
    await f.register(f.b, f.refB);
    f.escrowState.protocolFeeBps = 1;
    await f.service.recordFunding(f.policy.id, FUND_SIG);
    await f.service.recordFeeCollection(f.policy.id, FEE_SIG);
    await f.service.recordSettlement(f.policy.id, A_PLACE, A_SETTLE);
    await f.service.recordSettlement(f.policy.id, B_PLACE, B_SETTLE);
    f.allowComplete();
    const closed = await f.service.closeEpoch(f.policy.id, 0n);
    assert.equal(closed.collectedFeesLamports, 5_000_000n);
    assert.equal(closed.earnedFeesLamports, 100_000n);
    assert.equal(closed.poolLamports, 20_000n);
    assert.equal(closed.awardedLamports, 20_000n);
    const row = f.store.db.prepare("SELECT earned_fees FROM referral_volume_epochs WHERE campaign_id = ? AND epoch_index = '0'")
      .get(f.policy.id) as { earned_fees: string };
    assert.equal(row.earned_fees, "100000");
    f.store.db.prepare("UPDATE referral_volume_epochs SET earned_fees = '0' WHERE campaign_id = ?")
      .run(f.policy.id);
    await assert.rejects(f.service.setEnabled(f.policy.id, true), /exceeds earned protocol fees/);
    await assert.rejects(f.service.reviewAward(f.policy.id, 0n, f.a.publicKey.toBase58(),
      "review", "reviewer"), /review candidate does not reconcile/);
  } finally { f.store.close(); }
});

test("binding must precede bet placement, completeness set must reconcile, and late promotion funding cannot backdate", async () => {
  const f = fixture();
  try {
    await f.register(f.a, f.refA);
    f.wagers[0].placementSlot = 100n;
    assert.equal((await f.service.recordSettlement(f.policy.id, A_PLACE, A_SETTLE))?.referrer, null,
      "pre-campaign placement is indexed but not eligible");
    f.wagers[0].placementSlot = 102n;
    f.allowComplete();
    await assert.rejects(f.service.closeEpoch(f.policy.id, 0n), /does not reconcile/,
      "missing losing receipt makes a complete epoch impossible");
    await f.service.recordSettlement(f.policy.id, B_PLACE, B_SETTLE);
    f.funding.slot = 121n;
    await f.service.recordFunding(f.policy.id, FUND_SIG);
    await f.service.recordFeeCollection(f.policy.id, FEE_SIG);
    f.allowComplete();
    const result = await f.service.closeEpoch(f.policy.id, 0n);
    assert.equal(result.awardedLamports, 0n, "later promotion funding cannot create past-epoch liability");
  } finally { f.store.close(); }
});

test("reviewed pending award can be submitted and only becomes approved after finalized chain proof", async () => {
  const f = fixture();
  try {
    await f.register(f.a, f.refA);
    await f.register(f.b, f.refB);
    await f.service.recordFunding(f.policy.id, FUND_SIG);
    await f.service.recordFeeCollection(f.policy.id, FEE_SIG);
    await f.service.recordSettlement(f.policy.id, A_PLACE, A_SETTLE);
    await f.service.recordSettlement(f.policy.id, B_PLACE, B_SETTLE);
    f.allowComplete();
    await f.service.closeEpoch(f.policy.id, 0n);
    const onchainAward = f.proof.verifyApprovedAward;
    f.proof.verifyApprovedAward = async () => null;
    const owner = f.a.publicKey.toBase58();
    await assert.rejects(f.service.reviewAward(f.policy.id, 0n, owner, "approve", "reviewer"),
      /matching prior independent review/);
    const complete = f.proof.verifyEpochComplete;
    f.proof.verifyEpochComplete = async () => null;
    await assert.rejects(f.service.reviewAward(f.policy.id, 0n, owner, "review", "reviewer"),
      /independent finalized epoch review proof/);
    f.proof.verifyEpochComplete = complete;
    f.wagers[0].stakeLamports += 1n;
    await assert.rejects(f.service.reviewAward(f.policy.id, 0n, owner, "review", "reviewer"),
      /review settlement differs/);
    f.wagers[0].stakeLamports -= 1n;
    const reviewed = await f.service.reviewAward(f.policy.id, 0n, owner, "review", "reviewer");
    assert.equal(reviewed.status, "pending");
    const reviewRow = f.store.db.prepare("SELECT reviewer,reviewed_at FROM referral_volume_awards " +
      "WHERE campaign_id = ? AND epoch_index = '0' AND owner = ?")
      .get(f.policy.id, owner) as { reviewer: string; reviewed_at: number };
    assert.equal(reviewRow.reviewer, "reviewer");
    assert.ok(Number.isSafeInteger(reviewRow.reviewed_at) && reviewRow.reviewed_at > 0);
    assert.equal((await f.service.referrerActivity(f.policy.id, f.refA.publicKey.toBase58())).pending, 1);
    await assert.rejects(f.service.reviewAward(f.policy.id, 0n, owner, "approve", "reviewer"),
      /on-chain reserved award/);
    f.proof.verifyApprovedAward = onchainAward;
    assert.equal((await f.service.referrerActivity(f.policy.id, f.refA.publicKey.toBase58())).approved, 1);
    assert.equal((await f.service.reviewAward(f.policy.id, 0n, owner, "approve", "reviewer")).status, "approved");
  } finally { f.store.close(); }
});

test("off-chain invite registration alone cannot make a wager payable", async () => {
  const f = fixture();
  try {
    await f.register(f.a, f.refA);
    f.store.db.prepare("UPDATE referral_bindings SET registered_at_slot = '101' WHERE wallet = ?")
      .run(f.a.publicKey.toBase58());
    // Simulate a finalized on-chain binding that was created after placement.
    const service = new ReferralCampaignService(f.store, {
      verifySettledWager: async (place, settle) => f.wagers.find((wager) =>
        wager.placementSignature === place && wager.settlementSignature === settle) ?? null,
      verifyReferralBinding: async (owner) => ({ network: "devnet", programId: f.policy.playerProgramId,
        owner, referrer: f.refA.publicKey.toBase58(), boundSlot: 103n }),
      verifyCampaignEscrow: async () => null,
      verifyPublishedEpoch: async () => null,
      verifyApprovedAward: async () => null,
      verifyFeeCollection: async () => null,
      verifyEpochComplete: async () => null,
      verifyCampaignFunding: async () => null,
      verifyCampaignPayout: async () => null,
    }, "https://api.devnet.solana.com", DEVNET_GENESIS_HASH);
    assert.equal((await service.recordSettlement(f.policy.id, A_PLACE, A_SETTLE))?.referrer, null);
  } finally { f.store.close(); }
});

test("epoch and per-player caps leave unallocated dust in the promotion treasury", async () => {
  const f = fixture({ perPlayerCapLamports: 40_000n, maxEpochAwardLamports: 100_000n });
  try {
    await f.register(f.a, f.refA);
    await f.register(f.b, f.refB);
    await f.service.recordFunding(f.policy.id, FUND_SIG);
    await f.service.recordFeeCollection(f.policy.id, FEE_SIG);
    await f.service.recordSettlement(f.policy.id, A_PLACE, A_SETTLE);
    await f.service.recordSettlement(f.policy.id, B_PLACE, B_SETTLE);
    f.allowComplete();
    const epoch = await f.service.closeEpoch(f.policy.id, 0n);
    assert.equal(epoch.poolLamports, 100_000n);
    assert.equal(epoch.awardedLamports, 80_000n);
    assert.equal(f.service.getAward(f.policy.id, 0n, f.a.publicKey.toBase58())?.awardLamports, 40_000n);
    assert.equal(f.service.getAward(f.policy.id, 0n, f.b.publicKey.toBase58())?.awardLamports, 40_000n);
    assert.equal(f.service.budget(f.policy.id).availableLamports, 920_000n);
  } finally { f.store.close(); }
});

test("paused surplus withdrawal cannot be re-promised after escrow resumes", async () => {
  const f = fixture();
  try {
    await f.register(f.a, f.refA);
    await f.register(f.b, f.refB);
    await f.service.recordFunding(f.policy.id, FUND_SIG);
    await f.service.recordFeeCollection(f.policy.id, FEE_SIG);
    await f.service.recordSettlement(f.policy.id, A_PLACE, A_SETTLE);
    await f.service.recordSettlement(f.policy.id, B_PLACE, B_SETTLE);
    f.escrowState.active = false;
    f.escrowState.totalWithdrawnLamports = 900_000n;
    f.escrowState.availableLamports = 100_000n;
    f.escrowState.active = true;
    f.allowComplete();
    const closed = await f.service.closeEpoch(f.policy.id, 0n);
    assert.equal(closed.poolLamports, 100_000n,
      "historical funding receipts cannot override finalized escrow availability");
    assert.equal(closed.awardedLamports, 100_000n);
    assert.equal(f.service.getAward(f.policy.id, 0n, f.a.publicKey.toBase58())?.awardLamports, 50_000n);
    assert.equal(f.service.budget(f.policy.id).availableLamports, 900_000n,
      "local budget remains a historical ledger and is not the secured offer balance");
  } finally { f.store.close(); }
});

test("later re-funding cannot backdate surplus withdrawn before an epoch ended", async () => {
  const f = fixture({ budgetCapLamports: 2_000_000n, maxEpochAwardLamports: 1_000_000n,
    perPlayerCapLamports: 1_000_000n, volumeCommissionBps: 5 });
  try {
    await f.register(f.a, f.refA);
    await f.register(f.b, f.refB);
    await f.service.recordFunding(f.policy.id, FUND_SIG);
    await f.service.recordFeeCollection(f.policy.id, FEE_SIG);
    await f.service.recordSettlement(f.policy.id, A_PLACE, A_SETTLE);
    await f.service.recordSettlement(f.policy.id, B_PLACE, B_SETTLE);
    f.escrowState.totalWithdrawnLamports = 900_000n;
    f.escrowState.availableLamports = 100_000n;
    const laterSignature = "9".repeat(88);
    f.proof.verifyCampaignFunding = async (signature) => signature === laterSignature ? {
      ...f.funding, signature, amountLamports: 900_000n, slot: 121n,
    } : signature === FUND_SIG ? f.funding : null;
    await f.service.recordFunding(f.policy.id, laterSignature);
    f.escrowState.totalFundedLamports = 1_900_000n;
    f.escrowState.availableLamports = 1_000_000n;
    f.allowComplete();
    const closed = await f.service.closeEpoch(f.policy.id, 0n);
    assert.equal(closed.poolLamports, 100_000n,
      "after-end replenishment cannot make withdrawn SOL eligible retroactively");
  } finally { f.store.close(); }
});

test("epoch closure requires every finalized fee receipt and chronological order", async () => {
  const f = fixture();
  try {
    await f.register(f.a, f.refA);
    await f.service.recordFunding(f.policy.id, FUND_SIG);
    await f.service.recordFeeCollection(f.policy.id, FEE_SIG);
    await f.service.recordSettlement(f.policy.id, A_PLACE, A_SETTLE);
    await f.service.recordSettlement(f.policy.id, B_PLACE, B_SETTLE);
    f.allowComplete(undefined, []);
    await assert.rejects(f.service.closeEpoch(f.policy.id, 0n), /fee collection ledger/,
      "a coverage proof cannot omit an observed protocol fee collection");
    f.allowComplete([], [], 1n);
    await assert.rejects(f.service.closeEpoch(f.policy.id, 1n), /epochs must close in order/,
      "later reservations must not consume funding assigned to an earlier epoch");
    f.allowComplete();
    assert.equal((await f.service.closeEpoch(f.policy.id, 0n)).collectedFeesLamports, 5_000_000n);
  } finally { f.store.close(); }
});

test("wrong proof, network, repeated bet, and payout source are rejected", async () => {
  const f = fixture();
  try {
    await assert.rejects(f.service.recordSettlement(f.policy.id, A_PLACE, "9".repeat(88)), /not finalized-chain verified/);
    f.wagers[0].programId = Keypair.generate().publicKey.toBase58();
    await assert.rejects(f.service.recordSettlement(f.policy.id, A_PLACE, A_SETTLE), /program or network mismatch/);
    f.wagers[0].programId = f.policy.playerProgramId;
    await f.service.recordSettlement(f.policy.id, A_PLACE, A_SETTLE);
    f.wagers[0].settlementSignature = "9".repeat(88);
    await assert.rejects(f.service.recordSettlement(f.policy.id, A_PLACE, f.wagers[0].settlementSignature),
      /conflicts with recorded proof/);
    f.fee.feeRecipientAddress = f.policy.houseVaultAddress;
    await assert.rejects(f.service.recordFeeCollection(f.policy.id, FEE_SIG), /does not match campaign/);
    f.fee.feeRecipientAddress = f.policy.promotionFunderAddress;
    f.funding.destination = f.policy.houseVaultAddress;
    await assert.rejects(f.service.recordFunding(f.policy.id, FUND_SIG), /destination, or network mismatch/);
    f.funding.destination = f.policy.promotionTreasuryAddress;
    f.funding.amountLamports = 1_000_001n;
    await assert.rejects(f.service.recordFunding(f.policy.id, FUND_SIG), /campaign budget cap exceeded/);
  } finally { f.store.close(); }
});

test("bundled fee receipts and award claims share signatures without losing individual accounting", async () => {
  const f = fixture();
  try {
    f.proof.verifyFeeCollections = async (signature) => signature === FEE_SIG ? [
      { ...f.fee, instructionIndex: 0, amountLamports: 2_500_000n },
      { ...f.fee, instructionIndex: 1, amountLamports: 2_500_000n },
    ] : [];
    assert.equal(await f.service.recordFeeCollection(f.policy.id, FEE_SIG), 5_000_000n);
    assert.equal(await f.service.recordFeeCollection(f.policy.id, FEE_SIG), 5_000_000n);
    assert.deepEqual((f.store.db.prepare("SELECT instruction_index FROM referral_volume_fee_collections ORDER BY instruction_index")
      .all() as Array<{ instruction_index: number }>).map((row) => row.instruction_index), [0, 1]);
    await f.register(f.a, f.refA);
    await f.register(f.b, f.refB);
    await f.service.recordFunding(f.policy.id, FUND_SIG);
    await f.service.recordSettlement(f.policy.id, A_PLACE, A_SETTLE);
    await f.service.recordSettlement(f.policy.id, B_PLACE, B_SETTLE);
    f.allowComplete();
    await f.service.closeEpoch(f.policy.id, 0n);
    const onchainAward = f.proof.verifyApprovedAward;
    f.proof.verifyApprovedAward = async () => null;
    await f.service.reviewAward(f.policy.id, 0n, f.a.publicKey.toBase58(), "review", "operator");
    await f.service.reviewAward(f.policy.id, 0n, f.b.publicKey.toBase58(), "review", "operator");
    f.proof.verifyApprovedAward = onchainAward;
    await f.service.reviewAward(f.policy.id, 0n, f.a.publicKey.toBase58(), "approve", "operator");
    await f.service.reviewAward(f.policy.id, 0n, f.b.publicKey.toBase58(), "approve", "operator");
    f.proof.verifyCampaignPayouts = async (signature) => signature === PAYOUT_SIG ? [
      { ...f.payout, instructionIndex: 1 },
      { ...f.payout, instructionIndex: 2, destination: f.refB.publicKey.toBase58(),
        awardReference: f.policy.id + ":0:" + f.b.publicKey.toBase58() },
    ] : [];
    assert.equal((await f.service.recordPayout(f.policy.id, 0n, f.a.publicKey.toBase58(), PAYOUT_SIG)).status, "paid");
    assert.equal((await f.service.recordPayout(f.policy.id, 0n, f.b.publicKey.toBase58(), PAYOUT_SIG)).status, "paid");
    assert.deepEqual((f.store.db.prepare("SELECT payout_instruction_index FROM referral_volume_awards " +
      "WHERE payout_signature = ? ORDER BY payout_instruction_index").all(PAYOUT_SIG) as
      Array<{ payout_instruction_index: number }>).map((row) => row.payout_instruction_index), [1, 2]);
  } finally { f.store.close(); }
});

test("legacy payout-signature uniqueness migrates to an instruction receipt key", () => {
  const store = new EngineStore(":memory:", randomBytes(32));
  try {
    store.db.exec("CREATE TABLE referral_volume_awards (" +
      "campaign_id TEXT NOT NULL, epoch_index TEXT NOT NULL, owner TEXT NOT NULL, referrer TEXT NOT NULL, " +
      "settled_volume_lamports TEXT NOT NULL, award_lamports TEXT NOT NULL, " +
      "status TEXT NOT NULL CHECK(status IN ('pending','approved','rejected','paid')), " +
      "reviewer TEXT, reviewed_at INTEGER, payout_signature TEXT UNIQUE, " +
      "payout_instruction_index INTEGER, paid_at INTEGER, PRIMARY KEY(campaign_id,epoch_index,owner));");
    new ReferralCampaignService(store, {} as CampaignProofVerifier,
      "https://api.devnet.solana.com", DEVNET_GENESIS_HASH);
    const insert = store.db.prepare("INSERT INTO referral_volume_awards VALUES (" +
      "'test','0',?,'ref','100','10','paid',NULL,NULL,?, ?, 1)");
    insert.run("owner-a", PAYOUT_SIG, 0);
    insert.run("owner-b", PAYOUT_SIG, 1);
    assert.throws(() => insert.run("owner-c", PAYOUT_SIG, 1), /UNIQUE constraint failed/);
  } finally { store.close(); }
});

test("a legacy closed epoch migrates conservatively and cannot advertise its old pool", async () => {
  const store = new EngineStore(":memory:", randomBytes(32));
  try {
    store.db.exec("CREATE TABLE referral_volume_epochs (" +
      "campaign_id TEXT NOT NULL, epoch_index TEXT NOT NULL, start_slot TEXT NOT NULL, " +
      "end_slot TEXT NOT NULL, evidence_digest TEXT NOT NULL, settled_bets INTEGER NOT NULL, " +
      "eligible_volume TEXT NOT NULL, collected_fees TEXT NOT NULL, pool_lamports TEXT NOT NULL, " +
      "closed_at INTEGER NOT NULL, PRIMARY KEY(campaign_id,epoch_index));" +
      "INSERT INTO referral_volume_epochs VALUES ('legacy','0','101','120','" +
      "a".repeat(64) + "',1,'1000000000','5000000','100000',1);");
    const program = Keypair.generate().publicKey;
    const [vault] = PublicKey.findProgramAddressSync([Buffer.from("vault")], program);
    const [escrow] = PublicKey.findProgramAddressSync(
      [Buffer.from("referral_escrow"), campaignIdHash("legacy")], program);
    const service = new ReferralCampaignService(store, {} as CampaignProofVerifier,
      "https://api.devnet.solana.com", DEVNET_GENESIS_HASH);
    service.createCampaign({ id: "legacy", network: "devnet", playerProgramId: program.toBase58(),
      houseVaultAddress: vault.toBase58(), promotionTreasuryAddress: escrow.toBase58(),
      promotionFunderAddress: Keypair.generate().publicKey.toBase58(),
      startsAtSlot: 101n, epochLengthSlots: 20n, volumeCommissionBps: 1,
      feeAllocationBps: 2000, perPlayerCapLamports: 100_000n,
      minAwardLamports: 10n, maxEpochAwardLamports: 100_000n, budgetCapLamports: 1_000_000n });
    const row = store.db.prepare("SELECT earned_fees FROM referral_volume_epochs WHERE campaign_id = 'legacy'")
      .get() as { earned_fees: string };
    assert.equal(row.earned_fees, "0");
    await assert.rejects(service.setEnabled("legacy", true), /exceeds earned protocol fees/);
  } finally { store.close(); }
});
