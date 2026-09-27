import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import * as anchor from '@coral-xyz/anchor';
import { Keypair, PublicKey, SystemProgram, Transaction } from '@solana/web3.js';

const idl = JSON.parse(readFileSync(process.env.CONTRACT_TEST_IDL_PATH ??
  new URL('../target/idl/crash_bankroll.json', import.meta.url)));
const programId = new PublicKey(idl.address);
const pda = (...seeds) => PublicKey.findProgramAddressSync(seeds, programId)[0];
const sha = (value) => createHash('sha256').update(value).digest();
const bn = (value) => new anchor.BN(value.toString());
const u64le = (value) => { const out = Buffer.alloc(8); out.writeBigUInt64LE(BigInt(value)); return out; };

async function waitForSlot(connection, target) {
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    if (await connection.getSlot('confirmed') >= target) return;
    await delay(150);
  }
  throw new Error(`slot ${target} was not reached`);
}

test('V4 funded but unactivated campaign can close after its missed start and return principal',
  { timeout: 180_000 }, async () => {
    const provider = anchor.AnchorProvider.env();
    provider.opts.commitment = 'confirmed';
    provider.opts.preflightCommitment = 'confirmed';
    anchor.setProvider(provider);
    const program = new anchor.Program(idl, provider);
    const connection = provider.connection;
    const admin = provider.wallet.publicKey;
    const funder = Keypair.generate();
    const vault = pda(Buffer.from('vault'));
    const router = pda(Buffer.from('referral_router_v4'), vault.toBuffer());
    const campaignHash = sha('v4-missed-start-cancel-localnet');
    const escrow = pda(Buffer.from('referral_escrow_v4'), campaignHash);
    const epoch = pda(Buffer.from('referral_epoch_v4'), escrow.toBuffer(), u64le(0));
    const loader = new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111');
    const programData = PublicKey.findProgramAddressSync([programId.toBuffer()], loader)[0];

    await program.methods.initializeVault(Keypair.generate().publicKey, funder.publicKey,
      [...sha(randomBytes(32))], 25)
      .accountsStrict({ vault, programData, admin, payer: admin, systemProgram: SystemProgram.programId }).rpc();
    await provider.sendAndConfirm(new Transaction().add(
      SystemProgram.transfer({ fromPubkey: admin, toPubkey: funder.publicKey, lamports: 30_000_000 })));
    await program.methods.initializeReferralRouterV4().accountsStrict({ vault, router, admin,
      payer: admin, systemProgram: SystemProgram.programId }).rpc();
    const start = (await connection.getSlot('confirmed')) + 30;
    await assert.rejects(program.methods.initializeReferralEscrowV4(
      [...campaignHash], [...sha('v4-cancel-policy')], bn(start), bn(100),
      100, 10_000, bn(5_000_000), bn(20_000_000), bn(30_000), bn(4_000_000), bn(100))
      .accountsStrict({ vault, escrow, admin, payer: admin, systemProgram: SystemProgram.programId }).rpc(),
    /InvalidReferralPolicy/, 'minimum award must fund a zero-data destination rent floor');
    await program.methods.initializeReferralEscrowV4([...campaignHash], [...sha('v4-cancel-policy')],
      bn(start), bn(100), 100, 10_000, bn(5_000_000), bn(20_000_000),
      bn(1_000_000), bn(4_000_000), bn(100))
      .accountsStrict({ vault, escrow, admin, payer: admin, systemProgram: SystemProgram.programId }).rpc();
    await program.methods.openReferralEpochV4(bn(0))
      .accountsStrict({ escrow, epoch, payer: funder.publicKey,
        systemProgram: SystemProgram.programId }).signers([funder]).rpc();
    await program.methods.fundReferralEscrowV4(bn(20_000_000))
      .accountsStrict({ escrow, funder: funder.publicKey, systemProgram: SystemProgram.programId })
      .signers([funder]).rpc();
    await waitForSlot(connection, start + 1);
    await assert.rejects(program.methods.activateReferralEscrowV4()
      .accountsStrict({ router, escrow, epoch, admin }).rpc(), /ReferralV4Phase/,
    'activation must not be backdated after the start slot');
    const before = await program.account.referralEscrowV4.fetch(escrow);
    assert.equal(before.phase, 0);
    assert.equal(before.available.toNumber(), 20_000_000);
    await program.methods.expireUnactivatedReferralEscrowV4()
      .accountsStrict({ escrow }).rpc();
    const closed = await program.account.referralEscrowV4.fetch(escrow);
    assert.equal(closed.phase, 3);
    assert.equal(closed.pendingBets.toNumber(), 0);
    assert.equal(closed.potentialLocked.toNumber(), 0);
    assert.equal(closed.epochPoolLocked.toNumber(), 0);
    assert.equal((await program.account.referralRouterV4.fetch(router)).activeCampaign.toBase58(),
      SystemProgram.programId.toBase58());
    await assert.rejects(program.methods.cancelUnactivatedReferralEscrowV4()
      .accountsStrict({ escrow, admin }).rpc(), /ReferralV4Pending/,
    'closed campaign cannot be cancelled twice');
    const funderBefore = await connection.getBalance(funder.publicKey, 'confirmed');
    await program.methods.withdrawReferralSurplusV4(bn(20_000_000))
      .accountsStrict({ escrow, promotionFunder: funder.publicKey }).rpc();
    assert.equal(await connection.getBalance(funder.publicKey, 'confirmed') - funderBefore,
      20_000_000, 'permissionless transfer returns all principal to the immutable funder');
    const final = await program.account.referralEscrowV4.fetch(escrow);
    assert.equal(final.available.toNumber(), 0);
    assert.equal(final.totalWithdrawn.toNumber(), final.totalFunded.toNumber());
  });
