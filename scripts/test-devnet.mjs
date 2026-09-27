import assert from 'node:assert/strict';
import { readFileSync, statSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import * as anchor from '@coral-xyz/anchor';
import bs58 from 'bs58';
import { Connection, Keypair, PublicKey, SystemProgram, SYSVAR_SLOT_HASHES_PUBKEY } from '@solana/web3.js';
import { verifyBetSettlement, verifyRoundProof } from '../packages/fairness/src/index.ts';

const rpcUrl = process.env.DEVNET_RPC_URL || 'https://api.devnet.solana.com';
const engineUrl = process.env.DEVNET_ENGINE_URL || 'http://127.0.0.1:8788';
const programId = new PublicKey('9gVRGtjJ6kcP7d86Xy9ZdfCNqnKyz79PEANBmbqZogcB');
const expectedGenesis = 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG';
const idl = JSON.parse(readFileSync(new URL('../packages/idl/crash_bankroll.json', import.meta.url)));
const playerPath = new URL('../target/devnet/player.json', import.meta.url);
const bn = (value) => new anchor.BN(value.toString());
const timeoutAt = (ms) => Date.now() + ms;
const progress = (message) => process.stderr.write(`[devnet smoke] ${message}\n`);

function u64le(value) {
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64LE(BigInt(value));
  return bytes;
}

function pda(...seeds) {
  return PublicKey.findProgramAddressSync(seeds, programId)[0];
}

function keypair(path) {
  const stats = statSync(path);
  if (stats.mode & 0o077) throw new Error('private devnet player key must have mode 0600');
  return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(path, 'utf8'))));
}

async function vaultQuoteState(connection, program, vault) {
  const account = await connection.getAccountInfo(vault, 'confirmed');
  assert.ok(account?.owner.equals(programId), 'vault belongs to devnet program');
  const state = program.coder.accounts.decode('vault', account.data);
  const rent = BigInt(await connection.getMinimumBalanceForRentExemption(account.data.length));
  const nav = BigInt(account.lamports) - rent
    - BigInt(state.unsettledStakes.toString())
    - BigInt(state.accruedFees.toString())
    - BigInt(state.operatorBond.toString());
  assert.ok(nav >= 0n, 'vault NAV reconciles before signing');
  return { nav, shares: BigInt(state.totalShares.toString()), state };
}

function minimumOutput(quoted) {
  assert.ok(quoted > 0n, 'vault output quote must be positive');
  // Allow at most 0.5% movement between the confirmed RPC quote and execution.
  return (quoted * 9_950n + 9_999n) / 10_000n;
}

async function engineState() {
  const response = await fetch(`${engineUrl}/api/state`, { signal: AbortSignal.timeout(10_000) });
  if (!response.ok) throw new Error(`engine returned HTTP ${response.status}`);
  return response.json();
}

async function waitFor(label, check, timeoutMs, intervalMs = 900) {
  const deadline = timeoutAt(timeoutMs);
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value) return value;
      lastError = null;
    } catch (error) {
      lastError = error;
    }
    await delay(intervalMs);
  }
  throw new Error(`${label} timed out${lastError ? `: ${lastError.message}` : ''}`);
}

function slotHashAt(data, targetSlot) {
  assert.ok(data.length >= 8, 'SlotHashes header is present');
  const count = Number(data.readBigUInt64LE(0));
  assert.ok(count <= 512 && data.length >= 8 + count * 40, 'SlotHashes layout is valid');
  for (let index = 0; index < count; index += 1) {
    const offset = 8 + index * 40;
    if (data.readBigUInt64LE(offset) === BigInt(targetSlot)) {
      return Buffer.from(data.subarray(offset + 8, offset + 40));
    }
  }
  throw new Error(`entropy slot ${targetSlot} is absent from the current SlotHashes sysvar`);
}

