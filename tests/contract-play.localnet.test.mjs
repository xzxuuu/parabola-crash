import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import * as anchor from '@coral-xyz/anchor';
import { Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram, SYSVAR_SLOT_HASHES_PUBKEY, Transaction } from '@solana/web3.js';

const idl = JSON.parse(readFileSync(process.env.CONTRACT_TEST_IDL_PATH ?? new URL('../target/idl/crash_bankroll.json', import.meta.url)));
const programId = new PublicKey(idl.address);
const upgradeableLoader = new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111');
const bn = (value) => new anchor.BN(value.toString());
const hash = (bytes) => createHash('sha256').update(bytes).digest();
const pda = (...seeds) => PublicKey.findProgramAddressSync(seeds, programId)[0];

function u64le(value) {
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64LE(BigInt(value));
  return bytes;
}

async function waitForSlot(connection, target, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const slot = await connection.getSlot('confirmed');
    if (slot >= target) return;
    await delay(150);
  }
  throw new Error(`slot ${target} was not reached in time`);
}

async function fundFromMint(provider, recipient, lamports) {
  const before = await provider.connection.getBalance(recipient.publicKey, 'confirmed');
  try {
    await provider.sendAndConfirm(new Transaction().add(SystemProgram.transfer({
      fromPubkey: provider.wallet.publicKey,
      toPubkey: recipient.publicKey,
      lamports,
    })));
  } catch (cause) {
    // A local validator can apply a transfer while its legacy confirmation
    // listener times out. Reconcile the recipient before treating it as lost.
    if (!/not confirmed|unknown if it succeeded/i.test(String(cause))) throw cause;
    for (let attempt = 0; attempt < 150; attempt += 1) {
      if (await provider.connection.getBalance(recipient.publicKey, 'confirmed') >= before + lamports) return;
      await delay(200);
    }
    throw cause;
  }
}

