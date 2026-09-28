import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import * as anchor from '@coral-xyz/anchor';
import { LAMPORTS_PER_SOL, PublicKey, SystemProgram } from '@solana/web3.js';

const programId = new PublicKey(process.env.CONTRACT_TEST_PROGRAM_ID);
const pda = (...seeds) => PublicKey.findProgramAddressSync(seeds, programId)[0];
const oldIdl = { ...JSON.parse(readFileSync(process.env.CONTRACT_TEST_IDL_PATH)),
  address: programId.toBase58() };
const newIdl = JSON.parse(readFileSync(process.env.CONTRACT_TEST_V4_IDL));
const v4Elf = readFileSync(process.env.CONTRACT_TEST_V4_ELF);
const loader = new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111');
const bn = (value) => new anchor.BN(value.toString());

test('saved live V2 vault, position and guard survive the exact V4 upgrade',
  { timeout: 600_000 }, async () => {
    const provider = anchor.AnchorProvider.env();
    provider.opts.commitment = 'confirmed';
    provider.opts.preflightCommitment = 'confirmed';
    anchor.setProvider(provider);
    const oldProgram = new anchor.Program(oldIdl, provider);
    const admin = provider.wallet.publicKey;
    const vault = pda(Buffer.from('vault'));
    const guard = pda(Buffer.from('exit_guard'), vault.toBuffer());
    const position = pda(Buffer.from('position'), admin.toBuffer());
    const router = pda(Buffer.from('referral_router_v4'), vault.toBuffer());
    const programData = PublicKey.findProgramAddressSync([programId.toBuffer()], loader)[0];
    const root = Buffer.alloc(32, 7);

    await oldProgram.methods.initializeVault(admin, admin, [...root], 25)
      .accountsStrict({ vault, programData, admin, payer: admin,
        systemProgram: SystemProgram.programId }).rpc();
    await oldProgram.methods.initializeExitGuard()
      .accountsStrict({ vault, exitGuard: guard, admin, payer: admin,
        systemProgram: SystemProgram.programId }).rpc();
    await oldProgram.methods.deposit(bn(LAMPORTS_PER_SOL), bn(LAMPORTS_PER_SOL))
      .accountsStrict({ vault, position, staker: admin,
        systemProgram: SystemProgram.programId }).rpc();

    const before = await provider.connection.getMultipleAccountsInfo(
      [vault, position, guard], 'confirmed');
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
      [vault, position, guard], 'confirmed');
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
    await program.methods.initializeReferralRouterV4()
      .accountsStrict({ vault, router, admin, payer: admin,
        systemProgram: SystemProgram.programId }).rpc();
    assert.equal((await program.account.referralRouterV4.fetch(router)).vault.toBase58(),
      vault.toBase58());
    await program.methods.withdraw(bn(200_000_000), bn(200_000_000))
      .accountsStrict({ vault, position, staker: admin }).rpc();
    assert.equal((await program.account.position.fetch(position)).shares.toNumber(),
      800_000_000);
  });
