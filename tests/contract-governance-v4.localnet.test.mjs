import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import * as anchor from '@coral-xyz/anchor';
import { Keypair, PublicKey, SystemProgram, Transaction,
  TransactionInstruction } from '@solana/web3.js';

const repo = dirname(dirname(fileURLToPath(import.meta.url)));
const fixture = join(repo, 'tests', 'fixtures', 'governance-cpi');
const idl = JSON.parse(readFileSync(process.env.CONTRACT_TEST_IDL_PATH ??
  join(repo, 'target', 'idl', 'crash_bankroll.json'), 'utf8'));
const programId = new PublicKey(idl.address);
const loader = new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111');
const pda = (...seeds) => PublicKey.findProgramAddressSync(seeds, programId)[0];
const bn = (value) => new anchor.BN(value.toString());
const sha = (value) => createHash('sha256').update(value).digest();
const u64le = (value) => {
  const out = Buffer.alloc(8);
  out.writeBigUInt64LE(BigInt(value));
  return out;
};

test('governance admin and zero-data treasury PDAs act through CPI with a separate rent payer',
  { timeout: 300_000 }, async () => {
    const provider = anchor.AnchorProvider.env();
    provider.opts.commitment = 'confirmed';
    provider.opts.preflightCommitment = 'confirmed';
    anchor.setProvider(provider);
    const connection = provider.connection;
    assert.match(connection.rpcEndpoint, /^http:\/\/(127\.0\.0\.1|localhost):\d+\/?$/,
      'the authority change and governance fixture run only against ephemeral localnet');
    const program = new anchor.Program(idl, provider);
    const wallet = provider.wallet.publicKey;
    const rentPayer = Keypair.generate();
    const vault = pda(Buffer.from('vault'));
    const exitGuard = pda(Buffer.from('exit_guard'), vault.toBuffer());
    const router = pda(Buffer.from('referral_router_v4'), vault.toBuffer());
    const programData = PublicKey.findProgramAddressSync([programId.toBuffer()], loader)[0];
    const temporary = mkdtempSync(join(tmpdir(), 'crash-governance-cpi-'));
    try {
      execFileSync('cargo', ['build-sbf', '--manifest-path', join(fixture, 'Cargo.toml'),
        '--', '--locked'], { cwd: repo, timeout: 120_000, stdio: 'pipe' });
      const governance = Keypair.generate();
      const governanceKey = join(temporary, 'governance-keypair.json');
      writeFileSync(governanceKey, JSON.stringify([...governance.secretKey]), { mode: 0o600 });
      execFileSync('solana', ['program', 'deploy', '--use-rpc', '--url', connection.rpcEndpoint,
        '--keypair', process.env.ANCHOR_WALLET, '--program-id', governanceKey,
        join(fixture, 'target', 'deploy', 'governance_cpi.so')],
      { cwd: repo, timeout: 120_000, stdio: 'pipe' });
      const [governanceAdmin] = PublicKey.findProgramAddressSync(
        [Buffer.from('admin')], governance.publicKey);
      const [treasury] = PublicKey.findProgramAddressSync(
        [Buffer.from('treasury')], governance.publicKey);
      const [wrongAdmin] = PublicKey.findProgramAddressSync(
        [Buffer.from('wrong')], governance.publicKey);

      execFileSync('solana', ['program', 'set-upgrade-authority', '--url', connection.rpcEndpoint,
        '--keypair', process.env.ANCHOR_WALLET,
        '--upgrade-authority', process.env.ANCHOR_WALLET,
        '--new-upgrade-authority', governanceAdmin.toBase58(),
        '--skip-new-upgrade-authority-signer-check', programId.toBase58()],
      { cwd: repo, timeout: 60_000, stdio: 'pipe' });
      const loaderState = await connection.getAccountInfo(programData, 'confirmed');
      assert.equal(loaderState?.data[12], 1);
      assert.equal(new PublicKey(loaderState.data.subarray(13, 45)).toBase58(),
        governanceAdmin.toBase58());

      await provider.sendAndConfirm(new Transaction().add(
        SystemProgram.transfer({ fromPubkey: wallet, toPubkey: rentPayer.publicKey,
          lamports: 100_000_000 }),
        SystemProgram.transfer({ fromPubkey: wallet, toPubkey: treasury,
          lamports: 100_000_000 }),
      ));
      const treasuryBefore = await connection.getAccountInfo(treasury, 'confirmed');
      assert.equal(treasuryBefore?.owner.toBase58(), SystemProgram.programId.toBase58());
      assert.equal(treasuryBefore?.data.length, 0);

      const governanceCall = async (mode, target, signers = []) => {
        const controlled = [governanceAdmin.toBase58(), treasury.toBase58(),
          wrongAdmin.toBase58()];
        const wrapper = new TransactionInstruction({
          programId: governance.publicKey,
          keys: [{ pubkey: programId, isSigner: false, isWritable: false },
            ...target.keys.map((key) => ({ ...key,
              isSigner: controlled.includes(key.pubkey.toBase58()) ? false : key.isSigner }))],
          data: Buffer.concat([Buffer.from([mode]), target.data]),
        });
        return provider.sendAndConfirm(new Transaction().add(wrapper), signers);
      };
      const payer = rentPayer.publicKey;
      const seed = [...sha(randomBytes(32))];
      const vaultInit = await program.methods.initializeVault(wallet, treasury, seed, 25)
        .accountsStrict({ vault, programData, admin: governanceAdmin, payer,
          systemProgram: SystemProgram.programId }).instruction();
      const payerBefore = await connection.getBalance(payer, 'confirmed');
      await governanceCall(0, vaultInit, [rentPayer]);
      assert.equal((await program.account.vault.fetch(vault)).admin.toBase58(),
        governanceAdmin.toBase58());
      assert.ok((await connection.getBalance(payer, 'confirmed')) < payerBefore,
        'rent came from the ordinary payer wallet, not the unfunded admin PDA');
      const guardInit = await program.methods.initializeExitGuard()
        .accountsStrict({ vault, exitGuard, admin: governanceAdmin, payer,
          systemProgram: SystemProgram.programId }).instruction();
      await governanceCall(0, guardInit, [rentPayer]);

      const routerInit = (admin) => program.methods.initializeReferralRouterV4()
        .accountsStrict({ vault, router, admin, payer,
          systemProgram: SystemProgram.programId }).instruction();
      await assert.rejects(governanceCall(2, await routerInit(governanceAdmin), [rentPayer]),
        'an unsigned admin PDA cannot initialize the router');
      await assert.rejects(governanceCall(3, await routerInit(wrongAdmin), [rentPayer]),
        'a different signed governance PDA cannot substitute for saved Vault.admin');
      assert.equal(await connection.getAccountInfo(router, 'confirmed'), null);
      await governanceCall(0, await routerInit(governanceAdmin), [rentPayer]);

      const campaignHash = sha('v4-governed-localnet');
      const escrow = pda(Buffer.from('referral_escrow_v4'), campaignHash);
      const start = (await connection.getSlot('confirmed')) + 200;
      const escrowInit = await program.methods.initializeReferralEscrowV4(
        [...campaignHash], [...sha('v4-governance-policy')], bn(start), bn(100),
        100, 10_000, bn(5_000_000), bn(20_000_000), bn(1_000_000),
        bn(2_000_000), bn(100))
        .accountsStrict({ vault, escrow, admin: governanceAdmin, payer,
          systemProgram: SystemProgram.programId }).instruction();
      await governanceCall(0, escrowInit, [rentPayer]);
      const epoch = pda(Buffer.from('referral_epoch_v4'), escrow.toBuffer(), u64le(0));
      await program.methods.openReferralEpochV4(bn(0))
        .accountsStrict({ escrow, epoch, payer,
          systemProgram: SystemProgram.programId }).signers([rentPayer]).rpc();

      await assert.rejects(program.methods.fundReferralEscrowV4(bn(1_000_000))
        .accountsStrict({ escrow, funder: payer,
          systemProgram: SystemProgram.programId }).signers([rentPayer]).rpc(),
      'an unrelated System wallet cannot substitute for the fixed funder PDA');
      const funding = await program.methods.fundReferralEscrowV4(bn(20_000_000))
        .accountsStrict({ escrow, funder: treasury,
          systemProgram: SystemProgram.programId }).instruction();
      await governanceCall(1, funding);
      let campaign = await program.account.referralEscrowV4.fetch(escrow);
      assert.equal(campaign.totalFunded.toNumber(), 20_000_000);
      assert.equal(campaign.available.toNumber(), 20_000_000);
      assert.equal((await connection.getAccountInfo(treasury, 'confirmed')).data.length, 0);
      const activate = await program.methods.activateReferralEscrowV4()
        .accountsStrict({ router, escrow, epoch, admin: governanceAdmin }).instruction();
      await governanceCall(0, activate);
      assert.equal((await program.account.referralEscrowV4.fetch(escrow)).phase, 1);

      const convert = new TransactionInstruction({ programId: governance.publicKey,
        keys: [{ pubkey: treasury, isSigner: false, isWritable: true },
          { pubkey: SystemProgram.programId, isSigner: false, isWritable: false }],
        data: Buffer.from([4]) });
      await provider.sendAndConfirm(new Transaction().add(convert));
      const dataBearing = await connection.getAccountInfo(treasury, 'confirmed');
      assert.equal(dataBearing?.owner.toBase58(), governance.publicKey.toBase58());
      assert.equal(dataBearing?.data.length, 8);
      const escrowBeforeRejectedFunding = await connection.getAccountInfo(escrow, 'confirmed');
      await assert.rejects(governanceCall(1, await program.methods.fundReferralEscrowV4(bn(1))
        .accountsStrict({ escrow, funder: treasury,
          systemProgram: SystemProgram.programId }).instruction()),
      /InvalidAuthority/, 'a data-bearing treasury cannot be a System transfer source');
      assert.equal((await connection.getAccountInfo(escrow, 'confirmed')).lamports,
        escrowBeforeRejectedFunding.lamports);

      const close = await program.methods.closeReferralAccrualV4()
        .accountsStrict({ router, escrow, admin: governanceAdmin }).instruction();
      await governanceCall(0, close);
      await program.methods.finishReferralCloseoutV4().accountsStrict({ escrow }).rpc();
      const treasuryBeforeReturn = await connection.getBalance(treasury, 'confirmed');
      await program.methods.withdrawReferralSurplusV4(bn(20_000_000))
        .accountsStrict({ escrow, promotionFunder: treasury }).rpc();
      assert.equal(await connection.getBalance(treasury, 'confirmed'),
        treasuryBeforeReturn + 20_000_000);
      campaign = await program.account.referralEscrowV4.fetch(escrow);
      assert.equal(campaign.totalFunded.toNumber(), 20_000_000);
      assert.equal(campaign.totalWithdrawn.toNumber(), 20_000_000);
      assert.equal(campaign.available.toNumber(), 0);
      assert.equal(campaign.phase, 3);

      const cancelledHash = sha('v4-governed-cancel-localnet');
      const cancelled = pda(Buffer.from('referral_escrow_v4'), cancelledHash);
      const cancelInit = await program.methods.initializeReferralEscrowV4(
        [...cancelledHash], [...sha('v4-governance-cancel-policy')],
        bn((await connection.getSlot('confirmed')) + 100), bn(100), 100, 10_000,
        bn(5_000_000), bn(20_000_000), bn(1_000_000), bn(2_000_000), bn(100))
        .accountsStrict({ vault, escrow: cancelled, admin: governanceAdmin, payer,
          systemProgram: SystemProgram.programId }).instruction();
      await governanceCall(0, cancelInit, [rentPayer]);
      await governanceCall(0, await program.methods.cancelUnactivatedReferralEscrowV4()
        .accountsStrict({ escrow: cancelled, admin: governanceAdmin }).instruction());
      assert.equal((await program.account.referralEscrowV4.fetch(cancelled)).phase, 3);
    } finally {
      rmSync(temporary, { recursive: true, force: true });
    }
  });