async function main() {
  progress('checking cluster and deployed program');
  const player = keypair(playerPath);
  const connection = new Connection(rpcUrl, { commitment: 'confirmed', disableRetryOnRateLimit: true });
  assert.equal(await connection.getGenesisHash(), expectedGenesis, 'RPC must be devnet');
  const executable = await connection.getAccountInfo(programId, 'confirmed');
  assert.ok(executable?.executable, 'devnet program is deployed');
  const provider = new anchor.AnchorProvider(connection, new anchor.Wallet(player), {
    commitment: 'confirmed', preflightCommitment: 'confirmed',
  });
  const program = new anchor.Program({ ...idl, address: programId.toBase58() }, provider);
  async function sendMethod(method, label) {
    const { blockhash } = await waitFor(`${label} blockhash`,
      () => connection.getLatestBlockhash('confirmed'), 30_000, 2_000);
    const transaction = await method.transaction();
    transaction.feePayer = player.publicKey;
    transaction.recentBlockhash = blockhash;
    transaction.sign(player);
    const raw = transaction.serialize();
    const signature = bs58.encode(transaction.signature);
    let submitted = false;
    for (let attempt = 0; attempt < 3 && !submitted; attempt += 1) {
      try {
        await connection.sendRawTransaction(raw, { skipPreflight: true, maxRetries: 2 });
        submitted = true;
      } catch (error) {
        if (!/429|rate limit|timeout/i.test(String(error))) throw error;
        await delay(1_500 * (attempt + 1));
      }
    }
    const deadline = timeoutAt(50_000);
    while (Date.now() < deadline) {
      try {
        const result = await connection.getSignatureStatuses([signature]);
        const status = result.value[0];
        if (status?.err) throw new Error(`${label} failed on-chain: ${JSON.stringify(status.err)}`);
        if (status?.confirmationStatus === 'confirmed' || status?.confirmationStatus === 'finalized') return signature;
      } catch (error) {
        if (!/429|rate limit|timeout/i.test(String(error))) throw error;
      }
      await delay(1_500);
    }
    throw new Error(`${label} signature ${signature} was not confirmed over HTTP`);
  }
  const vault = pda(Buffer.from('vault'));
  const exitGuard = pda(Buffer.from('exit_guard'), vault.toBuffer());
  const position = pda(Buffer.from('position'), player.publicKey.toBuffer());
  assert.ok((await connection.getAccountInfo(vault, 'confirmed'))?.owner.equals(programId), 'vault belongs to devnet program');
  const walletBalance = await connection.getBalance(player.publicKey, 'confirmed');
  assert.ok(walletBalance >= 100_000_000, 'CLI player needs at least 0.1 devnet SOL');
  progress(`CLI player has ${(walletBalance / 1_000_000_000).toFixed(3)} devnet SOL`);

  // The opening LP stake is already in place. Exercise a second wallet's share
  // mint/burn and verify its share balance returns to the prior value.
  const depositState = await waitFor('zero unsettled exposure before deposit', async () => {
    const quote = await vaultQuoteState(connection, program, vault);
    return quote.state.unsettledStakes.isZero() ? quote : null;
  }, 180_000);
  const beforePosition = await program.account.position.fetchNullable(position);
  const beforeShares = BigInt(beforePosition?.shares.toString() || '0');
  const depositLamports = 20_000_000n;
  const quotedShares = depositLamports * (depositState.shares + 1n) / (depositState.nav + 1n);
  const minSharesOut = minimumOutput(quotedShares);
  const depositSignature = await sendMethod(program.methods.deposit(bn(depositLamports), bn(minSharesOut))
    .accountsStrict({ vault, position, staker: player.publicKey, systemProgram: SystemProgram.programId }), 'deposit');
  progress(`deposit confirmed: ${depositSignature}`);
  const afterDeposit = await program.account.position.fetch(position);
  const mintedShares = BigInt(afterDeposit.shares.toString()) - beforeShares;
  assert.ok(mintedShares >= minSharesOut, 'deposit minted at least the signed minimum shares');
  const withdrawalState = await waitFor('zero unsettled exposure before withdrawal', async () => {
    const quote = await vaultQuoteState(connection, program, vault);
    return quote.state.unsettledStakes.isZero() ? quote : null;
  }, 180_000);
  const quotedLamports = mintedShares * (withdrawalState.nav + 1n) / (withdrawalState.shares + 1n);
  const minLamportsOut = minimumOutput(quotedLamports);
  const withdrawSignature = await sendMethod(program.methods.withdraw(bn(mintedShares), bn(minLamportsOut))
    .accountsStrict({ vault, position, staker: player.publicKey }), 'withdraw');
  progress(`withdraw confirmed: ${withdrawSignature}`);
  const afterWithdraw = await program.account.position.fetch(position);
  assert.equal(BigInt(afterWithdraw.shares.toString()), beforeShares, 'withdraw burned the shares just minted');
  if (process.env.DEVNET_VAULT_ONLY === '1') {
    progress('vault-only smoke completed; round engine remains untouched');
    return;
  }

  // The engine opens rounds with 75 lead slots. Wait for a fresh betting window
  // to leave enough confirmed slots for a public-RPC transaction.
  let selected = null;
  let betSignature = null;
  const bettingDeadline = timeoutAt(240_000);
  while (Date.now() < bettingDeadline && !betSignature) {
    const state = await waitFor('engine state', engineState, 20_000);
    const candidate = state.round;
    const current = Number(state.currentSlot || 0);
    if (state.status !== 'ok' || candidate?.phase !== 'betting' || !candidate.startSlot ||
        Number(candidate.startSlot) - current < 35) {
      await delay(900);
      continue;
    }
    const round = pda(Buffer.from('round'), u64le(candidate.id));
    const nonce = BigInt(Date.now()) * 1000n + BigInt(Math.floor(Math.random() * 1000));
    const bet = pda(Buffer.from('bet'), round.toBuffer(), player.publicKey.toBuffer(), u64le(nonce));
    try {
      betSignature = await sendMethod(program.methods.placeBet(bn(nonce), bn(10_000_000), 40_000)
        .accountsStrict({ vault, round, bet, player: player.publicKey, systemProgram: SystemProgram.programId }), 'place_bet');
      selected = { id: candidate.id, round, bet, nonce, startSlot: BigInt(candidate.startSlot), endSlot: BigInt(candidate.endSlot) };
    } catch (error) {
      // A late inclusion may close this window. A transaction that landed
      // despite an RPC error is recognized by its unique Bet PDA.
      if (await program.account.bet.fetchNullable(bet).catch(() => null)) {
        selected = { id: candidate.id, round, bet, nonce, startSlot: BigInt(candidate.startSlot), endSlot: BigInt(candidate.endSlot) };
        betSignature = 'confirmed via Bet PDA after RPC error';
      } else if (/BettingClosed|block height exceeded|blockhash not found/i.test(String(error))) {
        await delay(1200);
      } else {
        throw error;
      }
    }
  }
  assert.ok(selected && betSignature, 'placed a devnet bet before the flight');
  progress(`bet in round ${selected.id} confirmed: ${betSignature}`);

  await waitFor('flight start', async () => (await connection.getSlot('confirmed')) > selected.startSlot, 90_000, 500);
  let cashoutSignature = null;
  try {
    cashoutSignature = await sendMethod(program.methods.requestCashout()
      .accountsStrict({ round: selected.round, bet: selected.bet, player: player.publicKey }), 'request_cashout');
  } catch (error) {
    const landed = await program.account.bet.fetch(selected.bet);
    if (landed.requestedBps === 0) throw error;
    cashoutSignature = 'confirmed via Bet PDA after RPC error';
  }
  const requested = await program.account.bet.fetch(selected.bet);
  assert.ok(requested.requestedBps > 10_000 && requested.requestedBps <= 40_000, 'cashout recorded during flight');
  progress(`cashout confirmed at ${requested.requestedBps} bps: ${cashoutSignature}`);

  const entropySlot = selected.endSlot + 1n;
  await waitFor('future entropy slot', async () => BigInt(await connection.getSlot('confirmed')) > entropySlot,
    180_000, 700);
  const sysvar = await connection.getAccountInfo(SYSVAR_SLOT_HASHES_PUBKEY, 'confirmed');
  assert.ok(sysvar, 'SlotHashes sysvar is available');
  const observedEntropyHash = slotHashAt(sysvar.data, entropySlot);
  progress(`observed entropy slot ${entropySlot}`);
  const revealed = await waitFor('round reveal', async () => {
    const account = await program.account.round.fetch(selected.round);
    return account.state === 1 ? account : null;
  }, 240_000, 1100);
  assert.deepEqual(Buffer.from(revealed.entropyHash), observedEntropyHash,
    'captured entropy equals exact end + 1 slot hash');
  const roundProof = await verifyRoundProof({
    roundId: selected.id,
    seed: Uint8Array.from(revealed.revealedSeed),
    commitment: Uint8Array.from(revealed.seedCommitment),
    slotHash: Uint8Array.from(revealed.entropyHash),
    crashBps: revealed.crashBps,
  });
  assert.equal(roundProof.ok, true, `round proof: ${roundProof.errors.join(', ')}`);
  progress(`round ${selected.id} proof verified`);

  let settled = await waitFor('bet settlement', async () => {
    const account = await program.account.bet.fetch(selected.bet);
    return account.settled ? account : null;
  }, 45_000, 900).catch(() => null);
  let settleSignature = 'engine settlement worker';
  if (!settled) {
    const expectedPayout = requested.requestedBps > 0 && requested.requestedBps <= revealed.crashBps
      ? BigInt(requested.stake.toString()) * BigInt(requested.requestedBps) / 10_000n : 0n;
    // The served IDL remains V2 until the staged V3 program is deployed. V3
    // carries this checked amount in the transaction for log-independent proof.
    const settlementArgs = idl.instructions.find((instruction) => instruction.name === 'settle_bet')?.args;
    assert.ok(settlementArgs && settlementArgs.length <= 1, 'supported settlement ABI');
    const settlement = settlementArgs.length === 1
      ? program.methods.settleBet(bn(expectedPayout)) : program.methods.settleBet();
    try {
      settleSignature = await sendMethod(settlement
        .accountsStrict({ vault, exitGuard, round: selected.round, bet: selected.bet, player: player.publicKey }), 'settle_bet');
    } catch (error) {
      const account = await program.account.bet.fetch(selected.bet);
      if (!account.settled) throw error;
    }
    settled = await program.account.bet.fetch(selected.bet);
  }
  assert.equal(settled.settled, true);
  const betProof = verifyBetSettlement({
    startSlot: revealed.startSlot.toString(), endSlot: revealed.endSlot.toString(),
    stakeLamports: settled.stake.toString(), maxCashoutBps: settled.maxCashoutBps,
    maxPayoutLamports: settled.maxPayout.toString(), requestedBps: settled.requestedBps,
    cashoutSlot: settled.cashoutSlot.toString(), payoutLamports: settled.payout.toString(),
    settled: settled.settled, roundState: 'revealed', crashBps: revealed.crashBps,
  });
  assert.equal(betProof.ok, true, `bet proof: ${betProof.errors.join(', ')}`);
  progress('settlement proof verified');

  process.stdout.write(JSON.stringify({
    cluster: 'devnet', programId: programId.toBase58(), player: player.publicKey.toBase58(),
    vault: vault.toBase58(), roundId: selected.id, round: selected.round.toBase58(), bet: selected.bet.toBase58(),
    depositSignature, withdrawSignature, betSignature, cashoutSignature, settleSignature,
    crashMultiplierBps: revealed.crashBps, requestedMultiplierBps: settled.requestedBps,
    payoutLamports: settled.payout.toString(), roundProof, betProof,
  }, null, 2) + '\n');
}

main().catch((error) => {
  process.stderr.write(`devnet smoke test failed: ${error instanceof Error ? error.stack : String(error)}\n`);
  process.exitCode = 1;
});
