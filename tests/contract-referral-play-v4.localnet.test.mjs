import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import * as anchor from '@coral-xyz/anchor';
import { Connection, Keypair, LAMPORTS_PER_SOL, PublicKey,
  SYSVAR_SLOT_HASHES_PUBKEY, SystemProgram, Transaction } from '@solana/web3.js';
import { SourceOnlyMixedV4SettlementExecutor } from
  '../apps/engine/src/mixed-v4-settlement-executor.ts';
import { SourceOnlyMixedV4SettlementGateway } from
  '../apps/engine/src/mixed-v4-settlement.ts';
import { EngineStore } from '../apps/engine/src/store.ts';
import { prepareV4OwnerCashout } from '../apps/web/src/lib/v4-owner-cashout.ts';

const idl = JSON.parse(readFileSync(process.env.CONTRACT_TEST_IDL_PATH ??
  new URL('../target/idl/crash_bankroll.json', import.meta.url)));
const programId = new PublicKey(idl.address);
const pda = (...seeds) => PublicKey.findProgramAddressSync(seeds, programId)[0];
const sha = (value) => createHash('sha256').update(value).digest();
const bn = (value) => new anchor.BN(value.toString());
const u64le = (value) => { const out = Buffer.alloc(8); out.writeBigUInt64LE(BigInt(value)); return out; };
const balance = (value) => BigInt(value.toString());

async function waitForSlot(connection, target, timeoutMs = 300_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await connection.getSlot('confirmed') >= target) return;
    await delay(100);
  }
  throw new Error(`slot ${target} was not reached`);
}

