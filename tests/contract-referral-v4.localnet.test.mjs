import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import * as anchor from '@coral-xyz/anchor';
import { Connection, Keypair, LAMPORTS_PER_SOL, PublicKey, SYSVAR_SLOT_HASHES_PUBKEY,
  sendAndConfirmTransaction,
  SystemProgram, Transaction } from '@solana/web3.js';
import { SourceOnlyV4AwardKeeper }
  from '../apps/engine/src/referral-v4-award-keeper.ts';

const idlBytes = readFileSync(process.env.CONTRACT_TEST_IDL_PATH ??
  new URL('../target/idl/crash_bankroll.json', import.meta.url));
const idl = JSON.parse(idlBytes);
const programId = new PublicKey(idl.address);
const pda = (...seeds) => PublicKey.findProgramAddressSync(seeds, programId)[0];
const sha = (value) => createHash('sha256').update(value).digest();
const bn = (value) => new anchor.BN(value.toString());
const u64le = (value) => { const out = Buffer.alloc(8); out.writeBigUInt64LE(BigInt(value.toString())); return out; };
const u128le = (value) => {
  const out = Buffer.alloc(16);
  const n = BigInt(value.toString());
  out.writeBigUInt64LE(n & ((1n << 64n) - 1n));
  out.writeBigUInt64LE(n >> 64n, 8);
  return out;
};

async function waitForSlot(connection, target, timeoutMs = 180_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await connection.getSlot('confirmed') >= target) return;
    await delay(150);
  }
  throw new Error(`slot ${target} was not reached`);
}
async function waitForFinalizedSlot(connection, target, timeoutMs = 180_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await connection.getSlot('finalized') >= target) return;
    await delay(150);
  }
  throw new Error(`finalized slot ${target} was not reached`);
}