test('localnet scoped play balance, delegated cashout, owner fallback and automatic credit', { timeout: 720_000 }, async () => {
  const provider = anchor.AnchorProvider.env();
  provider.opts.commitment = 'confirmed';
  provider.opts.preflightCommitment = 'confirmed';
  anchor.setProvider(provider);
  const program = new anchor.Program(idl, provider);
  const connection = provider.connection;
  await waitForSlot(connection, (await connection.getSlot('confirmed')) + 3,
    60_000);
  const admin = provider.wallet.publicKey;
  const operator = Keypair.generate();
  const staker = Keypair.generate();
  const owner = Keypair.generate();
  const delegate = Keypair.generate();
  const replacement = Keypair.generate();
  const sponsor = Keypair.generate();
  const attacker = Keypair.generate();
  for (const [account, lamports] of [
    [operator, 2 * LAMPORTS_PER_SOL], [staker, 2 * LAMPORTS_PER_SOL],
    [owner, LAMPORTS_PER_SOL], [sponsor, LAMPORTS_PER_SOL],
    [attacker, 100_000_000],
  ]) await fundFromMint(provider, account, lamports);
  assert.equal(await connection.getBalance(delegate.publicKey), 0, 'delegate has no SOL');
  assert.equal(await connection.getBalance(replacement.publicKey), 0, 'replacement delegate has no SOL');

  const seed2 = randomBytes(32);
  const seed1 = hash(seed2);
  const commitment = hash(seed1);
  const vault = pda(Buffer.from('vault'));
  const exitGuard = pda(Buffer.from('exit_guard'), vault.toBuffer());
  const programData = PublicKey.findProgramAddressSync([programId.toBuffer()], upgradeableLoader)[0];
  const position = pda(Buffer.from('position'), staker.publicKey.toBuffer());
  const play = pda(Buffer.from('play'), owner.publicKey.toBuffer());
  const session = pda(Buffer.from('play_session'), owner.publicKey.toBuffer());
  await assert.rejects(
    program.methods.initializeVault(operator.publicKey, vault, [...commitment], 25)
      .accountsStrict({ vault, programData, admin, payer: admin, systemProgram: SystemProgram.programId }).rpc(),
    /InvalidAuthority/,
    'a fee recipient equal to the vault would strand accrued fees',
  );
  assert.equal(await connection.getAccountInfo(vault), null, 'rejected configuration creates no vault');
  await assert.rejects(
    program.methods.initializeVault(vault, admin, [...commitment], 25)
      .accountsStrict({ vault, programData, admin, payer: admin, systemProgram: SystemProgram.programId }).rpc(),
    /InvalidAuthority/,
    'an operator equal to the vault could never fund the bond',
  );
  assert.equal(await connection.getAccountInfo(vault), null, 'rejected operator creates no vault');
  await program.methods.initializeVault(operator.publicKey, admin, [...commitment], 25)
    .accountsStrict({ vault, programData, admin, payer: admin, systemProgram: SystemProgram.programId }).rpc();
  await program.methods.initializeExitGuard()
    .accountsStrict({ vault, exitGuard, admin, payer: admin, systemProgram: SystemProgram.programId }).rpc();
  await program.methods.deposit(bn(LAMPORTS_PER_SOL), bn(LAMPORTS_PER_SOL))
    .accountsStrict({ vault, position, staker: staker.publicKey, systemProgram: SystemProgram.programId })
    .signers([staker]).rpc();
  await program.methods.fundOperatorBond(bn(LAMPORTS_PER_SOL))
    .accountsStrict({ vault, operator: operator.publicKey, systemProgram: SystemProgram.programId })
    .signers([operator]).rpc();

  async function nav() {
    const account = await connection.getAccountInfo(vault, 'confirmed');
    const data = program.coder.accounts.decode('vault', account.data);
    const rent = BigInt(await connection.getMinimumBalanceForRentExemption(account.data.length));
    return BigInt(account.lamports) - rent - BigInt(data.unsettledStakes.toString())
      - BigInt(data.accruedFees.toString()) - BigInt(data.operatorBond.toString());
  }
  const openingNav = await nav();
  assert.equal(openingNav, BigInt(LAMPORTS_PER_SOL));

  const firstFunding = 200_000_000;
  await program.methods.fundAndAuthorizePlay(bn(firstFunding), delegate.publicKey,
    bn((await connection.getSlot('confirmed')) + 1_000), bn(50_000_000), bn(50_000_000))
    .accountsStrict({ play, session, owner: owner.publicKey, systemProgram: SystemProgram.programId })
    .signers([owner]).rpc();
  let playState = await program.account.playAccount.fetch(play);
  assert.equal(playState.balance.toNumber(), firstFunding);
  assert.equal(playState.depositCount.toNumber(), 1);
  assert.equal(playState.totalFunded.toNumber(), firstFunding);
  assert.equal(playState.firstDepositAmount.toNumber(), firstFunding);
  const firstDepositSlot = playState.firstDepositSlot.toString();
  assert.equal((await program.account.playSession.fetch(session)).delegate.toBase58(), delegate.publicKey.toBase58());
  assert.equal(await nav(), openingNav, 'player balance never enters LP NAV');
  await assert.rejects(
    program.methods.withdrawPlay(bn(10_000_000))
      .accountsStrict({ play, owner: attacker.publicKey }).signers([attacker]).rpc(),
    /ConstraintSeeds|InvalidPlayAccount/,
  );
  await assert.rejects(
    program.methods.authorizePlaySession(delegate.publicKey,
      bn((await connection.getSlot('confirmed')) + 1_000), bn(50_000_000), bn(40_000_000))
      .accountsStrict({ play, session, owner: owner.publicKey, systemProgram: SystemProgram.programId })
      .signers([owner]).rpc(),
    /InvalidPlaySessionLimits/,
  );
  await program.methods.fundPlay(bn(10_000_000))
    .accountsStrict({ play, owner: owner.publicKey, systemProgram: SystemProgram.programId })
    .signers([owner]).rpc();
  playState = await program.account.playAccount.fetch(play);
  assert.equal(playState.balance.toNumber(), 210_000_000);
  assert.equal(playState.depositCount.toNumber(), 2);
  assert.equal(playState.totalFunded.toNumber(), 210_000_000);
  assert.equal(playState.firstDepositSlot.toString(), firstDepositSlot);
  assert.equal(playState.firstDepositAmount.toNumber(), firstFunding);
  assert.equal(await nav(), openingNav);

  async function openRound(id) {
    const round = pda(Buffer.from('round'), u64le(id));
    const start = (await connection.getSlot('confirmed')) + 35;
    const duration = 60;
    await program.methods.openRound(bn(id), bn(start), bn(duration))
      .accountsStrict({ vault, exitGuard, round, operator: operator.publicKey, systemProgram: SystemProgram.programId })
      .signers([operator]).rpc();
    return { round, playBet: pda(Buffer.from('play_bet'), round.toBuffer(), owner.publicKey.toBuffer()), start, duration };
  }

  async function place(roundInfo, signer, stake = 20_000_000) {
    return program.methods.placePlayBet(bn(stake), 20_000)
      .accountsStrict({ vault, round: roundInfo.round, play, session, playBet: roundInfo.playBet,
        delegate: signer.publicKey, sponsor: sponsor.publicKey, systemProgram: SystemProgram.programId })
      .signers([signer, sponsor]).rpc();
  }

  async function revealAndSettle(roundInfo, seed) {
    await waitForSlot(connection, roundInfo.start + roundInfo.duration + 2);
    await program.methods.captureEntropy()
      .accountsStrict({ round: roundInfo.round, slotHashes: SYSVAR_SLOT_HASHES_PUBKEY }).rpc();
    await program.methods.revealRound([...seed]).accountsStrict({ vault, round: roundInfo.round }).rpc();
    const roundState = await program.account.round.fetch(roundInfo.round);
    const before = (await program.account.playAccount.fetch(play)).balance.toNumber();
    const betBefore = await program.account.playBet.fetch(roundInfo.playBet);
    const expectedPayout = roundState.crashBps >= betBefore.requestedBps
      ? Math.floor(betBefore.stake.toNumber() * betBefore.requestedBps / 10_000) : 0;
    await program.methods.settlePlayBet(bn(expectedPayout))
      .accountsStrict({ vault, exitGuard, round: roundInfo.round, playBet: roundInfo.playBet, play }).rpc();
    const settled = await program.account.playBet.fetch(roundInfo.playBet);
    assert.equal(settled.payout.toNumber(), expectedPayout);
    assert.equal(settled.settled, true);
    assert.equal((await program.account.playAccount.fetch(play)).balance.toNumber(), before + expectedPayout);
    assert.equal((await program.account.playAccount.fetch(play)).depositCount.toNumber(), 2,
      'settlement never masquerades as a referral-eligible deposit');
    await assert.rejects(
      program.methods.closePlayBet()
        .accountsStrict({ playBet: roundInfo.playBet, rentPayer: sponsor.publicKey }).rpc(),
      /PlayBetRetention/,
    );
    return expectedPayout;
  }

  const first = await openRound(0);
  await assert.rejects(place(first, delegate, 60_000_000), /PlaySessionLimit/);
  assert.equal(await connection.getAccountInfo(first.playBet), null, 'failed bet does not consume rent or its PDA');
  const sponsorBeforeBet = await connection.getBalance(sponsor.publicKey, 'confirmed');
  await place(first, delegate);
  assert.ok(await connection.getBalance(sponsor.publicKey, 'confirmed') < sponsorBeforeBet,
    'sponsor advances PlayBet rent while the delegate holds no SOL');
  assert.equal((await program.account.playAccount.fetch(play)).balance.toNumber(), 190_000_000);
  assert.equal((await program.account.playSession.fetch(session)).usedStake.toNumber(), 20_000_000);
  assert.equal(await nav(), openingNav, 'unsettled wager remains outside LP NAV');
  await assert.rejects(place(first, delegate), 'one player cannot open two PlayBets in one round');
  await waitForSlot(connection, first.start + 2);
  await assert.rejects(
    program.methods.requestPlayCashout()
      .accountsStrict({ round: first.round, playBet: first.playBet, session,
        authority: attacker.publicKey, sponsor: sponsor.publicKey })
      .signers([attacker, sponsor]).rpc(),
    /InvalidPlaySession/,
  );
  await program.methods.requestPlayCashout()
    .accountsStrict({ round: first.round, playBet: first.playBet, session,
      authority: delegate.publicKey, sponsor: sponsor.publicKey })
    .signers([delegate, sponsor]).rpc();
  assert.ok((await program.account.playBet.fetch(first.playBet)).requestedBps > 10_000);
  await revealAndSettle(first, seed1);
  assert.equal((await program.account.vault.fetch(vault)).unsettledStakes.toNumber(), 0);

  const exit = await program.account.exitGuard.fetch(exitGuard);
  await waitForSlot(connection, exit.nextRoundEarliestSlot.toNumber());
  const second = await openRound(1);
  await assert.rejects(place(second, delegate, 40_000_000), /PlaySessionLimit/,
    'gross wagers cannot exceed the owner-approved session budget');
  await program.methods.revokePlaySession()
    .accountsStrict({ session, owner: owner.publicKey }).signers([owner]).rpc();
  assert.equal((await program.account.playSession.fetch(session)).active, false);
  await assert.rejects(place(second, delegate), /PlaySessionExpired/);
  await program.methods.authorizePlaySession(replacement.publicKey,
    bn((await connection.getSlot('confirmed')) + 1_000), bn(30_000_000), bn(60_000_000))
    .accountsStrict({ play, session, owner: owner.publicKey, systemProgram: SystemProgram.programId })
    .signers([owner]).rpc();
  await assert.rejects(place(second, delegate), /InvalidPlaySession/);
  await place(second, replacement);
  await program.methods.revokePlaySession()
    .accountsStrict({ session, owner: owner.publicKey }).signers([owner]).rpc();
  await waitForSlot(connection, second.start + 2);
  await assert.rejects(
    program.methods.requestPlayCashout()
      .accountsStrict({ round: second.round, playBet: second.playBet, session,
        authority: replacement.publicKey, sponsor: sponsor.publicKey })
      .signers([replacement, sponsor]).rpc(),
    /PlaySessionExpired/,
  );
  await program.methods.requestPlayCashout()
    .accountsStrict({ round: second.round, playBet: second.playBet, session,
      authority: owner.publicKey, sponsor: sponsor.publicKey })
    .signers([owner, sponsor]).rpc();
  await revealAndSettle(second, seed2);

  // Cancellation uses the same immutable PlayAccount destination. A recorded
  // cashout receives its requested payout from the fully slashed operator
  // reserve even though the secret outcome was never revealed.
  const secondExit = await program.account.exitGuard.fetch(exitGuard);
  await waitForSlot(connection, secondExit.nextRoundEarliestSlot.toNumber());
  await program.methods.authorizePlaySession(delegate.publicKey,
    bn((await connection.getSlot('confirmed')) + 1_000), bn(20_000_000), bn(20_000_000))
    .accountsStrict({ play, session, owner: owner.publicKey, systemProgram: SystemProgram.programId })
    .signers([owner]).rpc();
  const third = await openRound(2);
  await place(third, delegate);
  const withdrawableDuringFlight = (await program.account.playAccount.fetch(play)).balance.toNumber();
  await program.methods.withdrawPlay(bn(withdrawableDuringFlight))
    .accountsStrict({ play, owner: owner.publicKey }).signers([owner]).rpc();
  assert.equal((await program.account.playAccount.fetch(play)).balance.toNumber(), 0,
    'withdrawal can drain available funds while the active stake stays in the Vault');
  assert.equal((await program.account.vault.fetch(vault)).unsettledStakes.toNumber(), 20_000_000);
  await assert.rejects(
    program.methods.withdrawPlay(bn(1))
      .accountsStrict({ play, owner: owner.publicKey }).signers([owner]).rpc(),
    /InsufficientPlayBalance/,
    'active stake cannot be withdrawn from the PlayAccount',
  );
  await waitForSlot(connection, third.start + 2);
  await program.methods.requestPlayCashout()
    .accountsStrict({ round: third.round, playBet: third.playBet, session,
      authority: delegate.publicKey, sponsor: sponsor.publicKey })
    .signers([delegate, sponsor]).rpc();
  const requestedRefundBps = (await program.account.playBet.fetch(third.playBet)).requestedBps;
  assert.ok(requestedRefundBps > 10_000);
  await waitForSlot(connection, third.start + third.duration + 42);
  await assert.rejects(
    program.methods.requestPlayCashout()
      .accountsStrict({ round: third.round, playBet: third.playBet, session,
        authority: delegate.publicKey, sponsor: sponsor.publicKey })
      .signers([delegate, sponsor]).rpc(),
    /OutsideFlight/,
    'a session signature cannot backdate a cashout after the end slot',
  );
  await assert.rejects(
    program.methods.cancelRound().accountsStrict({ vault, round: third.round }).rpc(),
    /TimeoutNotReached/,
    'uncaptured entropy remains recoverable after the former cancellation deadline',
  );
  await waitForSlot(connection, third.start + third.duration + 612, 360_000);
  const bondBeforeCancel = (await program.account.vault.fetch(vault)).operatorBond.toNumber();
  await program.methods.cancelRound().accountsStrict({ vault, round: third.round }).rpc();
  assert.equal((await program.account.vault.fetch(vault)).operatorBond.toNumber(), bondBeforeCancel - 40_000_000);
  const beforeRefund = (await program.account.playAccount.fetch(play)).balance.toNumber();
  await program.methods.refundPlayBet()
    .accountsStrict({ vault, exitGuard, round: third.round, playBet: third.playBet, play }).rpc();
  const refunded = await program.account.playBet.fetch(third.playBet);
  const expectedRefund = Math.floor(20_000_000 * requestedRefundBps / 10_000);
  assert.equal(refunded.payout.toNumber(), expectedRefund);
  assert.equal((await program.account.playAccount.fetch(play)).balance.toNumber(), beforeRefund + expectedRefund);
  assert.equal((await program.account.playAccount.fetch(play)).depositCount.toNumber(), 2);
  assert.equal((await program.account.vault.fetch(vault)).unsettledStakes.toNumber(), 0);

  const remaining = (await program.account.playAccount.fetch(play)).balance.toNumber();
  await program.methods.withdrawPlay(bn(remaining))
    .accountsStrict({ play, owner: owner.publicKey }).signers([owner]).rpc();
  const finalPlay = await program.account.playAccount.fetch(play);
  assert.equal(finalPlay.balance.toNumber(), 0);
  assert.equal(finalPlay.depositCount.toNumber(), 2);
  assert.equal(finalPlay.totalFunded.toNumber(), 210_000_000);
  assert.equal(finalPlay.firstDepositSlot.toString(), firstDepositSlot);
});
