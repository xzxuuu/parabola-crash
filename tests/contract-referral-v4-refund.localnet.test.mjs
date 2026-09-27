import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import * as anchor from '@coral-xyz/anchor';
import { Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram, Transaction } from '@solana/web3.js';

const idl = JSON.parse(readFileSync(process.env.CONTRACT_TEST_IDL_PATH ??
  new URL('../target/idl/crash_bankroll.json', import.meta.url)));
const programId = new PublicKey(idl.address);
const pda = (...seeds) => PublicKey.findProgramAddressSync(seeds, programId)[0];
const sha = (value) => createHash('sha256').update(value).digest();
const bn = (value) => new anchor.BN(value.toString());
const u64le = (value) => { const out = Buffer.alloc(8); out.writeBigUInt64LE(BigInt(value)); return out; };

async function waitForSlot(connection, target, timeoutMs = 300_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await connection.getSlot('confirmed') >= target) return;
    await delay(175);
  }
  throw new Error(`slot ${target} was not reached`);
}

test('V4 timeout refund releases provisional referral reserve without creating volume',
  { timeout: 480_000 }, async () => {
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
    const referrer = Keypair.generate();
    const vault = pda(Buffer.from('vault'));
    const exitGuard = pda(Buffer.from('exit_guard'), vault.toBuffer());
    const position = pda(Buffer.from('position'), admin.toBuffer());
    const router = pda(Buffer.from('referral_router_v4'), vault.toBuffer());
    const campaignHash = sha('v4-isolated-direct-refund-localnet');
    const escrow = pda(Buffer.from('referral_escrow_v4'), campaignHash);
    const epoch = pda(Buffer.from('referral_epoch_v4'), escrow.toBuffer(), u64le(0));
    const binding = pda(Buffer.from('referral_binding'), player.publicKey.toBuffer());
    const ownerVolume = pda(Buffer.from('referral_owner_epoch_v4'), escrow.toBuffer(),
      u64le(0), player.publicKey.toBuffer());
    const round = pda(Buffer.from('round'), u64le(0));
    const bet = pda(Buffer.from('bet_v4'), round.toBuffer(), player.publicKey.toBuffer(), u64le(17));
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
      SystemProgram.transfer({ fromPubkey: admin, toPubkey: operator.publicKey, lamports: 1_100_000_000 }),
      SystemProgram.transfer({ fromPubkey: admin, toPubkey: funder.publicKey, lamports: 100_000_000 }),
      SystemProgram.transfer({ fromPubkey: admin, toPubkey: player.publicKey, lamports: 100_000_000 }),
      SystemProgram.transfer({ fromPubkey: admin, toPubkey: referrer.publicKey, lamports: 1_000_000 }),
    ));
    await program.methods.fundOperatorBond(bn(LAMPORTS_PER_SOL))
      .accountsStrict({ vault, operator: operator.publicKey, systemProgram: SystemProgram.programId })
      .signers([operator]).rpc();
    await program.methods.bindReferrer(referrer.publicKey)
      .accountsStrict({ binding, owner: player.publicKey, systemProgram: SystemProgram.programId })
      .signers([player]).rpc();
    await program.methods.initializeReferralRouterV4().accountsStrict({ vault, router, admin,
      payer: admin, systemProgram: SystemProgram.programId }).rpc();
    const start = (await connection.getSlot('confirmed')) + 100;
    await program.methods.initializeReferralEscrowV4([...campaignHash], [...sha('v4-refund-policy')],
      bn(start), bn(100), 100, 10_000, bn(5_000_000), bn(50_000_000),
      bn(1_000_000), bn(4_000_000), bn(100))
      .accountsStrict({ vault, escrow, admin, payer: admin, systemProgram: SystemProgram.programId }).rpc();
    await program.methods.openReferralEpochV4(bn(0))
      .accountsStrict({ escrow, epoch, payer: funder.publicKey,
        systemProgram: SystemProgram.programId }).signers([funder]).rpc();
    await program.methods.fundReferralEscrowV4(bn(50_000_000))
      .accountsStrict({ escrow, funder: funder.publicKey, systemProgram: SystemProgram.programId })
      .signers([funder]).rpc();
    await program.methods.activateReferralEscrowV4()
      .accountsStrict({ router, escrow, epoch, admin }).rpc();

    await waitForSlot(connection, start + 2);
    const roundStart = (await connection.getSlot('confirmed')) + 50;
    const duration = 10;
    await program.methods.openRound(bn(0), bn(roundStart), bn(duration))
      .accountsStrict({ vault, exitGuard, round, operator: operator.publicKey,
        systemProgram: SystemProgram.programId }).signers([operator]).rpc();
    await program.methods.placeReferralBetV4(bn(17), bn(10_000_000), 10_103)
      .accountsStrict({ vault, round, router, escrow, epoch, binding,
        referrer: referrer.publicKey, ownerVolume, bet,
        player: player.publicKey, systemProgram: SystemProgram.programId })
      .signers([player]).rpc();
    let ownerCohort = await program.account.ownerEpochVolumeV4.fetch(ownerVolume);
    assert.equal(ownerCohort.pendingStake.toString(), '10000000');
    assert.equal(ownerCohort.openBets.toNumber(), 1);
    await program.methods.closeReferralAccrualV4().accountsStrict({ router, escrow, admin }).rpc();
    assert.equal((await program.account.referralEscrowV4.fetch(escrow)).potentialLocked.toNumber(), 100_000);
    await assert.rejects(program.methods.finishReferralCloseoutV4().accountsStrict({ escrow }).rpc(),
      /ReferralV4Pending/);

    const cancelDeadline = roundStart + duration + 1 + 450 + 160 + 1;
    await waitForSlot(connection, cancelDeadline);
    await program.methods.cancelRound().accountsStrict({ vault, round }).rpc();
    await assert.rejects(program.methods.refundBet().accountsStrict({ vault, exitGuard, round,
      bet, player: player.publicKey }).rpc(),
    'V3 refund cannot mutate BetV4 or release its referral obligation');
    await program.methods.refundReferralBetV4().accountsStrict({ vault, exitGuard, round, bet,
      escrow, epoch, ownerVolume, player: player.publicKey }).rpc();
    const campaign = await program.account.referralEscrowV4.fetch(escrow);
    const cohort = await program.account.referralEpochV4.fetch(epoch);
    assert.equal(campaign.pendingBets.toNumber(), 0);
    assert.equal(campaign.potentialLocked.toNumber(), 0);
    assert.equal(campaign.available.toNumber(), 50_000_000);
    assert.equal(cohort.openBets.toNumber(), 0);
    assert.equal(cohort.pendingStake.toString(), '0');
    assert.equal(cohort.grossReserve.toString(), '0');
    assert.equal(cohort.settledVolume.toString(), '0');
    assert.equal(cohort.earnedFees.toString(), '0');
    ownerCohort = await program.account.ownerEpochVolumeV4.fetch(ownerVolume);
    assert.equal(ownerCohort.openBets.toNumber(), 0);
    assert.equal(ownerCohort.pendingStake.toString(), '0');
    assert.equal(ownerCohort.settledVolume.toString(), '0',
      'refunded stake does not become payable referral volume');
    assert.equal(ownerCohort.earnedFees.toString(), '0');
    assert.equal(ownerCohort.referrer.toBase58(), referrer.publicKey.toBase58());
    assert.equal((await program.account.betV4.fetch(bet)).payout.toNumber(), 10_000_000);
    await assert.rejects(program.methods.finishReferralCloseoutV4()
      .accountsStrict({ escrow }).rpc(), /ReferralV4Pending/,
    'refunded cohort still needs an immutable zero-pool publication');
    await program.methods.publishReferralEpochV4(bn(0), bn(0))
      .accountsStrict({ escrow, epoch }).rpc();
    await program.methods.finalizeOwnerAwardV4()
      .accountsStrict({ escrow, epoch, ownerVolume }).rpc();
    ownerCohort = await program.account.ownerEpochVolumeV4.fetch(ownerVolume);
    assert.equal(ownerCohort.status, 1);
    assert.equal(ownerCohort.awardAmount.toNumber(), 0);
    await program.methods.releaseUnallocatedEpochV4().accountsStrict({ escrow, epoch }).rpc();
    assert.equal((await program.account.referralEpochV4.fetch(epoch)).unallocatedReleased, true);
    await program.methods.finishReferralCloseoutV4().accountsStrict({ escrow }).rpc();
    const before = await connection.getBalance(funder.publicKey, 'confirmed');
    await program.methods.withdrawReferralSurplusV4(bn(50_000_000))
      .accountsStrict({ escrow, promotionFunder: funder.publicKey }).rpc();
    assert.equal(await connection.getBalance(funder.publicKey, 'confirmed') - before, 50_000_000);
    assert.equal((await program.account.referralEscrowV4.fetch(escrow)).available.toNumber(), 0);
  });
