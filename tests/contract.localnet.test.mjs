import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import * as anchor from '@coral-xyz/anchor';
import { Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram, SYSVAR_SLOT_HASHES_PUBKEY, Transaction } from '@solana/web3.js';
import { crashPointBps, roundDigest } from '../packages/fairness/src/index.ts';

const idl = JSON.parse(readFileSync(process.env.CONTRACT_TEST_IDL_PATH ?? new URL('../packages/idl/crash_bankroll.json', import.meta.url)));
const programId = new PublicKey(idl.address);
const upgradeableLoader = new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111');
const bn = (value) => new anchor.BN(value.toString());

function u64le(value) {
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64LE(BigInt(value));
  return bytes;
}

function pda(...seeds) {
  return PublicKey.findProgramAddressSync(seeds, programId)[0];
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest();
}

function slotHashAt(data, targetSlot) {
  assert.ok(data.length >= 8, 'SlotHashes sysvar has a count');
  const count = Number(data.readBigUInt64LE(0));
  assert.ok(count <= 512 && data.length >= 8 + count * 40, 'SlotHashes sysvar layout is valid');
  for (let index = 0; index < count; index += 1) {
    const offset = 8 + index * 40;
    if (data.readBigUInt64LE(offset) === BigInt(targetSlot)) {
      return Buffer.from(data.subarray(offset + 8, offset + 40));
    }
  }
  throw new Error(`target slot ${targetSlot} is absent from SlotHashes`);
}

async function waitForSlot(connection, target, timeoutMs = 40_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const slot = await connection.getSlot('confirmed');
    if (slot >= target) return slot;
    await delay(150);
  }
  throw new Error(`slot ${target} was not reached in time`);
}

async function fund(connection, keypair, sol) {
  if (process.env.CONTRACT_TEST_USE_GENESIS_MINT === '1') {
    const provider = anchor.getProvider();
    if (keypair.publicKey.equals(provider.wallet.publicKey)) return;
    await provider.sendAndConfirm(new Transaction().add(SystemProgram.transfer({
      fromPubkey: provider.wallet.publicKey,
      toPubkey: keypair.publicKey,
      lamports: sol * LAMPORTS_PER_SOL,
    })));
    return;
  }
  const target = (await connection.getBalance(keypair.publicKey, 'confirmed')) + sol * LAMPORTS_PER_SOL;
  for (let attempt = 0; attempt < 16; attempt += 1) {
    const balance = await connection.getBalance(keypair.publicKey, 'confirmed');
    if (balance >= target) return;
    const lamports = Math.min(target - balance, 2 * LAMPORTS_PER_SOL);
    const signature = await connection.requestAirdrop(keypair.publicKey, lamports);
    const confirmed = await connection.confirmTransaction(signature, 'confirmed');
    if (confirmed.value.err) throw new Error(`localnet faucet rejected airdrop: ${JSON.stringify(confirmed.value.err)}`);
    // A local faucet can confirm a signature before the balance read reflects
    // the full requested amount. Reconcile the observed balance, not requests.
    await delay(180);
  }
  throw new Error('localnet faucet did not fund recipient to the required balance');
}

