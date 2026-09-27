import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import * as anchor from '@coral-xyz/anchor';
import { Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram, SYSVAR_SLOT_HASHES_PUBKEY, Transaction } from '@solana/web3.js';

const idl = JSON.parse(readFileSync(process.env.CONTRACT_TEST_IDL_PATH ?? new URL('../target/idl/crash_bankroll.json', import.meta.url)));
const programId = new PublicKey(idl.address);
const upgradeableLoader = new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111');
const bn = (value) => new anchor.BN(value.toString());

// Run with CONTRACT_TEST_USE_GENESIS_MINT=1 because two local program deploys
// need more SOL than the test validator's airdrop rate allows reliably.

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

async function waitForSlot(connection, target, timeoutMs = 120_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await connection.getSlot('confirmed') >= target) return;
    await delay(100);
  }
  throw new Error(`slot ${target} was not reached`);
}

test('executable Bet player receives direct settlement, refund, and returned rent', { timeout: 720_000 }, async () => {
  assert.equal(process.env.CONTRACT_TEST_USE_GENESIS_MINT, '1', 'enable the local genesis mint for program deploys');
  const provider = anchor.AnchorProvider.env();
  provider.opts.commitment = 'confirmed';
  provider.opts.preflightCommitment = 'confirmed';
  anchor.setProvider(provider);
  const program = new anchor.Program(idl, provider);
  const connection = provider.connection;
  const admin = provider.wallet.publicKey;
  const operator = Keypair.generate();
  const staker = Keypair.generate();
  const refundPlayer = Keypair.generate();
  const recipient = Keypair.generate();
  const temporaryKeys = mkdtempSync(join(tmpdir(), 'crash-executable-bet-'));

  async function fund(recipientKey, lamports) {
    await provider.sendAndConfirm(new Transaction().add(SystemProgram.transfer({
      fromPubkey: admin,
      toPubkey: recipientKey,
      lamports,
    })));
  }

  function makeExecutable(player) {
    const keyFile = join(temporaryKeys, `${player.publicKey.toBase58()}.json`);
    writeFileSync(keyFile, JSON.stringify([...player.secretKey]), { mode: 0o600 });
    const args = ['--url', connection.rpcEndpoint, '--keypair', keyFile];
    execFileSync('solana', [...args, 'transfer', admin.toBase58(), 'ALL'], { stdio: 'pipe', timeout: 30_000 });
    execFileSync('solana', [
      '--url', connection.rpcEndpoint,
      '--keypair', process.env.ANCHOR_WALLET,
      'program', 'deploy', '--program-id', keyFile,
      join(process.cwd(), 'target/deploy/crash_bankroll.so'),
    ], { stdio: 'pipe', timeout: 120_000 });
  }

  try {
    await fund(operator.publicKey, 2 * LAMPORTS_PER_SOL);
    await fund(staker.publicKey, 3 * LAMPORTS_PER_SOL);
    await fund(refundPlayer.publicKey, LAMPORTS_PER_SOL / 4);

    // Fixed hash chain; each reveal preimage becomes the next commitment.
    // Future validator SlotHashes still vary, so try the next committed round
    // if a round crashes below the signed cashout quote.
    const seeds = Array(9);
    seeds[8] = Buffer.alloc(32, 7);
    for (let index = 7; index >= 0; index -= 1) seeds[index] = sha256(seeds[index + 1]);
    const root = sha256(seeds[0]);
    const vault = pda(Buffer.from('vault'));
    const exitGuard = pda(Buffer.from('exit_guard'), vault.toBuffer());
    const position = pda(Buffer.from('position'), staker.publicKey.toBuffer());
    const programData = PublicKey.findProgramAddressSync([programId.toBuffer()], upgradeableLoader)[0];
    await program.methods.initializeVault(operator.publicKey, recipient.publicKey, [...root], 25)
      .accountsStrict({ vault, programData, admin, payer: admin, systemProgram: SystemProgram.programId }).rpc();
    await program.methods.initializeExitGuard()
      .accountsStrict({ vault, exitGuard, admin, payer: admin, systemProgram: SystemProgram.programId }).rpc();
    await program.methods.deposit(bn(2 * LAMPORTS_PER_SOL), bn(2 * LAMPORTS_PER_SOL))
      .accountsStrict({ vault, position, staker: staker.publicKey, systemProgram: SystemProgram.programId })
      .signers([staker]).rpc();
    await program.methods.fundOperatorBond(bn(LAMPORTS_PER_SOL))
      .accountsStrict({ vault, operator: operator.publicKey, systemProgram: SystemProgram.programId })
      .signers([operator]).rpc();

    const stake = 50_000_000;
    async function openAndBet(roundId, player) {
      const round = pda(Buffer.from('round'), u64le(roundId));
      const start = await connection.getSlot('confirmed') + 100;
      const duration = 30;
      await program.methods.openRound(bn(roundId), bn(start), bn(duration))
        .accountsStrict({ vault, exitGuard, round, operator: operator.publicKey, systemProgram: SystemProgram.programId })
        .signers([operator]).rpc();
      const bet = pda(Buffer.from('bet'), round.toBuffer(), player.publicKey.toBuffer(), u64le(roundId));
      await program.methods.placeBet(bn(roundId), bn(stake), 11_000)
        .accountsStrict({ vault, round, bet, player: player.publicKey, systemProgram: SystemProgram.programId })
        .signers([player]).rpc();
      return { round, bet, start, duration };
    }

    let winningRoundId = -1;
    let winningPayout = 0;
    for (let roundId = 0; roundId < 8; roundId += 1) {
      const settlePlayer = Keypair.generate();
      await fund(settlePlayer.publicKey, LAMPORTS_PER_SOL / 4);
      const settledRound = await openAndBet(roundId, settlePlayer);
      await waitForSlot(connection, settledRound.start + 2);
      await program.methods.requestCashout()
        .accountsStrict({ round: settledRound.round, bet: settledRound.bet, player: settlePlayer.publicKey })
        .signers([settlePlayer]).rpc();
      const requestedBps = (await program.account.bet.fetch(settledRound.bet)).requestedBps;
      await waitForSlot(connection, settledRound.start + settledRound.duration + 2);
      await program.methods.captureEntropy()
        .accountsStrict({ round: settledRound.round, slotHashes: SYSVAR_SLOT_HASHES_PUBKEY }).rpc();
      await program.methods.revealRound([...seeds[roundId]])
        .accountsStrict({ vault, round: settledRound.round }).rpc();
      const crashBps = (await program.account.round.fetch(settledRound.round)).crashBps;
      const expectedSettlementPayout = crashBps >= requestedBps ? Math.floor(stake * requestedBps / 10_000) : 0;
      if (expectedSettlementPayout > 0) {
        makeExecutable(settlePlayer);
        assert.equal((await connection.getAccountInfo(settlePlayer.publicKey, 'confirmed'))?.executable, true);
      }
      const settlementBalanceBefore = await connection.getBalance(settlePlayer.publicKey, 'confirmed');
      await program.methods.settleBet(bn(expectedSettlementPayout))
        .accountsStrict({ vault, exitGuard, round: settledRound.round, bet: settledRound.bet, player: settlePlayer.publicKey }).rpc();
      const settledBet = await program.account.bet.fetch(settledRound.bet);
      assert.equal(settledBet.settled, true);
      assert.equal(settledBet.payout.toNumber(), expectedSettlementPayout);
      assert.equal(await connection.getBalance(settlePlayer.publicKey, 'confirmed') - settlementBalanceBefore, expectedSettlementPayout);
      assert.equal((await program.account.vault.fetch(vault)).unsettledStakes.toNumber(), 0);
      const settleBetLamports = (await connection.getAccountInfo(settledRound.bet, 'confirmed')).lamports;
      const playerBeforeSettleClose = await connection.getBalance(settlePlayer.publicKey, 'confirmed');
      await program.methods.closeBet()
        .accountsStrict({ bet: settledRound.bet, player: settlePlayer.publicKey })
        .signers([settlePlayer]).rpc();
      assert.equal(await connection.getAccountInfo(settledRound.bet, 'confirmed'), null);
      assert.equal(await connection.getBalance(settlePlayer.publicKey, 'confirmed') - playerBeforeSettleClose, settleBetLamports);
      if (expectedSettlementPayout > 0) {
        winningRoundId = roundId;
        winningPayout = expectedSettlementPayout;
        break;
      }
      const exit = await program.account.exitGuard.fetch(exitGuard);
      await waitForSlot(connection, exit.nextRoundEarliestSlot.toNumber());
    }
    assert.ok(winningRoundId >= 0, 'a committed seed produced a payable cashout within eight rounds');
    assert.ok(winningPayout > 0, 'the executable settlement credited a positive payout');
    const exit = await program.account.exitGuard.fetch(exitGuard);
    await waitForSlot(connection, exit.nextRoundEarliestSlot.toNumber());
    const cancelledRound = await openAndBet(winningRoundId + 1, refundPlayer);
    makeExecutable(refundPlayer);
    assert.equal((await connection.getAccountInfo(refundPlayer.publicKey, 'confirmed'))?.executable, true);
    const betRent = (await connection.getAccountInfo(cancelledRound.bet, 'confirmed')).lamports;
    await waitForSlot(connection, cancelledRound.start + cancelledRound.duration + 1 + 450 + 160 + 1,
      360_000);
    await program.methods.cancelRound().accountsStrict({ vault, round: cancelledRound.round }).rpc();
    const refundBalanceBefore = await connection.getBalance(refundPlayer.publicKey, 'confirmed');
    await program.methods.refundBet()
      .accountsStrict({ vault, exitGuard, round: cancelledRound.round, bet: cancelledRound.bet, player: refundPlayer.publicKey }).rpc();
    const refunded = await program.account.bet.fetch(cancelledRound.bet);
    assert.equal(refunded.payout.toNumber(), stake);
    assert.equal(refunded.settled, true);
    assert.equal(await connection.getBalance(refundPlayer.publicKey, 'confirmed') - refundBalanceBefore, stake);
    assert.equal((await connection.getAccountInfo(cancelledRound.bet, 'confirmed')).lamports, betRent);
    const state = await program.account.vault.fetch(vault);
    assert.equal(state.unsettledStakes.toNumber(), 0);
    assert.equal(state.reservedPayout.toNumber(), 0);
    const playerBeforeRefundClose = await connection.getBalance(refundPlayer.publicKey, 'confirmed');
    await program.methods.closeBet()
      .accountsStrict({ bet: cancelledRound.bet, player: refundPlayer.publicKey })
      .signers([refundPlayer]).rpc();
    assert.equal(await connection.getAccountInfo(cancelledRound.bet, 'confirmed'), null);
    assert.equal(await connection.getBalance(refundPlayer.publicKey, 'confirmed') - playerBeforeRefundClose, betRent);
  } finally {
    rmSync(temporaryKeys, { recursive: true, force: true });
  }
});
