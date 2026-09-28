import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import * as anchor from '@coral-xyz/anchor';
import { Connection, Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram,
  SYSVAR_SLOT_HASHES_PUBKEY } from '@solana/web3.js';
import { EngineStore } from '../apps/engine/src/store.ts';
import { SourceOnlyMixedV4SettlementExecutor }
  from '../apps/engine/src/mixed-v4-settlement-executor.ts';
import { SourceOnlyMixedV4SettlementGateway }
  from '../apps/engine/src/mixed-v4-settlement.ts';

const programId = new PublicKey(process.env.CONTRACT_TEST_PROGRAM_ID);
const pda = (...seeds) => PublicKey.findProgramAddressSync(seeds, programId)[0];
const oldIdl = { ...JSON.parse(readFileSync(process.env.CONTRACT_TEST_IDL_PATH)),
  address: programId.toBase58() };
const v4IdlBytes = readFileSync(process.env.CONTRACT_TEST_V4_IDL);
const newIdl = JSON.parse(v4IdlBytes);
const v4Elf = readFileSync(process.env.CONTRACT_TEST_V4_ELF);
const loader = new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111');
const bn = (value) => new anchor.BN(value.toString());
const sha = (value) => createHash('sha256').update(value).digest();
const u64le = (value) => {
  const out = Buffer.alloc(8);
  out.writeBigUInt64LE(BigInt(value));
  return out;
};