test('localnet vault, bonded wager, cashout proof, settlement and timeout claim', { timeout: 720_000 }, async () => {
  const provider = anchor.AnchorProvider.env();
  // Test assertions read confirmed state; Anchor defaults to processed sends.
  provider.opts.commitment = 'confirmed';
  provider.opts.preflightCommitment = 'confirmed';
  anchor.setProvider(provider);
  const program = new anchor.Program(idl, provider);
  const connection = provider.connection;
  const admin = provider.wallet.publicKey;
  const operator = Keypair.generate();
  const staker = Keypair.generate();
  const secondStaker = Keypair.generate();
  const player = Keypair.generate();
  const loser = Keypair.generate();
  const attacker = Keypair.generate();
  const victim = Keypair.generate();
  const feeRecipient = Keypair.generate();
  // The local validator's faucet can reject a burst of simultaneous airdrops.
  for (const [recipient, sol] of [
    [{ publicKey: admin }, 5],
    [operator, 3],
    [staker, 4],
    [secondStaker, 2],
    [player, 2],
    [loser, 1],
    [attacker, 3],
    [victim, 2],
    [feeRecipient, 1],
  ]) {
    await fund(connection, recipient, sol);
  }

  const seed2 = randomBytes(32);
  const seed1 = sha256(seed2);
  const root = sha256(seed1);
  const vault = pda(Buffer.from('vault'));
  const exitGuard = pda(Buffer.from('exit_guard'), vault.toBuffer());
  const programData = PublicKey.findProgramAddressSync([programId.toBuffer()], upgradeableLoader)[0];
  const position = pda(Buffer.from('position'), staker.publicKey.toBuffer());
  const secondPosition = pda(Buffer.from('position'), secondStaker.publicKey.toBuffer());
  const attackerPosition = pda(Buffer.from('position'), attacker.publicKey.toBuffer());
  const victimPosition = pda(Buffer.from('position'), victim.publicKey.toBuffer());
  const programDataAccount = await connection.getAccountInfo(programData, 'confirmed');
  if (!programDataAccount) throw new Error('ProgramData account is unavailable in localnet');
  assert.equal(programDataAccount.owner.toBase58(), upgradeableLoader.toBase58());
  const upgradeAuthority = programDataAccount.data[12] === 1 ? new PublicKey(programDataAccount.data.subarray(13, 45)) : null;
  assert.equal(upgradeAuthority?.toBase58(), admin.toBase58(), 'test genesis upgrade authority is admin');
  await assert.rejects(
    program.methods.initializeVault(operator.publicKey, feeRecipient.publicKey, [...root], 25)
      .accountsStrict({ vault, programData, admin: operator.publicKey, payer: admin,
        systemProgram: SystemProgram.programId })
      .signers([operator]).rpc(),
    /InvalidAuthority/,
  );
  await program.methods.initializeVault(operator.publicKey, feeRecipient.publicKey, [...root], 25)
    .accountsStrict({ vault, programData, admin, payer: admin, systemProgram: SystemProgram.programId }).rpc();
  await program.methods.deposit(bn(2 * LAMPORTS_PER_SOL), bn(2 * LAMPORTS_PER_SOL))
    .accountsStrict({ vault, position, staker: staker.publicKey, systemProgram: SystemProgram.programId })
    .signers([staker]).rpc();
  await program.methods.fundOperatorBond(bn(LAMPORTS_PER_SOL))
    .accountsStrict({ vault, operator: operator.publicKey, systemProgram: SystemProgram.programId })
    .signers([operator]).rpc();
  const firstRoundAddress = pda(Buffer.from('round'), u64le(0));
  await assert.rejects(
    program.methods.openRound(bn(0), bn((await connection.getSlot('confirmed')) + 20), bn(30))
      .accountsStrict({ vault, exitGuard, round: firstRoundAddress, operator: operator.publicKey, systemProgram: SystemProgram.programId })
      .signers([operator]).rpc(),
    'a migrated vault without an ExitGuard must fail closed',
  );
  await assert.rejects(
    program.methods.initializeExitGuard()
      .accountsStrict({ vault, exitGuard, admin: operator.publicKey, payer: admin,
        systemProgram: SystemProgram.programId })
      .signers([operator]).rpc(),
    /InvalidAuthority/,
  );
  await program.methods.initializeExitGuard()
    .accountsStrict({ vault, exitGuard, admin, payer: admin, systemProgram: SystemProgram.programId }).rpc();
  assert.equal((await program.account.exitGuard.fetch(exitGuard)).vault.toBase58(), vault.toBase58());
  let vaultState = await program.account.vault.fetch(vault);
  assert.equal(vaultState.totalShares.toNumber(), 2 * LAMPORTS_PER_SOL);
  assert.equal((await program.account.position.fetch(position)).shares.toNumber(), 2 * LAMPORTS_PER_SOL);
  assert.equal(vaultState.operatorBond.toNumber(), LAMPORTS_PER_SOL);

  async function readNav() {
    const account = await connection.getAccountInfo(vault, 'confirmed');
    assert.ok(account, 'vault account exists');
    const state = program.coder.accounts.decode('vault', account.data);
    const rent = BigInt(await connection.getMinimumBalanceForRentExemption(account.data.length));
    const nav = BigInt(account.lamports) - rent
      - BigInt(state.unsettledStakes.toString())
      - BigInt(state.accruedFees.toString())
      - BigInt(state.operatorBond.toString());
    return { nav, state };
  }
  const initialNav = (await readNav()).nav;
  assert.equal(initialNav, BigInt(2 * LAMPORTS_PER_SOL));

  const farFutureRound = pda(Buffer.from('round'), u64le(0));
  const farFutureStart = (await connection.getSlot('confirmed')) + 100_000;
  await assert.rejects(
    program.methods.openRound(bn(0), bn(farFutureStart), bn(30))
      .accountsStrict({ vault, exitGuard, round: farFutureRound, operator: operator.publicKey, systemProgram: SystemProgram.programId })
      .signers([operator]).rpc(),
    /InvalidStart/,
    'an operator must not lock LP withdrawals behind a far-future self-bet',
  );

  async function openAndPlace(roundId, nonce, includeNoCashoutBet = false) {
    const round = pda(Buffer.from('round'), u64le(roundId));
    const start = (await connection.getSlot('confirmed')) + 20;
    const duration = 30;
    await program.methods.openRound(bn(roundId), bn(start), bn(duration))
      .accountsStrict({ vault, exitGuard, round, operator: operator.publicKey, systemProgram: SystemProgram.programId })
      .signers([operator]).rpc();
    const bet = pda(Buffer.from('bet'), round.toBuffer(), player.publicKey.toBuffer(), u64le(nonce));
    const stake = 50_000_000;
    await program.methods.placeBet(bn(nonce), bn(stake), 15_000)
      .accountsStrict({ vault, round, bet, player: player.publicKey, systemProgram: SystemProgram.programId })
      .signers([player]).rpc();
    let noCashoutBet = null;
    if (includeNoCashoutBet) {
      noCashoutBet = pda(Buffer.from('bet'), round.toBuffer(), loser.publicKey.toBuffer(), u64le(99));
      await program.methods.placeBet(bn(99), bn(stake), 15_000)
        .accountsStrict({ vault, round, bet: noCashoutBet, player: loser.publicKey, systemProgram: SystemProgram.programId })
        .signers([loser]).rpc();
    }
    await waitForSlot(connection, start + 2);
    await program.methods.requestCashout()
      .accountsStrict({ round, bet, player: player.publicKey }).signers([player]).rpc();
    const betState = await program.account.bet.fetch(bet);
    assert.ok(betState.requestedBps >= 10_103);
    assert.ok(betState.requestedBps <= 15_000);
    return { round, bet, noCashoutBet, start, duration, stake, requestedBps: betState.requestedBps };
  }

  const first = await openAndPlace(0, 1, true);
  await assert.rejects(
    program.methods.closeBet()
      .accountsStrict({ bet: first.bet, player: player.publicKey })
      .signers([player]).rpc(),
    /BetNotSettled/,
    'a player cannot recover Bet rent or erase proof while its wager is unresolved',
  );
  let accounting = await readNav();
  assert.equal(accounting.nav, initialNav, 'player stakes are excluded from LP NAV before settlement');
  assert.equal(accounting.state.unsettledStakes.toNumber(), 2 * first.stake);
  assert.equal(accounting.state.reservedPayout.toNumber(), 3 * first.stake);
  await assert.rejects(
    program.methods.withdrawOperatorBond(bn(900_000_000))
      .accountsStrict({ vault, operator: operator.publicKey }).signers([operator]).rpc(),
    /BondLocked/,
  );
  await assert.rejects(
    program.methods.deposit(bn(10_000_000), bn(1))
      .accountsStrict({ vault, position, staker: staker.publicKey, systemProgram: SystemProgram.programId })
      .signers([staker]).rpc(),
    /ExposureOpen/,
  );
  await assert.rejects(
    program.methods.withdraw(bn(10_000_000), bn(1))
      .accountsStrict({ vault, position, staker: staker.publicKey }).signers([staker]).rpc(),
    /ExposureOpen/,
  );
  await assert.rejects(
    program.methods.captureEntropy()
      .accountsStrict({ round: first.round, slotHashes: SYSVAR_SLOT_HASHES_PUBKEY }).rpc(),
    /EntropyNotReady/,
  );
  await waitForSlot(connection, first.start + first.duration + 2);
  await program.methods.captureEntropy()
    .accountsStrict({ round: first.round, slotHashes: SYSVAR_SLOT_HASHES_PUBKEY }).rpc();
  const slotHashesAccount = await connection.getAccountInfo(SYSVAR_SLOT_HASHES_PUBKEY, 'confirmed');
  assert.ok(slotHashesAccount, 'SlotHashes sysvar is available');
  const targetSlotHash = slotHashAt(slotHashesAccount.data, first.start + first.duration + 1);
  const capturedRound = await program.account.round.fetch(first.round);
  assert.deepEqual(Buffer.from(capturedRound.entropyHash), targetSlotHash, 'round captured exact end_slot + 1 hash');
  await program.methods.revealRound([...seed1]).accountsStrict({ vault, round: first.round }).rpc();
  const firstRound = await program.account.round.fetch(first.round);
  assert.deepEqual(Buffer.from(firstRound.revealedSeed), seed1);
  assert.deepEqual(Buffer.from(firstRound.seedCommitment), root);
  assert.notDeepEqual(Buffer.from(firstRound.entropyHash), Buffer.alloc(32));
  assert.equal(firstRound.crashBps, await crashPointBps(seed1, targetSlotHash, 0));
  const expectedDigest = await roundDigest(seed1, targetSlotHash, 0);
  assert.deepEqual(Buffer.from(expectedDigest), sha256(Buffer.concat([Buffer.from('CRASH_V1'), seed1, targetSlotHash, u64le(0)])));
  const blockedNextRound = pda(Buffer.from('round'), u64le(1));
  const blockedStart = (await connection.getSlot('confirmed')) + 20;
  await assert.rejects(
    program.methods.openRound(bn(1), bn(blockedStart), bn(30))
      .accountsStrict({ vault, exitGuard, round: blockedNextRound, operator: operator.publicKey, systemProgram: SystemProgram.programId })
      .signers([operator]).rpc(),
    /ExposureOpen/,
  );
  const expected = firstRound.crashBps >= first.requestedBps
    ? Math.floor(first.stake * first.requestedBps / 10_000)
    : 0;
  const vaultBeforeWrongQuote = await connection.getAccountInfo(vault, 'confirmed');
  const betBeforeWrongQuote = await connection.getAccountInfo(first.bet, 'confirmed');
  await assert.rejects(program.methods.settleBet(bn(expected + 1))
    .accountsStrict({ vault, exitGuard, round: first.round, bet: first.bet, player: player.publicKey }).rpc(),
  /InvalidExpectedPayout/, 'the claimed payout must match the deterministic settlement');
  assert.deepEqual((await connection.getAccountInfo(vault, 'confirmed'))?.data, vaultBeforeWrongQuote?.data);
  assert.deepEqual((await connection.getAccountInfo(first.bet, 'confirmed'))?.data, betBeforeWrongQuote?.data);
  await program.methods.settleBet(bn(expected))
    .accountsStrict({ vault, exitGuard, round: first.round, bet: first.bet, player: player.publicKey }).rpc();
  const settled = await program.account.bet.fetch(first.bet);
  assert.equal(settled.payout.toNumber(), expected);
  assert.equal(settled.settled, true);
  const betAccountBeforeClose = await connection.getAccountInfo(first.bet, 'confirmed');
  assert.ok(betAccountBeforeClose && betAccountBeforeClose.lamports > 0, 'settled Bet retains refundable account rent');
  const playerBeforeClose = BigInt(await connection.getBalance(player.publicKey, 'confirmed'));
  await program.methods.closeBet()
    .accountsStrict({ bet: first.bet, player: player.publicKey })
    .signers([player]).rpc();
  assert.equal(await connection.getAccountInfo(first.bet, 'confirmed'), null, 'owner can close a settled Bet account');
  assert.equal(
    BigInt(await connection.getBalance(player.publicKey, 'confirmed')) - playerBeforeClose,
    BigInt(betAccountBeforeClose.lamports),
    'all Bet account rent returns to its owner',
  );
  const attackStart = (await connection.getSlot('confirmed')) + 20;
  const attackBet = pda(Buffer.from('bet'), blockedNextRound.toBuffer(), operator.publicKey.toBuffer(), u64le(999));
  const settleLastIx = await program.methods.settleBet(bn(0))
    .accountsStrict({ vault, exitGuard, round: first.round, bet: first.noCashoutBet, player: loser.publicKey }).instruction();
  const openNextIx = await program.methods.openRound(bn(1), bn(attackStart), bn(30))
    .accountsStrict({ vault, exitGuard, round: blockedNextRound, operator: operator.publicKey, systemProgram: SystemProgram.programId }).instruction();
  const selfBetIx = await program.methods.placeBet(bn(999), bn(first.stake), 15_000)
    .accountsStrict({ vault, round: blockedNextRound, bet: attackBet, player: operator.publicKey, systemProgram: SystemProgram.programId }).instruction();
  await assert.rejects(
    provider.sendAndConfirm(new Transaction().add(settleLastIx, openNextIx, selfBetIx), [operator]),
    /ExitCooldown/,
    'settle, open, and self-bet cannot be bundled to starve LP withdrawals',
  );
  assert.equal((await program.account.bet.fetch(first.noCashoutBet)).settled, false, 'failed bundle is atomic');
  await program.methods.settleBet(bn(0))
    .accountsStrict({ vault, exitGuard, round: first.round, bet: first.noCashoutBet, player: loser.publicKey }).rpc();
  const firstExitWindow = await program.account.exitGuard.fetch(exitGuard);
  assert.ok(firstExitWindow.nextRoundEarliestSlot.toNumber() > await connection.getSlot('confirmed'));
  await assert.rejects(
    program.methods.openRound(bn(1), bn((await connection.getSlot('confirmed')) + 20), bn(30))
      .accountsStrict({ vault, exitGuard, round: blockedNextRound, operator: operator.publicKey, systemProgram: SystemProgram.programId })
      .signers([operator]).rpc(),
    /ExitCooldown/,
  );
  const lostBet = await program.account.bet.fetch(first.noCashoutBet);
  assert.equal(lostBet.payout.toNumber(), 0);
  accounting = await readNav();
  assert.equal(accounting.state.unsettledStakes.toNumber(), 0);
  assert.equal(accounting.state.reservedPayout.toNumber(), 0);
  assert.equal(
    accounting.nav,
    initialNav + BigInt(2 * first.stake) - BigInt(expected) - BigInt(accounting.state.accruedFees.toString()),
    'settlement adds stakes, pays the winner, and excludes accrued protocol fees',
  );
  assert.equal(accounting.state.totalShares.toNumber(), 2 * LAMPORTS_PER_SOL, 'player gains and losses change share price, not share count');
  const navBeforeFeeCollection = accounting.nav;
  await provider.sendAndConfirm(new Transaction().add(SystemProgram.assign({
    accountPubkey: feeRecipient.publicKey,
    programId,
  })), [feeRecipient]);
  assert.equal((await connection.getAccountInfo(feeRecipient.publicKey, 'confirmed'))?.owner.toBase58(), programId.toBase58());
  const fee = Math.floor(first.stake * 25 / 10_000);
  await program.methods.collectFees(bn(fee))
    .accountsStrict({ vault, feeRecipient: feeRecipient.publicKey }).rpc();
  assert.equal((await readNav()).nav, navBeforeFeeCollection, 'fee collection does not alter LP NAV');

  // A second LP enters after the first round realizes a paid cashout and a
  // losing stake. Shares must be minted against the post-result exchange rate,
  // so the new LP cannot claim the first LP's earlier gain.
  const secondDeposit = BigInt(LAMPORTS_PER_SOL);
  const originalShares = BigInt((await program.account.vault.fetch(vault)).totalShares.toString());
  const expectedSecondShares = secondDeposit * (originalShares + 1n) / (navBeforeFeeCollection + 1n);
  assert.ok(expectedSecondShares > 0n && expectedSecondShares < secondDeposit, 'first round raised the share price above 1:1');
  await program.methods.deposit(bn(secondDeposit), bn(expectedSecondShares))
    .accountsStrict({ vault, position: secondPosition, staker: secondStaker.publicKey, systemProgram: SystemProgram.programId })
    .signers([secondStaker]).rpc();
  assert.equal((await program.account.position.fetch(secondPosition)).shares.toString(), expectedSecondShares.toString());
  assert.equal((await program.account.vault.fetch(vault)).totalShares.toString(), (originalShares + expectedSecondShares).toString());
  assert.equal((await readNav()).nav, navBeforeFeeCollection + secondDeposit, 'second LP deposit adds only its own SOL to NAV');

  await waitForSlot(connection, firstExitWindow.nextRoundEarliestSlot.toNumber());

  const second = await openAndPlace(1, 2);
  assert.equal((await readNav()).nav, navBeforeFeeCollection + secondDeposit, 'new player stake is excluded from LP NAV');
  // A player can reassign their wallet account after wagering. Payout and
  // permissionless settlement must still succeed at the immutable player key.
  await provider.sendAndConfirm(new Transaction().add(SystemProgram.assign({
    accountPubkey: player.publicKey,
    programId,
  })), [player]);
  assert.equal((await connection.getAccountInfo(player.publicKey, 'confirmed'))?.owner.toBase58(), programId.toBase58());
  await waitForSlot(connection, second.start + second.duration + 42);
  await assert.rejects(
    program.methods.cancelRound().accountsStrict({ vault, round: second.round }).rpc(),
    /TimeoutNotReached/,
    'cancellation cannot preempt the still valid entropy capture window',
  );
  await program.methods.captureEntropy()
    .accountsStrict({ round: second.round, slotHashes: SYSVAR_SLOT_HASHES_PUBKEY }).rpc();
  assert.equal((await program.account.round.fetch(second.round)).entropyCaptured, true,
    'entropy can still be captured after the former cancellation deadline');
  await waitForSlot(connection, second.start + second.duration + 612, 360_000);
  await program.methods.cancelRound().accountsStrict({ vault, round: second.round }).rpc();
  vaultState = await program.account.vault.fetch(vault);
  assert.equal(vaultState.chainRequiresRotation, true);
  assert.equal(vaultState.operatorBond.toNumber(), LAMPORTS_PER_SOL - 75_000_000);
  assert.equal((await readNav()).nav, navBeforeFeeCollection + secondDeposit + 75_000_000n, 'full timeout reserve is slashed from bond');
  await program.methods.refundBet()
    .accountsStrict({ vault, exitGuard, round: second.round, bet: second.bet, player: player.publicKey }).rpc();
  const refunded = await program.account.bet.fetch(second.bet);
  assert.equal(refunded.payout.toNumber(), Math.floor(second.stake * second.requestedBps / 10_000));
  assert.ok(refunded.payout.toNumber() > second.stake);
  const navBeforeWithdrawal = navBeforeFeeCollection + secondDeposit + 75_000_000n + BigInt(second.stake) - BigInt(refunded.payout.toString());
  assert.equal((await readNav()).nav, navBeforeWithdrawal, 'refund releases the stake and pays recorded cashout');
  const secondExitWindow = await program.account.exitGuard.fetch(exitGuard);
  assert.ok(secondExitWindow.nextRoundEarliestSlot.toNumber() > await connection.getSlot('confirmed'));

  const positionBefore = await program.account.position.fetch(position);
  const secondPositionBefore = await program.account.position.fetch(secondPosition);
  const totalSharesBeforeWithdrawal = BigInt((await program.account.vault.fetch(vault)).totalShares.toString());
  assert.equal(totalSharesBeforeWithdrawal, originalShares + expectedSecondShares);
  const half = Math.floor(positionBefore.shares.toNumber() / 2);
  const stakerBeforeWithdrawal = BigInt(await connection.getBalance(staker.publicKey, 'confirmed'));
  const expectedWithdrawal = BigInt(half) * (navBeforeWithdrawal + 1n) / (totalSharesBeforeWithdrawal + 1n);
  await program.methods.withdraw(bn(half), bn(expectedWithdrawal))
    .accountsStrict({ vault, position, staker: staker.publicKey }).signers([staker]).rpc();
  const positionAfter = await program.account.position.fetch(position);
  assert.equal(positionAfter.shares.toNumber(), positionBefore.shares.toNumber() - half);
  assert.equal((await readNav()).nav, navBeforeWithdrawal - expectedWithdrawal);
  assert.equal(BigInt(await connection.getBalance(staker.publicKey, 'confirmed')) - stakerBeforeWithdrawal, expectedWithdrawal);

  // Both LPs shared the later bond-backed timeout gain. Redemptions must use
  // the remaining shared NAV and supply, with no first-exiter bonus.
  const secondShares = BigInt(secondPositionBefore.shares.toString());
  const navAfterFirstExit = navBeforeWithdrawal - expectedWithdrawal;
  const supplyAfterFirstExit = totalSharesBeforeWithdrawal - BigInt(half);
  const expectedSecondWithdrawal = secondShares * (navAfterFirstExit + 1n) / (supplyAfterFirstExit + 1n);
  const secondStakerBeforeWithdrawal = BigInt(await connection.getBalance(secondStaker.publicKey, 'confirmed'));
  await program.methods.withdraw(bn(secondShares), bn(expectedSecondWithdrawal))
    .accountsStrict({ vault, position: secondPosition, staker: secondStaker.publicKey })
    .signers([secondStaker]).rpc();
  assert.equal((await program.account.position.fetch(secondPosition)).shares.toNumber(), 0);
  assert.equal((await readNav()).nav, navAfterFirstExit - expectedSecondWithdrawal);
  assert.equal(BigInt(await connection.getBalance(secondStaker.publicKey, 'confirmed')) - secondStakerBeforeWithdrawal, expectedSecondWithdrawal);
  assert.equal((await program.account.vault.fetch(vault)).totalShares.toString(), (supplyAfterFirstExit - secondShares).toString());

  // Return share supply to zero to reproduce the vulnerable first-deposit
  // state on this same validator. The symmetric virtual share may leave a
  // little NAV behind; calculate the attack from the actual on-chain state.
  const finalOriginalShares = BigInt((await program.account.position.fetch(position)).shares.toString());
  const beforeFinalExit = await readNav();
  assert.equal(BigInt(beforeFinalExit.state.totalShares.toString()), finalOriginalShares);
  const finalOriginalPayout = finalOriginalShares * (beforeFinalExit.nav + 1n) / (finalOriginalShares + 1n);
  await program.methods.withdraw(bn(finalOriginalShares), bn(finalOriginalPayout))
    .accountsStrict({ vault, position, staker: staker.publicKey }).signers([staker]).rpc();
  const emptyVault = await readNav();
  assert.equal(emptyVault.state.totalShares.toNumber(), 0);
  assert.ok(emptyVault.nav < 1_000_000n, 'virtual-share residual is only dust before the attack');

  const attackerOpeningDeposit = emptyVault.nav + 1n;
  await program.methods.deposit(bn(attackerOpeningDeposit), bn(1))
    .accountsStrict({ vault, position: attackerPosition, staker: attacker.publicKey, systemProgram: SystemProgram.programId })
    .signers([attacker]).rpc();
  assert.equal((await program.account.position.fetch(attackerPosition)).shares.toNumber(), 1);
  const donation = 500_000_000n;
  await provider.sendAndConfirm(new Transaction().add(SystemProgram.transfer({
    fromPubkey: attacker.publicKey,
    toPubkey: vault,
    lamports: Number(donation),
  })), [attacker]);
  const expectedDonatedNav = emptyVault.nav + attackerOpeningDeposit + donation;
  let afterDonation;
  for (let attempt = 0; attempt < 30; attempt += 1) {
    afterDonation = await readNav();
    if (afterDonation.nav === expectedDonatedNav) break;
    await delay(100);
  }
  assert.equal(afterDonation.nav, expectedDonatedNav,
    'confirmed RPC eventually includes the direct SOL donation');

  const victimDeposit = 1_000_000_000n;
  await assert.rejects(
    program.methods.deposit(bn(victimDeposit), bn(victimDeposit))
      .accountsStrict({ vault, position: victimPosition, staker: victim.publicKey, systemProgram: SystemProgram.programId })
      .signers([victim]).rpc(),
    /SlippageExceeded/,
    'a signed minimum stops the donation from silently changing the deposit quote',
  );
  assert.equal(await connection.getAccountInfo(victimPosition, 'confirmed'), null);
  assert.equal((await readNav()).nav, afterDonation.nav);

  const expectedVictimShares = victimDeposit * 2n / (afterDonation.nav + 1n);
  assert.ok(expectedVictimShares > 0n);
  await program.methods.deposit(bn(victimDeposit), bn(expectedVictimShares))
    .accountsStrict({ vault, position: victimPosition, staker: victim.publicKey, systemProgram: SystemProgram.programId })
    .signers([victim]).rpc();
  assert.equal((await program.account.position.fetch(victimPosition)).shares.toString(), expectedVictimShares.toString());

  const beforeAttackerExit = await readNav();
  const attackerPayout = (beforeAttackerExit.nav + 1n) / (BigInt(beforeAttackerExit.state.totalShares.toString()) + 1n);
  await assert.rejects(
    program.methods.withdraw(bn(1), bn(attackerPayout + 1n))
      .accountsStrict({ vault, position: attackerPosition, staker: attacker.publicKey })
      .signers([attacker]).rpc(),
    /SlippageExceeded/,
    'a signed minimum also protects the withdrawal quote',
  );
  assert.equal((await program.account.position.fetch(attackerPosition)).shares.toNumber(), 1);
  await program.methods.withdraw(bn(1), bn(attackerPayout))
    .accountsStrict({ vault, position: attackerPosition, staker: attacker.publicKey })
    .signers([attacker]).rpc();
  assert.equal((await readNav()).nav, beforeAttackerExit.nav - attackerPayout);
  assert.ok(attackerPayout < attackerOpeningDeposit + donation, 'the first-deposit sandwich loses money to the virtual share');

  // A donation-backed virtual share can make a small deposit mint zero after
  // supply returns to zero. This is a liveness limit, not a reason to add an
  // unsafe 1:1 zero-supply branch that lets the next LP capture residual NAV.
  const remainingVictimShares = BigInt((await program.account.position.fetch(victimPosition)).shares.toString());
  const beforeVictimExit = await readNav();
  const victimExit = remainingVictimShares * (beforeVictimExit.nav + 1n) /
    (BigInt(beforeVictimExit.state.totalShares.toString()) + 1n);
  await program.methods.withdraw(bn(remainingVictimShares), bn(victimExit))
    .accountsStrict({ vault, position: victimPosition, staker: victim.publicKey })
    .signers([victim]).rpc();
  const afterVictimExit = await readNav();
  assert.equal(afterVictimExit.state.totalShares.toNumber(), 0);
  assert.ok(afterVictimExit.nav >= 10_000_000n);
  await assert.rejects(
    program.methods.deposit(bn(10_000_000), bn(1))
      .accountsStrict({ vault, position: victimPosition, staker: victim.publicKey, systemProgram: SystemProgram.programId })
      .signers([victim]).rpc(),
    /DustAmount/,
    'a donated empty vault rejects deposits too small to mint a real share',
  );
});