if (process.env.CONTRACT_TEST_WARP_PHASE === 'prepare-rent') {
  test('prepare a settled V4 PlayBet for a post-retention rent-return check',
    { timeout: 180_000 }, async () => {
      const provider = anchor.AnchorProvider.env();
      provider.opts.commitment = 'confirmed';
      provider.opts.preflightCommitment = 'confirmed';
      anchor.setProvider(provider);
      const program = new anchor.Program(idl, provider);
      const connection = provider.connection;
      // An upgradeable genesis program is visible only after the first bank.
      await waitForSlot(connection, 2, 10_000);
      const admin = provider.wallet.publicKey;
      const operator = Keypair.generate();
      const funder = Keypair.generate();
      const owner = Keypair.generate();
      const delegate = Keypair.generate();
      const sponsor = Keypair.generate();
      const referrer = Keypair.generate();
      const vault = pda(Buffer.from('vault'));
      const exitGuard = pda(Buffer.from('exit_guard'), vault.toBuffer());
      const position = pda(Buffer.from('position'), admin.toBuffer());
      const router = pda(Buffer.from('referral_router_v4'), vault.toBuffer());
      const campaignHash = sha('v4-play-rent-retention');
      const escrow = pda(Buffer.from('referral_escrow_v4'), campaignHash);
      const epoch = pda(Buffer.from('referral_epoch_v4'), escrow.toBuffer(), u64le(0));
      const play = pda(Buffer.from('play'), owner.publicKey.toBuffer());
      const session = pda(Buffer.from('play_session'), owner.publicKey.toBuffer());
      const binding = pda(Buffer.from('referral_binding'), owner.publicKey.toBuffer());
      const ownerVolume = pda(Buffer.from('referral_owner_epoch_v4'), escrow.toBuffer(),
        u64le(0), owner.publicKey.toBuffer());
      const round = pda(Buffer.from('round'), u64le(0));
      const playBetV4 = pda(Buffer.from('play_bet_v4'), round.toBuffer(), owner.publicKey.toBuffer());
      const loader = new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111');
      const programData = PublicKey.findProgramAddressSync([programId.toBuffer()], loader)[0];
      const seed = randomBytes(32);
      const revealSeed = sha(seed);
      const stake = 100_000_000;

      await program.methods.initializeVault(operator.publicKey, funder.publicKey,
        [...sha(revealSeed)], 25)
        .accountsStrict({ vault, programData, admin, payer: admin,
          systemProgram: SystemProgram.programId }).rpc();
      await program.methods.initializeExitGuard().accountsStrict({ vault, exitGuard,
        admin, payer: admin, systemProgram: SystemProgram.programId }).rpc();
      await program.methods.deposit(bn(5 * LAMPORTS_PER_SOL), bn(5 * LAMPORTS_PER_SOL))
        .accountsStrict({ vault, position, staker: admin,
          systemProgram: SystemProgram.programId }).rpc();
      await provider.sendAndConfirm(new Transaction().add(
        SystemProgram.transfer({ fromPubkey: admin, toPubkey: operator.publicKey,
          lamports: 5_100_000_000 }),
        SystemProgram.transfer({ fromPubkey: admin, toPubkey: funder.publicKey,
          lamports: 100_000_000 }),
        SystemProgram.transfer({ fromPubkey: admin, toPubkey: owner.publicKey,
          lamports: 500_000_000 }),
        SystemProgram.transfer({ fromPubkey: admin, toPubkey: sponsor.publicKey,
          lamports: 100_000_000 }),
        SystemProgram.transfer({ fromPubkey: admin, toPubkey: referrer.publicKey,
          lamports: 1_000_000 }),
      ));
      await program.methods.fundOperatorBond(bn(5 * LAMPORTS_PER_SOL))
        .accountsStrict({ vault, operator: operator.publicKey,
          systemProgram: SystemProgram.programId }).signers([operator]).rpc();
      await program.methods.bindReferrer(referrer.publicKey)
        .accountsStrict({ binding, owner: owner.publicKey,
          systemProgram: SystemProgram.programId }).signers([owner]).rpc();
      const sessionExpiry = (await connection.getSlot('confirmed')) + 5_000;
      await program.methods.fundAndAuthorizePlay(bn(2 * stake), delegate.publicKey,
        bn(sessionExpiry), bn(stake), bn(stake))
        .accountsStrict({ play, session, owner: owner.publicKey,
          systemProgram: SystemProgram.programId }).signers([owner]).rpc();
      await program.methods.initializeReferralRouterV4()
        .accountsStrict({ vault, router, admin, payer: admin,
          systemProgram: SystemProgram.programId }).rpc();
      const start = (await connection.getSlot('confirmed')) + 100;
      await program.methods.initializeReferralEscrowV4([...campaignHash],
        [...sha('v4-play-rent-policy')], bn(start), bn(2_000), 100, 10_000,
        bn(50_000_000), bn(50_000_000), bn(1_000_000), bn(20_000_000), bn(100))
        .accountsStrict({ vault, escrow, admin, payer: admin,
          systemProgram: SystemProgram.programId }).rpc();
      await program.methods.openReferralEpochV4(bn(0))
        .accountsStrict({ escrow, epoch, payer: funder.publicKey,
          systemProgram: SystemProgram.programId }).signers([funder]).rpc();
      await program.methods.fundReferralEscrowV4(bn(50_000_000))
        .accountsStrict({ escrow, funder: funder.publicKey,
          systemProgram: SystemProgram.programId }).signers([funder]).rpc();
      await program.methods.activateReferralEscrowV4()
        .accountsStrict({ router, escrow, epoch, admin }).rpc();
      await waitForSlot(connection, start + 2);
      const roundStart = (await connection.getSlot('confirmed')) + 80;
      await program.methods.openRound(bn(0), bn(roundStart), bn(80))
        .accountsStrict({ vault, exitGuard, round, operator: operator.publicKey,
          systemProgram: SystemProgram.programId }).signers([operator]).rpc();
      await program.methods.placeReferralPlayBetV4(bn(stake), 10_103)
        .accountsStrict({ vault, round, play, session, router, escrow, epoch,
          binding, referrer: referrer.publicKey, ownerVolume, playBetV4,
          delegate: delegate.publicKey, sponsor: sponsor.publicKey,
          systemProgram: SystemProgram.programId }).signers([delegate, sponsor]).rpc();
      await waitForSlot(connection, roundStart + 82);
      await program.methods.captureEntropy()
        .accountsStrict({ round, slotHashes: SYSVAR_SLOT_HASHES_PUBKEY }).rpc();
      await program.methods.revealRound([...revealSeed])
        .accountsStrict({ vault, round }).rpc();
      await program.methods.settleReferralPlayBetV4(bn(0))
        .accountsStrict({ vault, exitGuard, round, playBetV4, play,
          escrow, epoch, ownerVolume }).rpc();
      const account = await connection.getAccountInfo(playBetV4, 'confirmed');
      const bet = await program.account.playBetV4.fetch(playBetV4);
      assert.ok(account && account.lamports > 0);
      assert.equal(bet.settled, true);
      assert.equal(bet.rentPayer.toBase58(), sponsor.publicKey.toBase58());
      const settledSlot = bet.settledSlot.toNumber();
      const retentionSlot = settledSlot + 216_000;
      const warpSlot = retentionSlot - 50;
      assert.ok(Number.isSafeInteger(retentionSlot));
      writeFileSync(process.env.CONTRACT_TEST_WARP_STATE_FILE,
        JSON.stringify({ playBetV4: playBetV4.toBase58(),
          rentPayer: sponsor.publicKey.toBase58(), rentLamports: account.lamports,
          settledSlot, retentionSlot, warpSlot,
          programId: programId.toBase58(),
          programSha256: sha(readFileSync(process.env.CONTRACT_TEST_BINARY_PATH ??
            new URL('../target/deploy/crash_bankroll.so', import.meta.url))).toString('hex'),
          accountDataBase64: account.data.toString('base64') }), { mode: 0o600 });
    });
} else if (process.env.CONTRACT_TEST_WARP_PHASE === 'verify-rent') {
  test('V4 PlayBet rent returns to its saved sponsor after the retention period',
    { timeout: 90_000 }, async () => {
      const state = JSON.parse(readFileSync(process.env.CONTRACT_TEST_WARP_STATE_FILE, 'utf8'));
      const provider = anchor.AnchorProvider.env();
      provider.opts.commitment = 'confirmed';
      provider.opts.preflightCommitment = 'confirmed';
      anchor.setProvider(provider);
      const program = new anchor.Program(idl, provider);
      const connection = provider.connection;
      const playBetV4 = new PublicKey(state.playBetV4);
      const rentPayer = new PublicKey(state.rentPayer);
      await waitForSlot(connection, state.warpSlot, 45_000);
      const account = await connection.getAccountInfo(playBetV4, 'confirmed');
      assert.ok(account, 'the settled PlayBetV4 survived validator restart and slot warp');
      assert.equal(account.lamports, state.rentLamports,
        'the rent-funded account must have its original lamports');
      const bet = await program.account.playBetV4.fetch(playBetV4);
      assert.equal(bet.settled, true);
      assert.equal(bet.rentPayer.toBase58(), state.rentPayer);
      assert.equal(bet.settledSlot.toNumber(), state.settledSlot);
      assert.equal(state.retentionSlot, state.settledSlot + 216_000);
      assert.ok((await connection.getSlot('confirmed')) < state.retentionSlot,
        'validator must expose a slot before the exact retention deadline');
      const sponsorBeforeExpiry = await connection.getBalance(rentPayer, 'confirmed');
      await assert.rejects(program.methods.closeReferralPlayBetV4()
        .accountsStrict({ playBetV4, rentPayer }).rpc(), /PlayBetRetention/,
      'the saved sponsor cannot reclaim PlayBetV4 rent before 216000 slots');
      assert.equal(await connection.getBalance(rentPayer, 'confirmed'),
        sponsorBeforeExpiry, 'failed early close cannot pay the sponsor');
      await waitForSlot(connection, state.retentionSlot, 60_000);
      const sponsorBefore = await connection.getBalance(rentPayer, 'confirmed');
      await program.methods.closeReferralPlayBetV4()
        .accountsStrict({ playBetV4, rentPayer }).rpc();
      assert.equal(await connection.getBalance(rentPayer, 'confirmed'),
        sponsorBefore + state.rentLamports,
        'permissionless terminal close returns exact account rent to the saved sponsor');
      assert.equal(await connection.getAccountInfo(playBetV4, 'confirmed'), null,
        'the closed PlayBetV4 no longer exists');
    });
} else {
test('V4 Play Balance wagers share direct owner volume and settle or refund without a wallet signature',
  { timeout: 720_000 }, async () => {
    const provider = anchor.AnchorProvider.env();
    provider.opts.commitment = 'confirmed';
    provider.opts.preflightCommitment = 'confirmed';
    anchor.setProvider(provider);
    const program = new anchor.Program(idl, provider);
    const connection = provider.connection;
    const admin = provider.wallet.publicKey;
    const operator = Keypair.generate();
    const funder = Keypair.generate();
    const owner = Keypair.generate();
    const otherOwner = Keypair.generate();
    const delegate = Keypair.generate();
    const otherDelegate = Keypair.generate();
    const stranger = Keypair.generate();
    const sponsor = Keypair.generate();
    const wrongSponsor = Keypair.generate();
    const referrer = Keypair.generate();
    const vault = pda(Buffer.from('vault'));
    const exitGuard = pda(Buffer.from('exit_guard'), vault.toBuffer());
    const position = pda(Buffer.from('position'), admin.toBuffer());
    const router = pda(Buffer.from('referral_router_v4'), vault.toBuffer());
    const campaignHash = sha('v4-play-balance-localnet');
    const escrow = pda(Buffer.from('referral_escrow_v4'), campaignHash);
    const epoch = pda(Buffer.from('referral_epoch_v4'), escrow.toBuffer(), u64le(0));
    const play = pda(Buffer.from('play'), owner.publicKey.toBuffer());
    const otherPlay = pda(Buffer.from('play'), otherOwner.publicKey.toBuffer());
    const session = pda(Buffer.from('play_session'), owner.publicKey.toBuffer());
    const otherSession = pda(Buffer.from('play_session'), otherOwner.publicKey.toBuffer());
    const binding = pda(Buffer.from('referral_binding'), owner.publicKey.toBuffer());
    const otherBinding = pda(Buffer.from('referral_binding'), otherOwner.publicKey.toBuffer());
    const ownerVolume = pda(Buffer.from('referral_owner_epoch_v4'), escrow.toBuffer(),
      u64le(0), owner.publicKey.toBuffer());
    const otherOwnerVolume = pda(Buffer.from('referral_owner_epoch_v4'), escrow.toBuffer(),
      u64le(0), otherOwner.publicKey.toBuffer());
    const loader = new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111');
    const programData = PublicKey.findProgramAddressSync([programId.toBuffer()], loader)[0];
    const seeds = Array(6);
    seeds[5] = randomBytes(32);
    for (let index = 4; index >= 0; index -= 1) seeds[index] = sha(seeds[index + 1]);
    const stake = 400_000_000;
    const otherStake = 1_000_000_000;
    const legacyStake = 10_000_000;
    const refundableStake = 100_000_000;

    await program.methods.initializeVault(operator.publicKey, funder.publicKey, [...sha(seeds[0])], 25)
      .accountsStrict({ vault, programData, admin, payer: admin,
        systemProgram: SystemProgram.programId }).rpc();
    await program.methods.initializeExitGuard().accountsStrict({ vault, exitGuard, admin,
      payer: admin, systemProgram: SystemProgram.programId }).rpc();
    await program.methods.deposit(bn(5 * LAMPORTS_PER_SOL), bn(5 * LAMPORTS_PER_SOL))
      .accountsStrict({ vault, position, staker: admin,
        systemProgram: SystemProgram.programId }).rpc();
    await provider.sendAndConfirm(new Transaction().add(
      SystemProgram.transfer({ fromPubkey: admin, toPubkey: operator.publicKey,
        lamports: 5_100_000_000 }),
      SystemProgram.transfer({ fromPubkey: admin, toPubkey: funder.publicKey,
        lamports: 100_000_000 }),
      SystemProgram.transfer({ fromPubkey: admin, toPubkey: owner.publicKey,
        lamports: 3_000_000_000 }),
      SystemProgram.transfer({ fromPubkey: admin, toPubkey: otherOwner.publicKey,
        lamports: 1_200_000_000 }),
      SystemProgram.transfer({ fromPubkey: admin, toPubkey: sponsor.publicKey,
        lamports: 100_000_000 }),
      SystemProgram.transfer({ fromPubkey: admin, toPubkey: wrongSponsor.publicKey,
        lamports: 10_000_000 }),
      SystemProgram.transfer({ fromPubkey: admin, toPubkey: referrer.publicKey,
        lamports: 1_000_000 }),
    ));
    await program.methods.fundOperatorBond(bn(5 * LAMPORTS_PER_SOL))
      .accountsStrict({ vault, operator: operator.publicKey,
        systemProgram: SystemProgram.programId }).signers([operator]).rpc();
    await program.methods.bindReferrer(referrer.publicKey)
      .accountsStrict({ binding, owner: owner.publicKey,
        systemProgram: SystemProgram.programId }).signers([owner]).rpc();
    await program.methods.bindReferrer(referrer.publicKey)
      .accountsStrict({ binding: otherBinding, owner: otherOwner.publicKey,
        systemProgram: SystemProgram.programId }).signers([otherOwner]).rpc();
    const sessionExpiry = (await connection.getSlot('confirmed')) + 5_000;
    await program.methods.fundAndAuthorizePlay(bn(2_000_000_000), delegate.publicKey,
      bn(sessionExpiry), bn(stake), bn(2_000_000_000))
      .accountsStrict({ play, session, owner: owner.publicKey,
        systemProgram: SystemProgram.programId }).signers([owner]).rpc();
    await program.methods.fundAndAuthorizePlay(bn(otherStake), otherDelegate.publicKey,
      bn(sessionExpiry), bn(otherStake), bn(otherStake))
      .accountsStrict({ play: otherPlay, session: otherSession, owner: otherOwner.publicKey,
        systemProgram: SystemProgram.programId }).signers([otherOwner]).rpc();
    await program.methods.initializeReferralRouterV4()
      .accountsStrict({ vault, router, admin, payer: admin,
        systemProgram: SystemProgram.programId }).rpc();
    const start = (await connection.getSlot('confirmed')) + 100;
    const epochLength = 2_000;
    await program.methods.initializeReferralEscrowV4([...campaignHash], [...sha('v4-play-policy')],
      bn(start), bn(epochLength), 100, 10_000, bn(50_000_000), bn(50_000_000),
      bn(1_000_000), bn(20_000_000), bn(100))
      .accountsStrict({ vault, escrow, admin, payer: admin,
        systemProgram: SystemProgram.programId }).rpc();
    await program.methods.openReferralEpochV4(bn(0))
      .accountsStrict({ escrow, epoch, payer: funder.publicKey,
        systemProgram: SystemProgram.programId }).signers([funder]).rpc();
    await program.methods.fundReferralEscrowV4(bn(50_000_000))
      .accountsStrict({ escrow, funder: funder.publicKey,
        systemProgram: SystemProgram.programId }).signers([funder]).rpc();
    await program.methods.activateReferralEscrowV4()
      .accountsStrict({ router, escrow, epoch, admin }).rpc();
    console.log('V4 localnet: campaign activated');
    await waitForSlot(connection, start + 2);
    const idlBytes = readFileSync(process.env.CONTRACT_TEST_IDL_PATH ??
      new URL('../target/idl/crash_bankroll.json', import.meta.url));
    const programDataInfo = await connection.getAccountInfo(programData, 'finalized');
    assert.ok(programDataInfo, 'localnet ProgramData must exist before the mixed scan');
    const mixedGateway = await SourceOnlyMixedV4SettlementGateway.create(
      connection, programId, { network: 'localnet', allowLocalnet: true,
        programDataSha256: sha(programDataInfo.data).toString('hex'),
        idlSha256: sha(idlBytes).toString('hex'), candidateIdlBytes: idlBytes });
    await mixedGateway.assertUnopenedRoundScans('0',
      String(await connection.getSlot('confirmed')));

    const openRound = async (id, duration = 80) => {
      if (id > 0) {
        const guard = await program.account.exitGuard.fetch(exitGuard);
        await waitForSlot(connection, guard.nextRoundEarliestSlot.toNumber());
      }
      const round = pda(Buffer.from('round'), u64le(id));
      const roundStart = (await connection.getSlot('confirmed')) + 120;
      await program.methods.openRound(bn(id), bn(roundStart), bn(duration))
        .accountsStrict({ vault, exitGuard, round, operator: operator.publicKey,
          systemProgram: SystemProgram.programId }).signers([operator]).rpc();
      return { round, roundStart, duration,
        playBet: pda(Buffer.from('play_bet_v4'), round.toBuffer(), owner.publicKey.toBuffer()),
        otherBet: pda(Buffer.from('play_bet_v4'), round.toBuffer(), otherOwner.publicKey.toBuffer()) };
    };
    const playPlacement = (roundInfo, betAddress, playAddress, sessionAddress, bindingAddress,
      volumeAddress, signer, amount = stake, signerSponsor = sponsor) =>
      program.methods.placeReferralPlayBetV4(bn(amount),
        roundInfo.duration >= 80 ? 30_000 : 15_000)
        .accountsStrict({ vault, round: roundInfo.round, play: playAddress,
          session: sessionAddress, router, escrow, epoch, binding: bindingAddress,
          referrer: referrer.publicKey, ownerVolume: volumeAddress,
          playBetV4: betAddress, delegate: signer.publicKey,
          sponsor: signerSponsor.publicKey, systemProgram: SystemProgram.programId })
        .signers([signer, signerSponsor]).rpc();
    const terminalAccounts = (roundInfo, betAddress, playAddress, volumeAddress) => ({
      vault, exitGuard, round: roundInfo.round, playBetV4: betAddress, play: playAddress,
      escrow, epoch, ownerVolume: volumeAddress,
    });
    const reveal = async (roundInfo, id) => {
      await waitForSlot(connection, roundInfo.roundStart + roundInfo.duration + 2);
      await program.methods.captureEntropy()
        .accountsStrict({ round: roundInfo.round, slotHashes: SYSVAR_SLOT_HASHES_PUBKEY }).rpc();
      await program.methods.revealRound([...seeds[id]])
        .accountsStrict({ vault, round: roundInfo.round }).rpc();
      return program.account.round.fetch(roundInfo.round);
    };

    let playWin = false;
    let playLosses = 0;
    let winningPayout = 0;
    let roundId = 0;
    for (; roundId < 4 && !playWin; roundId += 1) {
      const current = await openRound(roundId);
      if (roundId === 0) console.log('V4 localnet: round zero opened');
      const beforePlay = await program.account.playAccount.fetch(play);
      const beforeVault = await connection.getBalance(vault, 'confirmed');
      if (roundId === 0) {
        await assert.rejects(playPlacement(current, current.playBet, play, session,
          otherBinding, ownerVolume, delegate),
        'another owner’s binding cannot authorize the delegated wager');
        await assert.rejects(playPlacement(current, current.playBet, play, session,
          binding, ownerVolume, stranger), /InvalidPlaySession/,
        'an unrelated signer cannot spend the Play Balance');
        assert.equal((await program.account.playAccount.fetch(play)).balance.toNumber(),
          beforePlay.balance.toNumber());
        assert.equal(await connection.getBalance(vault, 'confirmed'), beforeVault,
          'failed referral placement cannot move principal');
      }
      const sponsorBefore = await connection.getBalance(sponsor.publicKey, 'confirmed');
      await playPlacement(current, current.playBet, play, session,
        binding, ownerVolume, delegate);
      if (roundId === 0) console.log('V4 localnet: round-zero Play Bet placed');
      const sponsorAfter = await connection.getBalance(sponsor.publicKey, 'confirmed');
      assert.ok(sponsorAfter < sponsorBefore, 'sponsor funded PlayBetV4 rent');
      const placed = await program.account.playBetV4.fetch(current.playBet);
      assert.equal(placed.player.toBase58(), owner.publicKey.toBase58());
      assert.equal(placed.delegate.toBase58(), delegate.publicKey.toBase58());
      assert.equal(placed.rentPayer.toBase58(), sponsor.publicKey.toBase58());
      assert.equal(placed.escrow.toBase58(), escrow.toBase58());
      assert.equal(placed.referrer.toBase58(), referrer.publicKey.toBase58());
      assert.equal((await program.account.playAccount.fetch(play)).balance.toNumber(),
        beforePlay.balance.toNumber() - stake);
      if (roundId === 0) {
        const otherPlacement = () => program.methods.placeReferralPlayBetV4(bn(otherStake), 10_103)
          .accountsStrict({ vault, round: current.round, play: otherPlay,
            session: otherSession, router, escrow, epoch, binding: otherBinding,
            referrer: referrer.publicKey, ownerVolume: otherOwnerVolume,
            playBetV4: current.otherBet, delegate: otherDelegate.publicKey,
            sponsor: sponsor.publicKey, systemProgram: SystemProgram.programId })
          .signers([otherDelegate, sponsor]).rpc();
        await otherPlacement();
        const directBet = pda(Buffer.from('bet_v4'), current.round.toBuffer(),
          owner.publicKey.toBuffer(), u64le(7));
        await program.methods.placeReferralBetV4(bn(7), bn(stake), 10_103)
          .accountsStrict({ vault, round: current.round, router, escrow, epoch, binding,
            referrer: referrer.publicKey, ownerVolume, bet: directBet,
            player: owner.publicKey, systemProgram: SystemProgram.programId })
          .signers([owner]).rpc();
        const cohort = await program.account.referralEpochV4.fetch(epoch);
        assert.equal(cohort.ownerCount.toNumber(), 2,
          'direct and Play wagers for the same owner use one OwnerEpochVolumeV4');
        assert.equal(cohort.openBets.toNumber(), 3);
        assert.equal(cohort.pendingStake.toString(), String(2 * stake + otherStake));
        assert.equal((await program.account.ownerEpochVolumeV4.fetch(ownerVolume)).pendingStake.toString(),
          String(2 * stake));
        const walletBet = pda(Buffer.from('bet'), current.round.toBuffer(),
          owner.publicKey.toBuffer(), u64le(9));
        const legacyPlayBet = pda(Buffer.from('play_bet'), current.round.toBuffer(),
          owner.publicKey.toBuffer());
        await program.methods.placeBet(bn(9), bn(legacyStake), 10_103)
          .accountsStrict({ vault, round: current.round, bet: walletBet,
            player: owner.publicKey, systemProgram: SystemProgram.programId })
          .signers([owner]).rpc();
        await program.methods.placePlayBet(bn(legacyStake), 10_103)
          .accountsStrict({ vault, round: current.round, play, session,
            playBet: legacyPlayBet, delegate: delegate.publicKey,
            sponsor: sponsor.publicKey, systemProgram: SystemProgram.programId })
          .signers([delegate, sponsor]).rpc();
      }
      await waitForSlot(connection, current.roundStart + 2);
      if (roundId === 0) console.log('V4 localnet: first flight started');
      await assert.rejects(program.methods.requestReferralPlayCashoutV4()
        .accountsStrict({ round: current.round, playBetV4: current.playBet,
          session, authority: stranger.publicKey, sponsor: sponsor.publicKey })
        .signers([stranger, sponsor]).rpc(), /InvalidPlaySession/);
      if (roundId === 0) {
        await program.methods.revokePlaySession()
          .accountsStrict({ session, owner: owner.publicKey })
          .signers([owner]).rpc();
        console.log('V4 localnet: owner revoked delegate');
        await assert.rejects(program.methods.requestReferralPlayCashoutV4()
          .accountsStrict({ round: current.round, playBetV4: current.playBet,
            session, authority: delegate.publicKey, sponsor: sponsor.publicKey })
          .signers([delegate, sponsor]).rpc(), /PlaySessionExpired/,
        'the revoked delegate cannot cash out');
        const candidate = await prepareV4OwnerCashout({ connection, programId,
          owner: owner.publicKey, roundId: BigInt(roundId),
          expectedGenesisHash: await connection.getGenesisHash(),
          programDataSha256: sha(programDataInfo.data).toString('hex'),
          idlSha256: sha(idlBytes).toString('hex'), idlBytes });
        console.log('V4 localnet: owner fallback prepared');
        assert.equal(candidate.position.kind, 'present');
        assert.equal(candidate.position.outcome, 'open');
        const signature = await connection.sendTransaction(candidate.transaction,
          [owner], { skipPreflight: false, preflightCommitment: 'confirmed' });
        const confirmation = await connection.confirmTransaction({ signature,
          blockhash: candidate.transaction.recentBlockhash,
          lastValidBlockHeight: candidate.lastValidBlockHeight }, 'confirmed');
        assert.equal(confirmation.value.err, null,
          'the owner fallback must land after delegate revocation');
        await program.methods.authorizePlaySession(delegate.publicKey,
          bn(sessionExpiry), bn(stake), bn(2_000_000_000))
          .accountsStrict({ play, session, owner: owner.publicKey,
            systemProgram: SystemProgram.programId }).signers([owner]).rpc();
      } else {
        await program.methods.requestReferralPlayCashoutV4()
          .accountsStrict({ round: current.round, playBetV4: current.playBet,
            session, authority: delegate.publicKey, sponsor: sponsor.publicKey })
          .signers([delegate, sponsor]).rpc();
      }
      const requested = (await program.account.playBetV4.fetch(current.playBet)).requestedBps;
      assert.ok(requested > 10_000 && requested <= 30_000);
      if (roundId === 0) {
        await waitForSlot(connection, current.roundStart + 6);
        await assert.rejects(program.methods.requestReferralPlayCashoutV4()
          .accountsStrict({ round: current.round, playBetV4: current.otherBet,
            session: otherSession, authority: otherDelegate.publicKey,
            sponsor: sponsor.publicKey }).signers([otherDelegate, sponsor]).rpc(),
        /TargetExceeded/, 'the on-chain slot quote enforces a narrow cashout cap');
      }
      const revealed = await reveal(current, roundId);
      const payout = requested <= revealed.crashBps
        ? Math.floor(stake * requested / 10_000) : 0;
      if (roundId === 0) {
        const scan = await mixedGateway.scanRound(String(roundId));
        assert.equal(scan.action, 'settle');
        assert.equal(scan.outstandingBets, '5');
        assert.equal(scan.bets.filter((bet) => bet.kind === 'referral-play-v4').length, 2);
        assert.equal(scan.bets.filter((bet) => bet.kind === 'referral-v4').length, 1);
        assert.equal(scan.bets.filter((bet) => bet.kind === 'wallet').length, 1);
        assert.equal(scan.bets.filter((bet) => bet.kind === 'play').length, 1);
        const prepared = await mixedGateway.prepareNextBatch(scan);
        assert.equal(prepared.length, 4);
        assert.deepEqual(prepared.map((bet) => bet.betAddress),
          scan.bets.slice(0, 4).map((bet) => bet.address));
        const main = prepared.find((bet) => bet.betAddress === current.playBet.toBase58());
        if (main) assert.equal(main.expectedPayoutLamports, BigInt(payout));
        assert.ok(prepared.every((bet) => bet.instruction.programId.equals(programId)));
      }
      await assert.rejects(program.methods.settleReferralPlayBetV4(bn(payout + 1))
        .accountsStrict(terminalAccounts(current, current.playBet, play, ownerVolume)).rpc(),
      /InvalidExpectedPayout/, 'the keeper cannot choose a different payout');
      await program.methods.settleReferralPlayBetV4(bn(payout))
        .accountsStrict(terminalAccounts(current, current.playBet, play, ownerVolume)).rpc();
      assert.equal((await program.account.playAccount.fetch(play)).balance.toNumber(),
        beforePlay.balance.toNumber() - stake - (roundId === 0 ? legacyStake : 0) + payout);
      const settled = await program.account.playBetV4.fetch(current.playBet);
      assert.equal(settled.payout.toNumber(), payout);
      assert.equal(settled.settled, true);
      playWin = payout > 0;
      if (playWin) winningPayout = payout;
      else playLosses += 1;
      if (roundId === 0) {
        const afterMain = await mixedGateway.scanRound(String(roundId));
        assert.equal(afterMain.outstandingBets, '4');
        const remaining = await mixedGateway.prepareNextBatch(afterMain);
        assert.equal(remaining.length, 4);
        const kinds = new Set(remaining.map((bet) => bet.kind));
        assert.ok(kinds.has('wallet') && kinds.has('play') &&
          kinds.has('referral-v4') && kinds.has('referral-play-v4'));
        assert.ok(remaining.every((bet) => bet.expectedPayoutLamports === 0n));
        const auditUrl = new URL(connection.rpcEndpoint);
        auditUrl.hostname = auditUrl.hostname === '127.0.0.1'
          ? 'localhost' : '127.0.0.1';
        const receiptRpcs = [connection,
          new Connection(auditUrl.toString(), 'finalized')];
        const directory = mkdtempSync(join(tmpdir(), 'parabola-v4-mixed-journal-'));
        const journalPath = join(directory, 'settlement.sqlite');
        const journalKey = randomBytes(32);
        const leaseHolder = randomBytes(16).toString('hex');
        const executor = (store) => new SourceOnlyMixedV4SettlementExecutor({
          planner: mixedGateway, store, operator,
          assertLease: () => store.ownsLease('operator', leaseHolder),
          receiptRpcs,
        });
        try {
          const firstStore = new EngineStore(journalPath, journalKey);
          let first;
          try {
            firstStore.acquireLease('operator', leaseHolder, 30_000);
            first = await executor(firstStore).runOnce(String(roundId));
            assert.ok(['submitted', 'submission_unknown'].includes(first.kind));
            const pending = firstStore.db.prepare(`SELECT signature,status,action
              FROM mixed_v4_settlement_attempts`).get();
            assert.equal(pending.signature, first.signature);
            assert.equal(pending.status, 'pending');
            assert.equal(pending.action, 'settle');
          } finally {
            firstStore.releaseLease('operator', leaseHolder);
            firstStore.close();
          }
          const secondStore = new EngineStore(journalPath, journalKey);
          try {
            secondStore.acquireLease('operator', leaseHolder, 30_000);
            const restarted = executor(secondStore);
            let receipt;
            for (let attempt = 0; attempt < 40; attempt += 1) {
              secondStore.renewLease('operator', leaseHolder, 30_000);
              receipt = await restarted.runOnce(String(roundId));
              if (receipt.kind === 'finalized_success') break;
              assert.ok(['pending', 'submitted', 'submission_unknown']
                .includes(receipt.kind));
              assert.equal(receipt.signature, first.signature);
              await delay(500);
            }
            assert.equal(receipt?.kind, 'finalized_success');
            assert.equal(receipt.signature, first.signature,
              'restart must reconcile the same signed settlement attempt');
          } finally {
            secondStore.releaseLease('operator', leaseHolder);
            secondStore.close();
          }
        } finally { rmSync(directory, { recursive: true, force: true }); }
        assert.equal((await program.account.round.fetch(current.round))
          .outstandingBets.toString(), '0',
        'the durable mixed sender must settle all four bet generations');
      }
      assert.equal((await program.account.referralEscrowV4.fetch(escrow)).pendingBets.toNumber(), 0);
    }
    assert.equal(playWin, true, 'a bounded sequence must exercise a Play Balance win');
    assert.ok(winningPayout > stake);
    let cohort = await program.account.referralEpochV4.fetch(epoch);
    const settledBeforeRefund = balance(cohort.settledVolume);
    const feesBeforeRefund = balance(cohort.earnedFees);
    assert.equal(settledBeforeRefund,
      BigInt(stake) * BigInt(1 + roundId) + BigInt(otherStake));
    assert.equal(feesBeforeRefund, BigInt(3_500_000 + 1_000_000 * playLosses));
    assert.equal((await program.account.ownerEpochVolumeV4.fetch(ownerVolume)).settledVolume.toString(),
      String(stake * (1 + roundId)));
    assert.equal((await program.account.ownerEpochVolumeV4.fetch(otherOwnerVolume)).settledVolume.toString(),
      String(otherStake));

    const cancelled = await openRound(roundId, 30);
    await program.methods.fundPlay(bn(refundableStake))
      .accountsStrict({ play: otherPlay, owner: otherOwner.publicKey,
        systemProgram: SystemProgram.programId }).signers([otherOwner]).rpc();
    await program.methods.revokePlaySession()
      .accountsStrict({ session: otherSession, owner: otherOwner.publicKey })
      .signers([otherOwner]).rpc();
    await assert.rejects(program.methods.placeReferralPlayBetV4(bn(refundableStake), 15_000)
      .accountsStrict({ vault, round: cancelled.round, play: otherPlay,
        session: otherSession, router, escrow, epoch, binding: otherBinding,
        referrer: referrer.publicKey, ownerVolume: otherOwnerVolume,
        playBetV4: cancelled.otherBet, delegate: otherDelegate.publicKey,
        sponsor: sponsor.publicKey, systemProgram: SystemProgram.programId })
      .signers([otherDelegate, sponsor]).rpc(), /PlaySessionExpired/,
    'revoked delegate cannot start another tagged wager');
    const shortExpiry = (await connection.getSlot('confirmed')) + 3;
    await program.methods.authorizePlaySession(otherDelegate.publicKey, bn(shortExpiry),
      bn(stake), bn(stake))
      .accountsStrict({ play: otherPlay, session: otherSession,
        owner: otherOwner.publicKey, systemProgram: SystemProgram.programId })
      .signers([otherOwner]).rpc();
    await assert.rejects(program.methods.placeReferralPlayBetV4(bn(refundableStake), 15_000)
      .accountsStrict({ vault, round: cancelled.round, play: otherPlay,
        session: otherSession, router, escrow, epoch, binding: otherBinding,
        referrer: referrer.publicKey, ownerVolume: otherOwnerVolume,
        playBetV4: cancelled.otherBet, delegate: otherDelegate.publicKey,
        sponsor: sponsor.publicKey, systemProgram: SystemProgram.programId })
      .signers([otherDelegate, sponsor]).rpc(), /PlaySessionExpired|InsufficientPlayBalance/,
    'a session shorter than the flight cannot tag another wager');
    const playBalanceBeforeRefund = (await program.account.playAccount.fetch(play)).balance.toNumber();
    await playPlacement(cancelled, cancelled.playBet, play, session,
      binding, ownerVolume, delegate, refundableStake);
    assert.equal((await program.account.referralEscrowV4.fetch(escrow)).pendingBets.toNumber(), 1);
    await assert.rejects(program.methods.closeReferralPlayBetV4()
      .accountsStrict({ playBetV4: cancelled.playBet, rentPayer: sponsor.publicKey }).rpc(),
    /BetNotSettled/);
    await waitForSlot(connection, cancelled.roundStart + cancelled.duration + 1 + 450 + 160 + 1);
    await program.methods.cancelRound().accountsStrict({ vault, round: cancelled.round }).rpc();
    const refundScan = await mixedGateway.scanRound(String(roundId));
    assert.equal(refundScan.action, 'refund');
    assert.equal(refundScan.outstandingBets, '1');
    const refundBatch = await mixedGateway.prepareNextBatch(refundScan);
    assert.equal(refundBatch.length, 1);
    assert.equal(refundBatch[0].kind, 'referral-play-v4');
    assert.equal(refundBatch[0].betAddress, cancelled.playBet.toBase58());
    assert.equal(refundBatch[0].expectedPayoutLamports, BigInt(refundableStake));
    await program.methods.refundReferralPlayBetV4()
      .accountsStrict(terminalAccounts(cancelled, cancelled.playBet, play, ownerVolume)).rpc();
    assert.equal((await program.account.playAccount.fetch(play)).balance.toNumber(),
      playBalanceBeforeRefund, 'cancelled stake is automatically credited back to Play Balance');
    cohort = await program.account.referralEpochV4.fetch(epoch);
    assert.equal(balance(cohort.settledVolume), settledBeforeRefund);
    assert.equal(balance(cohort.earnedFees), feesBeforeRefund);
    assert.equal(cohort.pendingStake.toString(), '0');
    assert.equal(cohort.openBets.toNumber(), 0);
    assert.equal((await program.account.referralEscrowV4.fetch(escrow)).pendingBets.toNumber(), 0);
    await assert.rejects(program.methods.closeReferralPlayBetV4()
      .accountsStrict({ playBetV4: cancelled.playBet, rentPayer: wrongSponsor.publicKey }).rpc(),
    /InvalidAuthority|ConstraintAddress/,
    'only the saved sponsor can receive PlayBetV4 rent');
    await assert.rejects(program.methods.closeReferralPlayBetV4()
      .accountsStrict({ playBetV4: cancelled.playBet, rentPayer: sponsor.publicKey }).rpc(),
    /PlayBetRetention/, 'terminal rent cannot be reclaimed before the retention period');

    await program.methods.closeReferralAccrualV4().accountsStrict({ router, escrow, admin }).rpc();
    await waitForSlot(connection, start + epochLength + 33);
    await program.methods.publishReferralEpochV4(bn(0), bn(feesBeforeRefund))
      .accountsStrict({ escrow, epoch }).rpc();
    await program.methods.finalizeOwnerAwardV4()
      .accountsStrict({ escrow, epoch, ownerVolume }).rpc();
    await program.methods.finalizeOwnerAwardV4()
      .accountsStrict({ escrow, epoch, ownerVolume: otherOwnerVolume }).rpc();
    await assert.rejects(program.methods.finalizeOwnerAwardV4()
      .accountsStrict({ escrow, epoch, ownerVolume }).rpc(), /InvalidReferralAward/);
    const awardedA = (await program.account.ownerEpochVolumeV4.fetch(ownerVolume)).awardAmount.toNumber();
    const awardedB = (await program.account.ownerEpochVolumeV4.fetch(otherOwnerVolume)).awardAmount.toNumber();
    assert.ok(awardedA >= 1_000_000 && awardedB >= 1_000_000);
    const referrerBefore = await connection.getBalance(referrer.publicKey, 'confirmed');
    await program.methods.claimOwnerAwardV4()
      .accountsStrict({ escrow, epoch, ownerVolume, referrer: referrer.publicKey }).rpc();
    await program.methods.claimOwnerAwardV4()
      .accountsStrict({ escrow, epoch, ownerVolume: otherOwnerVolume,
        referrer: referrer.publicKey }).rpc();
    assert.equal(await connection.getBalance(referrer.publicKey, 'confirmed'),
      referrerBefore + awardedA + awardedB,
      'only the bound referrer receives both owner awards');
    await program.methods.releaseUnallocatedEpochV4().accountsStrict({ escrow, epoch }).rpc();
    await program.methods.finishReferralCloseoutV4().accountsStrict({ escrow }).rpc();
    const campaign = await program.account.referralEscrowV4.fetch(escrow);
    assert.equal(campaign.totalPaid.toNumber(), awardedA + awardedB);
    assert.equal(campaign.pendingBets.toNumber(), 0);
    assert.equal(campaign.potentialLocked.toNumber(), 0);
    assert.equal(campaign.awardReserved.toNumber(), 0);
    if (process.env.CONTRACT_TEST_WARP_STATE_FILE) {
      const account = await connection.getAccountInfo(cancelled.playBet, 'confirmed');
      const terminal = await program.account.playBetV4.fetch(cancelled.playBet);
      assert.ok(account, 'the refunded PlayBetV4 remains open for retention');
      assert.equal(terminal.settled, true);
      assert.equal(terminal.rentPayer.toBase58(), sponsor.publicKey.toBase58());
      const settledSlot = terminal.settledSlot.toNumber();
      const retentionSlot = settledSlot + 216_000;
      const warpSlot = retentionSlot - 50;
      assert.ok(Number.isSafeInteger(retentionSlot));
      writeFileSync(process.env.CONTRACT_TEST_WARP_STATE_FILE,
        JSON.stringify({ playBetV4: cancelled.playBet.toBase58(),
          rentPayer: sponsor.publicKey.toBase58(), rentLamports: account.lamports,
          settledSlot, retentionSlot, warpSlot }), { mode: 0o600 });
    }
  });
}