test('saved V2 state supports a complete Play round after the exact V4 upgrade',
  { timeout: 600_000 }, async () => {
    const provider = anchor.AnchorProvider.env();
    provider.opts.commitment = 'confirmed';
    provider.opts.preflightCommitment = 'confirmed';
    anchor.setProvider(provider);
    const oldProgram = new anchor.Program(oldIdl, provider);
    const admin = provider.wallet.publicKey;
    const operator = Keypair.generate();
    const vault = pda(Buffer.from('vault'));
    const guard = pda(Buffer.from('exit_guard'), vault.toBuffer());
    const position = pda(Buffer.from('position'), admin.toBuffer());
    const play = pda(Buffer.from('play'), admin.toBuffer());
    const session = pda(Buffer.from('play_session'), admin.toBuffer());
    const delegate = Keypair.generate();
    const router = pda(Buffer.from('referral_router_v4'), vault.toBuffer());
    const programData = PublicKey.findProgramAddressSync([programId.toBuffer()], loader)[0];
    const roundSeed = Buffer.alloc(32, 7);
    const root = sha(roundSeed);
    for (const lamports of [2, 2, 1].map((sol) => sol * LAMPORTS_PER_SOL)) {
      const signature = await provider.connection.requestAirdrop(operator.publicKey,
        lamports);
      const confirmation = await provider.connection.confirmTransaction(signature,
        'confirmed');
      assert.equal(confirmation.value.err, null);
    }

    await oldProgram.methods.initializeVault(operator.publicKey, admin, [...root], 25)
      .accountsStrict({ vault, programData, admin, payer: admin,
        systemProgram: SystemProgram.programId }).rpc();
    await oldProgram.methods.initializeExitGuard()
      .accountsStrict({ vault, exitGuard: guard, admin, payer: admin,
        systemProgram: SystemProgram.programId }).rpc();
    await oldProgram.methods.deposit(bn(LAMPORTS_PER_SOL), bn(LAMPORTS_PER_SOL))
      .accountsStrict({ vault, position, staker: admin,
        systemProgram: SystemProgram.programId }).rpc();
    await oldProgram.methods.fundOperatorBond(bn(LAMPORTS_PER_SOL))
      .accountsStrict({ vault, operator: operator.publicKey,
        systemProgram: SystemProgram.programId }).signers([operator]).rpc();
    await oldProgram.methods.fundAndAuthorizePlay(bn(200_000_000), delegate.publicKey,
      bn((await provider.connection.getSlot('confirmed')) + 1_000),
      bn(50_000_000), bn(50_000_000))
      .accountsStrict({ play, session, owner: admin,
        systemProgram: SystemProgram.programId }).rpc();

    const before = await provider.connection.getMultipleAccountsInfo(
      [vault, position, guard, play, session], 'confirmed');
    assert.ok(before.every(Boolean));
    const oldVault = await oldProgram.account.vault.fetch(vault);
    assert.equal(oldVault.totalShares.toNumber(), LAMPORTS_PER_SOL);

    // Same address and upgrade authority as the live Devnet deployment, but
    // every transaction here goes to the disposable loopback validator.
    execFileSync('solana', ['program', 'deploy', '--use-rpc', '--url',
      provider.connection.rpcEndpoint, '--keypair', process.env.ANCHOR_WALLET,
      '--upgrade-authority', process.env.ANCHOR_WALLET,
      '--program-id', programId.toBase58(), process.env.CONTRACT_TEST_V4_ELF],
    { stdio: 'pipe', timeout: 360_000 });

    const data = await provider.connection.getAccountInfo(programData, 'confirmed');
    assert.ok(data?.data.subarray(45, 45 + v4Elf.length).equals(v4Elf),
      'ProgramData contains the exact staged V4 ELF');
    const upgradeSlot = Number(data.data.readBigUInt64LE(4));
    const activationDeadline = Date.now() + 30_000;
    while (await provider.connection.getSlot('finalized') <= upgradeSlot + 1) {
      assert.ok(Date.now() < activationDeadline, 'V4 program did not reach an active slot');
      await delay(250);
    }
    const after = await provider.connection.getMultipleAccountsInfo(
      [vault, position, guard, play, session], 'confirmed');
    for (let index = 0; index < before.length; index += 1) {
      assert.equal(after[index].lamports, before[index].lamports);
      assert.deepEqual(after[index].data, before[index].data,
        'upgrade must not rewrite existing protocol accounts');
    }

    const program = new anchor.Program(newIdl, provider);
    const newVault = await program.account.vault.fetch(vault);
    const newPosition = await program.account.position.fetch(position);
    assert.equal(newVault.totalShares.toNumber(), LAMPORTS_PER_SOL);
    assert.equal(newPosition.shares.toNumber(), LAMPORTS_PER_SOL);
    assert.equal((await program.account.exitGuard.fetch(guard)).vault.toBase58(),
      vault.toBase58());
    assert.equal((await program.account.playAccount.fetch(play)).balance.toNumber(),
      200_000_000);
    assert.equal((await program.account.playSession.fetch(session)).delegate.toBase58(),
      delegate.publicKey.toBase58());
    await program.methods.initializeReferralRouterV4()
      .accountsStrict({ vault, router, admin, payer: admin,
        systemProgram: SystemProgram.programId }).rpc();
    assert.equal((await program.account.referralRouterV4.fetch(router)).vault.toBase58(),
      vault.toBase58());
    await program.methods.withdraw(bn(200_000_000), bn(200_000_000))
      .accountsStrict({ vault, position, staker: admin }).rpc();
    assert.equal((await program.account.position.fetch(position)).shares.toNumber(),
      800_000_000);

    const round = pda(Buffer.from('round'), u64le(0));
    const playBet = pda(Buffer.from('play_bet'), round.toBuffer(), admin.toBuffer());
    const start = (await provider.connection.getSlot('confirmed')) + 60;
    await program.methods.openRound(bn(0), bn(start), bn(80))
      .accountsStrict({ vault, exitGuard: guard, round,
        operator: operator.publicKey, systemProgram: SystemProgram.programId })
      .signers([operator]).rpc();
    await program.methods.placePlayBet(bn(20_000_000), 20_000)
      .accountsStrict({ vault, round, play, session, playBet,
        delegate: delegate.publicKey, sponsor: admin,
        systemProgram: SystemProgram.programId })
      .signers([delegate]).rpc();
    assert.equal((await program.account.playAccount.fetch(play)).balance.toNumber(),
      180_000_000);
    assert.equal((await program.account.playSession.fetch(session)).usedStake.toNumber(),
      20_000_000);
    assert.equal((await program.account.playBet.fetch(playBet)).player.toBase58(),
      admin.toBase58());
    const waitForSlot = async (target) => {
      const deadline = Date.now() + 120_000;
      while (await provider.connection.getSlot('confirmed') < target) {
        assert.ok(Date.now() < deadline, `localnet did not reach slot ${target}`);
        await delay(200);
      }
    };
    await waitForSlot(start + 2);
    await program.methods.requestPlayCashout()
      .accountsStrict({ round, playBet, session, authority: delegate.publicKey,
        sponsor: admin }).signers([delegate]).rpc();
    const requested = await program.account.playBet.fetch(playBet);
    assert.ok(requested.requestedBps > 10_000);
    await waitForSlot(start + 82);
    await program.methods.captureEntropy()
      .accountsStrict({ round, slotHashes: SYSVAR_SLOT_HASHES_PUBKEY }).rpc();
    await program.methods.revealRound([...roundSeed])
      .accountsStrict({ vault, round }).rpc();
    const outcome = await program.account.round.fetch(round);
    const payout = outcome.crashBps >= requested.requestedBps
      ? Math.floor(requested.stake.toNumber() * requested.requestedBps / 10_000) : 0;
    const finalizedData = await provider.connection.getAccountInfo(programData, 'finalized');
    const gateway = await SourceOnlyMixedV4SettlementGateway.create(
      provider.connection, programId, { network: 'localnet', allowLocalnet: true,
        programDataSha256: sha(finalizedData.data).toString('hex'),
        idlSha256: sha(v4IdlBytes).toString('hex'), candidateIdlBytes: v4IdlBytes });
    const scan = await gateway.scanRound('0');
    assert.equal(scan.action, 'settle');
    assert.equal(scan.outstandingBets, '1');
    assert.equal(scan.bets[0].kind, 'play');
    assert.equal(scan.bets[0].address, playBet.toBase58());
    const batch = await gateway.prepareNextBatch(scan);
    assert.equal(batch.length, 1);
    assert.equal(batch[0].expectedPayoutLamports, BigInt(payout));
    const auditUrl = new URL(provider.connection.rpcEndpoint);
    auditUrl.hostname = auditUrl.hostname === '127.0.0.1'
      ? 'localhost' : '127.0.0.1';
    const receiptRpcs = [provider.connection,
      new Connection(auditUrl.toString(), 'finalized')];
    const directory = mkdtempSync(join(tmpdir(), 'parabola-v2-v4-mixed-'));
    const journalPath = join(directory, 'settlement.sqlite');
    const journalKey = randomBytes(32);
    const leaseHolder = randomBytes(16).toString('hex');
    const executor = (store) => new SourceOnlyMixedV4SettlementExecutor({
      planner: gateway, store, operator,
      assertLease: () => store.ownsLease('operator', leaseHolder), receiptRpcs,
    });
    let signature;
    try {
      const firstStore = new EngineStore(journalPath, journalKey);
      try {
        firstStore.acquireLease('operator', leaseHolder, 30_000);
        const first = await executor(firstStore).runOnce('0');
        assert.ok(['submitted', 'submission_unknown'].includes(first.kind));
        signature = first.signature;
        const pending = firstStore.db.prepare(`SELECT signature,status,action
          FROM mixed_v4_settlement_attempts`).get();
        assert.equal(pending.signature, signature);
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
          receipt = await restarted.runOnce('0');
          if (receipt.kind === 'finalized_success') break;
          assert.ok(['pending', 'submitted', 'submission_unknown'].includes(receipt.kind));
          assert.equal(receipt.signature, signature);
          await delay(500);
        }
        assert.equal(receipt?.kind, 'finalized_success');
        assert.equal(receipt.signature, signature,
          'restart must reconcile the originally signed settlement');
      } finally {
        secondStore.releaseLease('operator', leaseHolder);
        secondStore.close();
      }
    } finally { rmSync(directory, { recursive: true, force: true }); }
    assert.equal((await program.account.playBet.fetch(playBet)).settled, true);
    assert.equal((await program.account.playAccount.fetch(play)).balance.toNumber(),
      180_000_000 + payout);
    assert.equal((await program.account.vault.fetch(vault)).unsettledStakes.toNumber(), 0);
  });
