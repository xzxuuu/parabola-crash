import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import * as anchor from '@coral-xyz/anchor';
import { Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction } from '@solana/web3.js';

const repo = dirname(dirname(fileURLToPath(import.meta.url)));
const fixture = join(repo, 'tests', 'fixtures', 'cpi-probe');
const idl = JSON.parse(readFileSync(process.env.CONTRACT_TEST_IDL_PATH ??
  join(repo, 'target', 'idl', 'crash_bankroll.json'), 'utf8'));
const programId = new PublicKey(idl.address);
const loader = new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111');
const pda = (...seeds) => PublicKey.findProgramAddressSync(seeds, programId)[0];
const bn = (value) => new anchor.BN(value.toString());
const u64le = (value) => {
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64LE(BigInt(value));
  return bytes;
};

test('referral-relevant game actions reject CPI and roll back Bet initialization',
  { timeout: 240_000 }, async () => {
    const provider = anchor.AnchorProvider.env();
    provider.opts.commitment = 'confirmed';
    provider.opts.preflightCommitment = 'confirmed';
    anchor.setProvider(provider);
    const program = new anchor.Program(idl, provider);
    const connection = provider.connection;
    const admin = provider.wallet.publicKey;
    const vault = pda(Buffer.from('vault'));
    const exitGuard = pda(Buffer.from('exit_guard'), vault.toBuffer());
    const programData = PublicKey.findProgramAddressSync([programId.toBuffer()], loader)[0];
    const position = pda(Buffer.from('position'), admin.toBuffer());

    // Build and deploy a localnet-only program which invokes Crash and tries
    // to ignore its error. The runtime must fail the entire transaction.
    execFileSync('cargo', ['build-sbf', '--manifest-path', join(fixture, 'Cargo.toml'), '--', '--locked'],
      { cwd: repo, timeout: 120_000, stdio: 'pipe' });
    const temp = mkdtempSync(join(tmpdir(), 'crash-cpi-probe-'));
    try {
      const wrapper = Keypair.generate();
      const wrapperKey = join(temp, 'wrapper-keypair.json');
      writeFileSync(wrapperKey, JSON.stringify([...wrapper.secretKey]), { mode: 0o600 });
      execFileSync('solana', ['program', 'deploy', '--url', connection.rpcEndpoint,
        '--keypair', process.env.ANCHOR_WALLET, '--program-id', wrapperKey,
        join(fixture, 'target', 'deploy', 'cpi_probe.so')],
      { cwd: repo, timeout: 120_000, stdio: 'pipe' });

      const probe = async (target) => {
        const instruction = new TransactionInstruction({
          programId: wrapper.publicKey,
          keys: [{ pubkey: programId, isSigner: false, isWritable: false }, ...target.keys],
          data: target.data,
        });
        const latest = await connection.getLatestBlockhash('confirmed');
        const transaction = new Transaction({ feePayer: admin, recentBlockhash: latest.blockhash }).add(instruction);
        const signed = await provider.wallet.signTransaction(transaction);
        const signature = await connection.sendRawTransaction(signed.serialize(), { skipPreflight: true });
        const status = await connection.confirmTransaction({ signature, ...latest }, 'confirmed');
        assert.notEqual(status.value.err, null,
          'a failed inner CPI fails the entire transaction even when the wrapper ignores its result');
        const receipt = await connection.getTransaction(signature,
          { commitment: 'confirmed', maxSupportedTransactionVersion: 0 });
        assert.notEqual(receipt?.meta?.err, null);
        const logs = (receipt?.meta?.logMessages ?? []).join('\n');
        assert.match(logs, /CpiNotSupported/);
        return logs;
      };

      await program.methods.initializeVault(admin, admin,
        [...createHash('sha256').update(randomBytes(32)).digest()], 25)
        .accountsStrict({ vault, programData, admin, payer: admin, systemProgram: SystemProgram.programId }).rpc();
      const beforeFee = await connection.getAccountInfo(vault, 'confirmed');
      const collect = await program.methods.collectFees(bn(1))
        .accountsStrict({ vault, feeRecipient: admin }).instruction();
      await probe(collect);
      const afterFee = await connection.getAccountInfo(vault, 'confirmed');
      assert.deepEqual(afterFee?.data, beforeFee?.data);
      assert.equal(afterFee?.lamports, beforeFee?.lamports);
      await assert.rejects(program.methods.collectFees(bn(0))
        .accountsStrict({ vault, feeRecipient: admin }).rpc(), /ZeroAmount/,
      'a direct top-level call passes the CPI guard and reaches normal validation');

      await program.methods.initializeExitGuard()
        .accountsStrict({ vault, exitGuard, admin, payer: admin, systemProgram: SystemProgram.programId }).rpc();
      await program.methods.deposit(bn(2_000_000_000), bn(2_000_000_000))
        .accountsStrict({ vault, position, staker: admin, systemProgram: SystemProgram.programId }).rpc();
      await program.methods.fundOperatorBond(bn(1_000_000_000))
        .accountsStrict({ vault, operator: admin, systemProgram: SystemProgram.programId }).rpc();
      const round = pda(Buffer.from('round'), u64le(0));
      const start = (await connection.getSlot('confirmed')) + 140;
      await program.methods.openRound(bn(0), bn(start), bn(10))
        .accountsStrict({ vault, exitGuard, round, operator: admin,
          systemProgram: SystemProgram.programId }).rpc();
      const bet = pda(Buffer.from('bet'), round.toBuffer(), admin.toBuffer(), u64le(7));
      const placement = await program.methods.placeBet(bn(7), bn(10_000_000), 10_103)
        .accountsStrict({ vault, round, bet, player: admin,
          systemProgram: SystemProgram.programId }).instruction();
      const vaultBefore = await connection.getAccountInfo(vault, 'confirmed');
      const roundBefore = await connection.getAccountInfo(round, 'confirmed');
      await probe(placement);
      assert.equal(await connection.getAccountInfo(bet, 'confirmed'), null,
        'failed CPI did not create the wallet Bet account');
      const vaultAfter = await connection.getAccountInfo(vault, 'confirmed');
      const roundAfter = await connection.getAccountInfo(round, 'confirmed');
      assert.deepEqual(vaultAfter?.data, vaultBefore?.data);
      assert.equal(vaultAfter?.lamports, vaultBefore?.lamports);
      assert.deepEqual(roundAfter?.data, roundBefore?.data);
      assert.equal(roundAfter?.lamports, roundBefore?.lamports);
      await program.methods.placeBet(bn(7), bn(10_000_000), 10_103)
        .accountsStrict({ vault, round, bet, player: admin,
          systemProgram: SystemProgram.programId }).rpc();
      assert.ok(await connection.getAccountInfo(bet, 'confirmed'),
        'the same valid placement succeeds directly after rejected CPI');
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  });