test('V4 direct wagers reserve referral liability through closeout without changing V3 bets',
  { timeout: 360_000 }, async () => {
    const provider = anchor.AnchorProvider.env();
    provider.opts.commitment = 'confirmed';
    provider.opts.preflightCommitment = 'confirmed';
    anchor.setProvider(provider);
    const program = new anchor.Program(idl, provider);
    const connection = provider.connection;
    const admin = provider.wallet.publicKey;
    const operator = Keypair.generate();
    const funder = Keypair.generate();
    const player = Keypair.generate();
    const otherPlayer = Keypair.generate();
    const badPlayer = Keypair.generate();
    const unfundedRecipientPlayer = Keypair.generate();
    const unfundedRecipient = Keypair.generate();
    const referrer = Keypair.generate();
    const otherReferrer = Keypair.generate();
    const vault = pda(Buffer.from('vault'));
    const exitGuard = pda(Buffer.from('exit_guard'), vault.toBuffer());
    const position = pda(Buffer.from('position'), admin.toBuffer());
    const router = pda(Buffer.from('referral_router_v4'), vault.toBuffer());
    const campaignHash = sha('v4-isolated-direct-localnet');
    const policyHash = sha('v4-direct-volume-fee-cohort-policy');
    // The source-only keeper pins the staged Devnet IDL, so its real-account
    // rehearsal runs only with the exact candidate-key bundle.
    const awardKeeper = process.env.CONTRACT_TEST_REVIEW_BUNDLE === '1'
      ? new SourceOnlyV4AwardKeeper({
        providers: [new Connection(connection.rpcEndpoint, 'finalized'),
          new Connection(connection.rpcEndpoint, 'finalized')],
        program: programId, idlBytes, campaignIdHash: campaignHash, policyHash,
      }) : null;
    const escrow = pda(Buffer.from('referral_escrow_v4'), campaignHash);
    const epoch = pda(Buffer.from('referral_epoch_v4'), escrow.toBuffer(), u64le(0));
    const binding = pda(Buffer.from('referral_binding'), player.publicKey.toBuffer());
    const otherBinding = pda(Buffer.from('referral_binding'), otherPlayer.publicKey.toBuffer());
    const badBinding = pda(Buffer.from('referral_binding'), badPlayer.publicKey.toBuffer());
    const unfundedBinding = pda(Buffer.from('referral_binding'), unfundedRecipientPlayer.publicKey.toBuffer());
    const ownerVolume = pda(Buffer.from('referral_owner_epoch_v4'), escrow.toBuffer(),
      u64le(0), player.publicKey.toBuffer());
    const otherOwnerVolume = pda(Buffer.from('referral_owner_epoch_v4'), escrow.toBuffer(),
      u64le(0), otherPlayer.publicKey.toBuffer());
    const badOwnerVolume = pda(Buffer.from('referral_owner_epoch_v4'), escrow.toBuffer(),
      u64le(0), badPlayer.publicKey.toBuffer());
    const unfundedOwnerVolume = pda(Buffer.from('referral_owner_epoch_v4'), escrow.toBuffer(),
      u64le(0), unfundedRecipientPlayer.publicKey.toBuffer());
    const round = pda(Buffer.from('round'), u64le(0));
    const betV4 = pda(Buffer.from('bet_v4'), round.toBuffer(), player.publicKey.toBuffer(), u64le(7));
    const betV4Second = pda(Buffer.from('bet_v4'), round.toBuffer(), player.publicKey.toBuffer(), u64le(9));
    const otherBetV4 = pda(Buffer.from('bet_v4'), round.toBuffer(), otherPlayer.publicKey.toBuffer(), u64le(1));
    const badBetV4 = pda(Buffer.from('bet_v4'), round.toBuffer(), badPlayer.publicKey.toBuffer(), u64le(1));
    const unfundedBetV4 = pda(Buffer.from('bet_v4'), round.toBuffer(),
      unfundedRecipientPlayer.publicKey.toBuffer(), u64le(1));
    const legacyBet = pda(Buffer.from('bet'), round.toBuffer(), player.publicKey.toBuffer(), u64le(8));
    const loader = new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111');
    const programData = PublicKey.findProgramAddressSync([programId.toBuffer()], loader)[0];
    const seed = randomBytes(32);

    await program.methods.initializeVault(operator.publicKey, funder.publicKey, [...sha(seed)], 25)
      .accountsStrict({ vault, programData, admin, payer: admin, systemProgram: SystemProgram.programId }).rpc();
    await program.methods.initializeExitGuard().accountsStrict({ vault, exitGuard, admin,
      payer: admin, systemProgram: SystemProgram.programId }).rpc();
    await program.methods.deposit(bn(2 * LAMPORTS_PER_SOL), bn(2 * LAMPORTS_PER_SOL))
      .accountsStrict({ vault, position, staker: admin, systemProgram: SystemProgram.programId }).rpc();
    await provider.sendAndConfirm(new Transaction().add(
      SystemProgram.transfer({ fromPubkey: admin, toPubkey: operator.publicKey, lamports: 5_100_000_000 }),
      SystemProgram.transfer({ fromPubkey: admin, toPubkey: funder.publicKey, lamports: 100_000_000 }),
      SystemProgram.transfer({ fromPubkey: admin, toPubkey: player.publicKey, lamports: 3_200_000_000 }),
      SystemProgram.transfer({ fromPubkey: admin, toPubkey: otherPlayer.publicKey, lamports: 1_100_000_000 }),
      SystemProgram.transfer({ fromPubkey: admin, toPubkey: badPlayer.publicKey, lamports: 100_000_000 }),
      SystemProgram.transfer({ fromPubkey: admin, toPubkey: unfundedRecipientPlayer.publicKey,
        lamports: 100_000_000 }),
      SystemProgram.transfer({ fromPubkey: admin, toPubkey: referrer.publicKey, lamports: 1_000_000 }),
      SystemProgram.transfer({ fromPubkey: admin, toPubkey: otherReferrer.publicKey, lamports: 1_000_000 }),
    ));
    await program.methods.fundOperatorBond(bn(5 * LAMPORTS_PER_SOL))
      .accountsStrict({ vault, operator: operator.publicKey, systemProgram: SystemProgram.programId })
      .signers([operator]).rpc();
    await program.methods.bindReferrer(referrer.publicKey).accountsStrict({ binding,
      owner: player.publicKey, systemProgram: SystemProgram.programId }).signers([player]).rpc();
    await program.methods.bindReferrer(otherReferrer.publicKey).accountsStrict({ binding: otherBinding,
      owner: otherPlayer.publicKey, systemProgram: SystemProgram.programId }).signers([otherPlayer]).rpc();
    await program.methods.bindReferrer(escrow).accountsStrict({ binding: badBinding,
      owner: badPlayer.publicKey, systemProgram: SystemProgram.programId }).signers([badPlayer]).rpc();
    await program.methods.bindReferrer(unfundedRecipient.publicKey)
      .accountsStrict({ binding: unfundedBinding, owner: unfundedRecipientPlayer.publicKey,
        systemProgram: SystemProgram.programId }).signers([unfundedRecipientPlayer]).rpc();
    await assert.rejects(program.methods.bindReferrer(otherReferrer.publicKey).accountsStrict({ binding,
      owner: player.publicKey, systemProgram: SystemProgram.programId }).signers([player]).rpc(),
    'a player cannot replace an existing immutable on-chain referrer binding');
    await program.methods.initializeReferralRouterV4().accountsStrict({ vault, router, admin,
      payer: admin, systemProgram: SystemProgram.programId }).rpc();
    const start = (await connection.getSlot('confirmed')) + 100;
    const epochLength = 250;
    await program.methods.initializeReferralEscrowV4([...campaignHash], [...policyHash],
      bn(start), bn(epochLength), 100, 10_000, bn(50_000_000), bn(50_000_000),
      bn(3_000_000), bn(4_000_000), bn(100))
      .accountsStrict({ vault, escrow, admin, payer: admin, systemProgram: SystemProgram.programId }).rpc();
    await program.methods.fundReferralEscrowV4(bn(50_000_000))
      .accountsStrict({ escrow, funder: funder.publicKey, systemProgram: SystemProgram.programId })
      .signers([funder]).rpc();
    await assert.rejects(program.methods.activateReferralEscrowV4()
      .accountsStrict({ router, escrow, epoch, admin }).rpc(),
    'activation requires the canonical ready epoch-0 account');
    await assert.rejects(program.methods.openReferralEpochV4(bn(100))
      .accountsStrict({ escrow,
        epoch: pda(Buffer.from('referral_epoch_v4'), escrow.toBuffer(), u64le(100)),
        payer: funder.publicKey, systemProgram: SystemProgram.programId })
      .signers([funder]).rpc(), /InvalidReferralEpoch/,
    'permissionless epoch creation cannot preallocate distant cohorts');
    await program.methods.openReferralEpochV4(bn(0))
      .accountsStrict({ escrow, epoch, payer: funder.publicKey,
        systemProgram: SystemProgram.programId }).signers([funder]).rpc();
    await program.methods.activateReferralEscrowV4()
      .accountsStrict({ router, escrow, epoch, admin }).rpc();
    await assert.rejects(program.methods.withdrawReferralSurplusV4(bn(1))
      .accountsStrict({ escrow, promotionFunder: funder.publicKey }).rpc(),
    /ReferralV4Pending/, 'active campaign principal is not surplus');
    await assert.rejects(program.methods.withdrawReferralSurplus(bn(1))
      .accountsStrict({ escrow, admin, promotionFunder: funder.publicKey }).rpc(),
    'V3 withdrawal cannot deserialize a V4 escrow');

    await waitForSlot(connection, start + 2);
    const roundStart = (await connection.getSlot('confirmed')) + 100;
    const duration = 20;
    await program.methods.openRound(bn(0), bn(roundStart), bn(duration))
      .accountsStrict({ vault, exitGuard, round, operator: operator.publicKey,
        systemProgram: SystemProgram.programId }).signers([operator]).rpc();
    const stake = 1_000_000_000;
    const otherStake = stake + 1;
    await assert.rejects(program.methods.placeReferralBetV4(bn(1), bn(stake), 10_103)
      .accountsStrict({ vault, round, router, escrow, epoch, binding: badBinding,
        referrer: escrow,
        ownerVolume: badOwnerVolume, bet: badBetV4,
        player: badPlayer.publicKey, systemProgram: SystemProgram.programId })
      .signers([badPlayer]).rpc(), /InvalidReferralBinding/,
    'a referrer equal to the escrow cannot create an unclaimable positive award');
    assert.equal(await connection.getAccountInfo(badBetV4, 'confirmed'), null);
    await assert.rejects(program.methods.placeReferralBetV4(bn(1), bn(stake), 10_103)
      .accountsStrict({ vault, round, router, escrow, epoch, binding: unfundedBinding,
        referrer: unfundedRecipient.publicKey, ownerVolume: unfundedOwnerVolume, bet: unfundedBetV4,
        player: unfundedRecipientPlayer.publicKey, systemProgram: SystemProgram.programId })
      .signers([unfundedRecipientPlayer]).rpc(),
    'an unfunded referral destination cannot acquire an award that may be below rent');
    assert.equal(await connection.getAccountInfo(unfundedBetV4, 'confirmed'), null);
    await program.methods.placeReferralBetV4(bn(7), bn(stake), 10_103)
      .accountsStrict({ vault, round, router, escrow, epoch, binding,
        referrer: referrer.publicKey, ownerVolume, bet: betV4,
        player: player.publicKey, systemProgram: SystemProgram.programId })
      .signers([player]).rpc();
    await program.methods.placeReferralBetV4(bn(9), bn(stake), 10_103)
      .accountsStrict({ vault, round, router, escrow, epoch, binding,
        referrer: referrer.publicKey, ownerVolume, bet: betV4Second,
        player: player.publicKey, systemProgram: SystemProgram.programId })
      .signers([player]).rpc();
    await program.methods.placeReferralBetV4(bn(1), bn(otherStake), 10_103)
      .accountsStrict({ vault, round, router, escrow, epoch, binding: otherBinding,
        referrer: otherReferrer.publicKey,
        ownerVolume: otherOwnerVolume, bet: otherBetV4,
        player: otherPlayer.publicKey, systemProgram: SystemProgram.programId })
      .signers([otherPlayer]).rpc();
    let campaign = await program.account.referralEscrowV4.fetch(escrow);
    let cohort = await program.account.referralEpochV4.fetch(epoch);
    let ownerCohort = await program.account.ownerEpochVolumeV4.fetch(ownerVolume);
    assert.equal(campaign.available.toNumber(), 19_999_999);
    assert.equal(campaign.potentialLocked.toNumber(), 30_000_001);
    assert.equal(campaign.pendingBets.toNumber(), 3);
    assert.equal(campaign.unpublishedWagerEpochs.toNumber(), 1);
    assert.equal(cohort.openBets.toNumber(), 3);
    assert.equal(cohort.pendingStake.toString(), String(2 * stake + otherStake));
    assert.equal(cohort.ownerCount.toNumber(), 2);
    assert.equal(cohort.grossReserve.toString(), '30000001');
    assert.equal(ownerCohort.openBets.toNumber(), 2);
    assert.equal(ownerCohort.pendingStake.toString(), String(2 * stake));
    assert.equal(ownerCohort.settledVolume.toString(), '0');
    assert.equal(ownerCohort.status, 0);
    assert.equal(ownerCohort.referrer.toBase58(), referrer.publicKey.toBase58());
    assert.equal((await program.account.ownerEpochVolumeV4.fetch(otherOwnerVolume)).referrer.toBase58(),
      otherReferrer.publicKey.toBase58());
    assert.equal((await program.account.betV4.fetch(betV4)).referralReserve.toNumber(), 10_000_000);

    const campaignBeforeLegacy = (await connection.getAccountInfo(escrow, 'confirmed')).data;
    const cohortBeforeLegacy = (await connection.getAccountInfo(epoch, 'confirmed')).data;
    await assert.rejects(program.methods.settleBet(bn(0)).accountsStrict({
      vault, exitGuard, round, bet: betV4, player: player.publicKey,
    }).rpc(), 'V3 settlement cannot deserialize or settle BetV4');
    await assert.rejects(program.methods.closeBet().accountsStrict({ bet: betV4,
      player: player.publicKey }).signers([player]).rpc(), 'V3 close cannot reclaim BetV4');
    assert.deepEqual((await connection.getAccountInfo(escrow, 'confirmed')).data, campaignBeforeLegacy);
    assert.deepEqual((await connection.getAccountInfo(epoch, 'confirmed')).data, cohortBeforeLegacy);

    await program.methods.closeReferralAccrualV4()
      .accountsStrict({ router, escrow, admin }).rpc();
    await assert.rejects(program.methods.finishReferralCloseoutV4()
      .accountsStrict({ escrow }).rpc(), /ReferralV4Pending/,
    'an open referred wager blocks terminal closeout');
    await assert.rejects(program.methods.withdrawReferralSurplusV4(bn(1))
      .accountsStrict({ escrow, promotionFunder: funder.publicKey }).rpc(),
    /ReferralV4Pending/, 'close-accrual does not free pending liability');
    await assert.rejects(program.methods.placeReferralBetV4(bn(10), bn(stake), 10_103)
      .accountsStrict({ vault, round, router, escrow, epoch, binding,
        referrer: referrer.publicKey, ownerVolume,
        bet: pda(Buffer.from('bet_v4'), round.toBuffer(), player.publicKey.toBuffer(), u64le(10)),
        player: player.publicKey, systemProgram: SystemProgram.programId })
      .signers([player]).rpc(), /ReferralV4Phase/, 'a closed campaign cannot tag another wager');

    const campaignBeforeLegacyPlacement = (await connection.getAccountInfo(escrow, 'confirmed')).data;
    const cohortBeforeLegacyPlacement = (await connection.getAccountInfo(epoch, 'confirmed')).data;
    await program.methods.placeBet(bn(8), bn(stake), 10_103)
      .accountsStrict({ vault, round, bet: legacyBet, player: player.publicKey,
        systemProgram: SystemProgram.programId }).signers([player]).rpc();
    assert.deepEqual((await connection.getAccountInfo(escrow, 'confirmed')).data,
      campaignBeforeLegacyPlacement);
    assert.deepEqual((await connection.getAccountInfo(epoch, 'confirmed')).data,
      cohortBeforeLegacyPlacement);
    assert.equal((await program.account.referralEscrowV4.fetch(escrow)).pendingBets.toNumber(), 3,
      'legacy game placement does not add payable V4 volume');
    await waitForSlot(connection, roundStart + duration + 2);
    await program.methods.captureEntropy()
      .accountsStrict({ round, slotHashes: SYSVAR_SLOT_HASHES_PUBKEY }).rpc();
    await program.methods.revealRound([...seed]).accountsStrict({ vault, round }).rpc();
    await assert.rejects(program.methods.settleReferralBetV4(bn(1))
      .accountsStrict({ vault, exitGuard, round, bet: betV4, escrow, epoch, ownerVolume,
        player: player.publicKey }).rpc(), /InvalidExpectedPayout/);
    assert.equal((await program.account.referralEscrowV4.fetch(escrow)).pendingBets.toNumber(), 3);
    await assert.rejects(program.methods.settleReferralBetV4(bn(0))
      .accountsStrict({ vault, exitGuard, round, bet: betV4, escrow, epoch,
        ownerVolume: otherOwnerVolume, player: player.publicKey }).rpc(),
    'another player’s owner-epoch PDA cannot receive this bet’s settled volume');
    assert.equal((await program.account.ownerEpochVolumeV4.fetch(ownerVolume)).pendingStake.toString(),
      String(2 * stake));
    assert.equal((await program.account.ownerEpochVolumeV4.fetch(otherOwnerVolume)).pendingStake.toString(),
      String(otherStake));
    await program.methods.settleReferralBetV4(bn(0))
      .accountsStrict({ vault, exitGuard, round, bet: betV4, escrow, epoch, ownerVolume,
        player: player.publicKey }).rpc();
    await program.methods.settleReferralBetV4(bn(0))
      .accountsStrict({ vault, exitGuard, round, bet: betV4Second, escrow, epoch, ownerVolume,
        player: player.publicKey }).rpc();
    await program.methods.settleReferralBetV4(bn(0))
      .accountsStrict({ vault, exitGuard, round, bet: otherBetV4, escrow, epoch,
        ownerVolume: otherOwnerVolume, player: otherPlayer.publicKey }).rpc();
    await program.methods.settleBet(bn(0))
      .accountsStrict({ vault, exitGuard, round, bet: legacyBet, player: player.publicKey }).rpc();
    cohort = await program.account.referralEpochV4.fetch(epoch);
    assert.equal(cohort.openBets.toNumber(), 0);
    assert.equal(cohort.pendingStake.toString(), '0');
    assert.equal(cohort.settledVolume.toString(), String(2 * stake + otherStake));
    assert.equal(cohort.earnedFees.toString(), '7500000');
    ownerCohort = await program.account.ownerEpochVolumeV4.fetch(ownerVolume);
    assert.equal(ownerCohort.openBets.toNumber(), 0);
    assert.equal(ownerCohort.pendingStake.toString(), '0');
    assert.equal(ownerCohort.settledVolume.toString(), String(2 * stake));
    assert.equal(ownerCohort.earnedFees.toString(), '5000000');
    const otherSettledCohort = await program.account.ownerEpochVolumeV4.fetch(otherOwnerVolume);
    assert.equal(otherSettledCohort.settledVolume.toString(), String(otherStake));
    assert.equal(otherSettledCohort.earnedFees.toString(), '2500000');
    assert.equal((await program.account.referralEscrowV4.fetch(escrow)).pendingBets.toNumber(), 0);
    await assert.rejects(program.methods.finishReferralCloseoutV4()
      .accountsStrict({ escrow }).rpc(), /ReferralV4Pending/,
    'a completed bet remains reserved until its epoch is published');

    await waitForSlot(connection, start + epochLength + 33);
    if (awardKeeper) {
      await waitForFinalizedSlot(connection, start + epochLength + 33);
      const action = await awardKeeper.prepare(0n);
      assert.equal(action?.kind, 'publish');
      assert.equal(action?.expectedPool, 7_500_000n);
      assert.deepEqual(action.instruction.keys.map((key) => key.pubkey.toBase58()),
        [escrow, epoch].map((key) => key.toBase58()));
    }
    await assert.rejects(program.methods.publishReferralEpochV4(bn(0), bn(30_000_000))
      .accountsStrict({ escrow, epoch }).rpc(), /InvalidExpectedPayout/,
    'publisher cannot choose a pool above the program-computed fee cap');
    const publishTx = await program.methods.publishReferralEpochV4(bn(0), bn(7_500_000))
      .accountsStrict({ escrow, epoch }).transaction();
    publishTx.feePayer = funder.publicKey;
    publishTx.recentBlockhash = (await connection.getLatestBlockhash('confirmed')).blockhash;
    const publishSignature = await sendAndConfirmTransaction(connection, publishTx,
      [funder], { commitment: 'confirmed' });
    if (awardKeeper) {
      await connection.confirmTransaction(publishSignature, 'finalized');
      assert.equal((await awardKeeper.prepare(0n))?.kind, 'finalize');
    }
    cohort = await program.account.referralEpochV4.fetch(epoch);
    const summary = createHash('sha256')
      .update(Buffer.from('PARABOLA_REFERRAL_V4_SUMMARY_V1'))
      .update(escrow.toBuffer()).update(u64le(0)).update(u64le(cohort.endSlot))
      .update(policyHash).update(u128le(cohort.settledVolume))
      .update(u128le(cohort.earnedFees)).update(u64le(cohort.lockedMax))
      .update(u64le(cohort.pool)).update(u64le(cohort.ownerCount)).digest();
    assert.deepEqual(Buffer.from(cohort.summaryHash), summary,
      'anyone can recompute the on-chain cohort summary after non-admin publication');
    campaign = await program.account.referralEscrowV4.fetch(escrow);
    assert.equal(campaign.potentialLocked.toNumber(), 0);
    assert.equal(campaign.epochPoolLocked.toNumber(), 7_500_000);
    assert.equal(campaign.available.toNumber(), 42_500_000);
    await program.methods.finishReferralCloseoutV4().accountsStrict({ escrow }).rpc();
    const beforeWithdrawal = await connection.getBalance(funder.publicKey, 'confirmed');
    await program.methods.withdrawReferralSurplusV4(bn(1_000_000))
      .accountsStrict({ escrow, promotionFunder: funder.publicKey }).rpc();
    assert.equal(await connection.getBalance(funder.publicKey, 'confirmed') - beforeWithdrawal, 1_000_000);
    campaign = await program.account.referralEscrowV4.fetch(escrow);
    assert.equal(campaign.epochPoolLocked.toNumber(), 7_500_000,
      'published pool remains locked after funder withdrawal');
    assert.equal(campaign.available.toNumber(), 41_500_000);
    await program.methods.closeReferralBetV4().accountsStrict({ bet: betV4, player: player.publicKey })
      .signers([player]).rpc();
    assert.equal(await connection.getAccountInfo(betV4, 'confirmed'), null);
    assert.equal((await program.account.ownerEpochVolumeV4.fetch(ownerVolume)).settledVolume.toString(),
      String(2 * stake), 'closed BetV4 leaves a permanent owner-volume receipt');
    assert.equal((7_500_000n * 2_000_000_000n) / 3_000_000_001n, 4_999_999n);
    assert.equal((7_500_000n * 1_000_000_001n) / 3_000_000_001n, 2_500_000n);
    await assert.rejects(program.methods.releaseUnallocatedEpochV4()
      .accountsStrict({ escrow, epoch }).rpc(), /ReferralV4Pending/,
    'rounding dust and clipped awards stay locked until every owner is finalized');
    await program.methods.finalizeOwnerAwardV4()
      .accountsStrict({ escrow, epoch, ownerVolume }).rpc();
    ownerCohort = await program.account.ownerEpochVolumeV4.fetch(ownerVolume);
    assert.equal(ownerCohort.awardAmount.toNumber(), 4_000_000,
      'the per-owner epoch cap clips a 4,999,999 lamport raw share');
    assert.equal(ownerCohort.status, 2);
    assert.equal((await program.account.referralEpochV4.fetch(epoch)).finalizedOwnerCount.toNumber(), 1);
    await assert.rejects(program.methods.finalizeOwnerAwardV4()
      .accountsStrict({ escrow, epoch, ownerVolume }).rpc(), /InvalidReferralAward/,
    'a permanent owner account prevents a second allocation');
    campaign = await program.account.referralEscrowV4.fetch(escrow);
    assert.equal(campaign.awardReserved.toNumber(), 4_000_000);
    assert.equal(campaign.epochPoolLocked.toNumber(), 3_500_000);
    await assert.rejects(program.methods.withdrawReferralSurplusV4(bn(41_500_001))
      .accountsStrict({ escrow, promotionFunder: funder.publicKey }).rpc(),
    'funder cannot withdraw an approved but unpaid award');
    await assert.rejects(program.methods.releaseUnallocatedEpochV4()
      .accountsStrict({ escrow, epoch }).rpc(), /ReferralV4Pending/);
    const secondFinalization = await program.methods.finalizeOwnerAwardV4()
      .accountsStrict({ escrow, epoch, ownerVolume: otherOwnerVolume }).rpc();
    if (awardKeeper) {
      await connection.confirmTransaction(secondFinalization, 'finalized');
      const action = await awardKeeper.prepare(0n);
      assert.equal(action?.kind, 'claim');
      assert.equal(action?.referrer?.toBase58(), referrer.publicKey.toBase58());
      assert.deepEqual(action.instruction.keys.map((key) => key.pubkey.toBase58()),
        [escrow, epoch, ownerVolume, referrer.publicKey]
          .map((key) => key.toBase58()));
    }
    const otherCohort = await program.account.ownerEpochVolumeV4.fetch(otherOwnerVolume);
    assert.equal(otherCohort.awardAmount.toNumber(), 0,
      'a 2,500,000 lamport raw share falls below the 3,000,000 minimum');
    assert.equal(otherCohort.status, 1);
    assert.equal((await program.account.referralEpochV4.fetch(epoch)).finalizedOwnerCount.toNumber(), 2);
    await assert.rejects(program.methods.claimOwnerAwardV4()
      .accountsStrict({ escrow, epoch, ownerVolume: otherOwnerVolume,
        referrer: otherReferrer.publicKey }).rpc(), /InvalidReferralAward/,
    'a zero award cannot be claimed');
    await assert.rejects(program.methods.claimOwnerAwardV4()
      .accountsStrict({ escrow, epoch, ownerVolume, referrer: otherReferrer.publicKey }).rpc(),
    'a caller cannot redirect an award to a different wallet');
    await provider.sendAndConfirm(new Transaction().add(SystemProgram.transfer({
      fromPubkey: referrer.publicKey, toPubkey: otherReferrer.publicKey, lamports: 1_000_000,
    })), [referrer]);
    assert.equal(await connection.getBalance(referrer.publicKey, 'confirmed'), 0,
      'the referrer wallet may drain after placement');
    const referrerBefore = await connection.getBalance(referrer.publicKey, 'confirmed');
    const claimSignature = await program.methods.claimOwnerAwardV4()
      .accountsStrict({ escrow, epoch, ownerVolume, referrer: referrer.publicKey }).rpc();
    if (awardKeeper) {
      await connection.confirmTransaction(claimSignature, 'finalized');
      assert.equal((await awardKeeper.prepare(0n))?.kind, 'release');
    }
    assert.equal(await connection.getBalance(referrer.publicKey, 'confirmed') - referrerBefore, 4_000_000,
      'a rent-sized claim after campaign Closed can revive the immutable referrer wallet');
    assert.equal((await program.account.ownerEpochVolumeV4.fetch(ownerVolume)).status, 3);
    await assert.rejects(program.methods.claimOwnerAwardV4()
      .accountsStrict({ escrow, epoch, ownerVolume, referrer: referrer.publicKey }).rpc(),
    /InvalidReferralAward/, 'claimed status is a permanent replay tombstone');
    const releaseSignature = await program.methods.releaseUnallocatedEpochV4()
      .accountsStrict({ escrow, epoch }).rpc();
    if (awardKeeper) {
      await connection.confirmTransaction(releaseSignature, 'finalized');
      assert.equal(await awardKeeper.prepare(0n), null);
    }
    cohort = await program.account.referralEpochV4.fetch(epoch);
    assert.equal(cohort.remainingPool.toNumber(), 0);
    assert.equal(cohort.unallocatedReleased, true);
    await assert.rejects(program.methods.releaseUnallocatedEpochV4()
      .accountsStrict({ escrow, epoch }).rpc(), /ReferralV4Pending/);
    campaign = await program.account.referralEscrowV4.fetch(escrow);
    assert.equal(campaign.available.toNumber(), 45_000_000);
    assert.equal(campaign.epochPoolLocked.toNumber(), 0);
    assert.equal(campaign.awardReserved.toNumber(), 0);
    assert.equal(campaign.totalPaid.toNumber(), 4_000_000);
    await program.methods.withdrawReferralSurplusV4(bn(45_000_000))
      .accountsStrict({ escrow, promotionFunder: funder.publicKey }).rpc();
    campaign = await program.account.referralEscrowV4.fetch(escrow);
    assert.equal(campaign.available.toNumber(), 0);
    assert.equal(campaign.totalWithdrawn.toNumber(), 46_000_000);
    assert.equal(campaign.totalPaid.toNumber() + campaign.totalWithdrawn.toNumber(),
      campaign.totalFunded.toNumber(), 'escrow conservation includes claimed awards and surplus');
  });
