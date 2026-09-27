import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import * as anchor from '@coral-xyz/anchor';
import { Keypair, PublicKey, SystemProgram, Transaction } from '@solana/web3.js';

const idl = JSON.parse(readFileSync(process.env.CONTRACT_TEST_IDL_PATH ??
  new URL('../target/idl/crash_bankroll.json', import.meta.url)));
const programId = new PublicKey(idl.address);
const loader = new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111');
const pda = (...seeds) => PublicKey.findProgramAddressSync(seeds, programId)[0];
const bn = (value) => new anchor.BN(value.toString());
const sha = (input) => createHash('sha256').update(input).digest();
const u64le = (value) => {
  const out = Buffer.alloc(8);
  out.writeBigUInt64LE(BigInt(value));
  return out;
};

async function waitForSlot(connection, target, timeoutMs = 75_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await connection.getSlot('confirmed') >= target) return;
    await delay(160);
  }
  throw new Error(`slot ${target} was not reached`);
}

test('referral binding and separately funded, capped, one-time SOL claims', { timeout: 240_000 }, async () => {
  const provider = anchor.AnchorProvider.env();
  provider.opts.commitment = 'confirmed';
  provider.opts.preflightCommitment = 'confirmed';
  anchor.setProvider(provider);
  const program = new anchor.Program(idl, provider);
  const connection = provider.connection;
  await waitForSlot(connection, (await connection.getSlot('confirmed')) + 3);
  const admin = provider.wallet.publicKey;
  const operator = Keypair.generate();
  const owner1 = Keypair.generate();
  const owner2 = Keypair.generate();
  const unboundOwner = Keypair.generate();
  const referrer = Keypair.generate();
  const wrongRecipient = Keypair.generate();
  const promotionFunder = Keypair.generate();
  const vault = pda(Buffer.from('vault'));
  const programData = PublicKey.findProgramAddressSync([programId.toBuffer()], loader)[0];
  const campaignIdHash = sha('PARABOLA_REFERRAL_CAMPAIGN_V1:localnet-referral-escrow-v1');
  const policyHash = sha('immutable-policy-v1');
  const escrow = pda(Buffer.from('referral_escrow'), campaignIdHash);
  const owner1Binding = pda(Buffer.from('referral_binding'), owner1.publicKey.toBuffer());
  const owner2Binding = pda(Buffer.from('referral_binding'), owner2.publicKey.toBuffer());
  const unboundBinding = pda(Buffer.from('referral_binding'), unboundOwner.publicKey.toBuffer());
  const owner1Total = pda(Buffer.from('referral_owner'), escrow.toBuffer(), owner1.publicKey.toBuffer());
  const owner2Total = pda(Buffer.from('referral_owner'), escrow.toBuffer(), owner2.publicKey.toBuffer());
  const unboundTotal = pda(Buffer.from('referral_owner'), escrow.toBuffer(), unboundOwner.publicKey.toBuffer());
  const epoch0 = pda(Buffer.from('referral_epoch'), escrow.toBuffer(), u64le(0));
  const epoch1 = pda(Buffer.from('referral_epoch'), escrow.toBuffer(), u64le(1));
  const award10 = pda(Buffer.from('referral_award'), escrow.toBuffer(), u64le(0), owner1.publicKey.toBuffer());
  const award20 = pda(Buffer.from('referral_award'), escrow.toBuffer(), u64le(0), owner2.publicKey.toBuffer());
  const award11 = pda(Buffer.from('referral_award'), escrow.toBuffer(), u64le(1), owner1.publicKey.toBuffer());
  await program.methods.initializeVault(operator.publicKey, promotionFunder.publicKey,
    [...sha(randomBytes(32))], 25)
    .accountsStrict({ vault, programData, admin, payer: admin, systemProgram: SystemProgram.programId }).rpc();
  await provider.sendAndConfirm(new Transaction().add(
    SystemProgram.transfer({ fromPubkey: admin, toPubkey: owner1.publicKey, lamports: 20_000_000 }),
    SystemProgram.transfer({ fromPubkey: admin, toPubkey: owner2.publicKey, lamports: 20_000_000 }),
    SystemProgram.transfer({ fromPubkey: admin, toPubkey: operator.publicKey, lamports: 20_000_000 }),
    SystemProgram.transfer({ fromPubkey: admin, toPubkey: promotionFunder.publicKey, lamports: 300_000_000 }),
  ));

  await assert.rejects(
    program.methods.bindReferrer(owner1.publicKey)
      .accountsStrict({ binding: owner1Binding, owner: owner1.publicKey, systemProgram: SystemProgram.programId })
      .signers([owner1]).rpc(), /InvalidReferralBinding/,
    'self-referral is rejected before a binding can be saved',
  );
  await program.methods.bindReferrer(referrer.publicKey)
    .accountsStrict({ binding: owner1Binding, owner: owner1.publicKey, systemProgram: SystemProgram.programId })
    .signers([owner1]).rpc();
  await program.methods.bindReferrer(referrer.publicKey)
    .accountsStrict({ binding: owner2Binding, owner: owner2.publicKey, systemProgram: SystemProgram.programId })
    .signers([owner2]).rpc();
  const binding = await program.account.referralBinding.fetch(owner1Binding);
  assert.equal(binding.owner.toBase58(), owner1.publicKey.toBase58());
  assert.equal(binding.referrer.toBase58(), referrer.publicKey.toBase58());
  assert.ok(binding.boundAtSlot.toNumber() > 0);
  await assert.rejects(
    program.methods.bindReferrer(wrongRecipient.publicKey)
      .accountsStrict({ binding: owner1Binding, owner: owner1.publicKey, systemProgram: SystemProgram.programId })
      .signers([owner1]).rpc(),
    'an existing binding cannot be replaced',
  );

  const start = (await connection.getSlot('confirmed')) + 20;
  const init = (adminKey, signers = []) => program.methods.initializeReferralEscrow(
    [...campaignIdHash], [...policyHash], bn(start), bn(8), bn(80_000_000),
    bn(5_000_000), bn(100_000_000), bn(150_000_000),
  ).accountsStrict({ vault, escrow, admin: adminKey, systemProgram: SystemProgram.programId }).signers(signers).rpc();
  await assert.rejects(init(operator.publicKey, [operator]), /InvalidAuthority/,
    'a different vault authority cannot create the campaign escrow');
  await init(admin);
  assert.notEqual(escrow.toBase58(), vault.toBase58(), 'promotion funds use a separate PDA');
  await assert.rejects(
    program.methods.fundReferralEscrow(bn(1_000_000))
      .accountsStrict({ escrow, funder: operator.publicKey, systemProgram: SystemProgram.programId })
      .signers([operator]).rpc(),
    /InvalidAuthority/, 'only the vault-configured fee recipient may prefund the promotion',
  );
  await assert.rejects(
    program.methods.fundReferralEscrow(bn(151_000_000))
      .accountsStrict({ escrow, funder: promotionFunder.publicKey, systemProgram: SystemProgram.programId })
      .signers([promotionFunder]).rpc(),
    /ReferralBudgetExceeded/,
  );
  await program.methods.fundReferralEscrow(bn(150_000_000))
    .accountsStrict({ escrow, funder: promotionFunder.publicKey, systemProgram: SystemProgram.programId })
    .signers([promotionFunder]).rpc();
  let state = await program.account.referralEscrow.fetch(escrow);
  assert.equal(state.totalFunded.toNumber(), 150_000_000);
  assert.equal(state.available.toNumber(), 150_000_000);
  await assert.rejects(
    program.methods.publishReferralEpoch(bn(0), [...sha('epoch-zero')], bn(90_000_000))
      .accountsStrict({ escrow, epoch: epoch0, admin, systemProgram: SystemProgram.programId }).rpc(),
    /ReferralEscrowInactive/,
  );
  await program.methods.setReferralEscrowActive(true).accountsStrict({ escrow, admin }).rpc();
  await assert.rejects(
    program.methods.publishReferralEpoch(bn(0), [...sha('epoch-zero')], bn(90_000_000))
      .accountsStrict({ escrow, epoch: epoch0, admin, systemProgram: SystemProgram.programId }).rpc(),
    /ReferralEpochOpen/,
    'an epoch is not payable before its end plus finality delay',
  );
  await waitForSlot(connection, start + 8 - 1 + 34);
  await assert.rejects(
    program.methods.publishReferralEpoch(bn(1), [...sha('epoch-one')], bn(50_000_000))
      .accountsStrict({ escrow, epoch: epoch1, admin, systemProgram: SystemProgram.programId }).rpc(),
    /InvalidReferralEpoch/, 'epochs must be published in order, including zero-pool epochs');
  await program.methods.publishReferralEpoch(bn(0), [...sha('epoch-zero')], bn(90_000_000))
    .accountsStrict({ escrow, epoch: epoch0, admin, systemProgram: SystemProgram.programId }).rpc();
  const approve = (index, owner, total, award, volume, amount, destination = referrer.publicKey) => program.methods
    .approveReferralAward(bn(index), owner, destination, bn(volume), bn(amount))
    .accountsStrict({ escrow, epoch: index === 0 ? epoch0 : epoch1,
      ownerTotal: total, binding: pda(Buffer.from('referral_binding'), owner.toBuffer()),
      award, admin, systemProgram: SystemProgram.programId }).rpc();
  await assert.rejects(approve(0, owner1.publicKey, owner1Total, award10,
    1_000_000_000, 50_000_000, wrongRecipient.publicKey),
    /InvalidReferralBinding/, 'the admin cannot redirect an award away from the signed on-chain binding');
  await assert.rejects(approve(0, unboundOwner.publicKey, unboundTotal,
    pda(Buffer.from('referral_award'), escrow.toBuffer(), u64le(0), unboundOwner.publicKey.toBuffer()),
    1_000_000_000, 50_000_000),
    'an owner without an on-chain binding cannot receive a monetary award');
  await approve(0, owner1.publicKey, owner1Total, award10, 1_000_000_000, 50_000_000);
  const a10 = await program.account.referralAward.fetch(award10);
  const expectedHash = sha(Buffer.concat([
    Buffer.from('PARABOLA_REFERRAL_AWARD_V1'), campaignIdHash, policyHash, u64le(0),
    owner1.publicKey.toBuffer(), referrer.publicKey.toBuffer(), u64le(1_000_000_000),
    u64le(50_000_000), sha('epoch-zero'),
  ]));
  assert.deepEqual(Buffer.from(a10.awardHash), expectedHash,
    'the exact on-chain award reference is reproducible from published inputs');
  await assert.rejects(approve(0, owner2.publicKey, owner2Total, award20, 1_000_000_000, 4_999_999),
    /ReferralAwardBelowMinimum/, 'awards below account-rent-aware policy threshold are not approved');
  await assert.rejects(approve(0, owner2.publicKey, owner2Total, award20, 1_000_000_000, 50_000_000),
    /ReferralBudgetExceeded/, 'epoch approvals cannot exceed the published pool');
  await approve(0, owner2.publicKey, owner2Total, award20, 1_000_000_000, 40_000_000);
  await assert.rejects(approve(0, owner1.publicKey, owner1Total, award10, 1_000_000_000, 1),
    'one owner can receive only one award per epoch');

  await waitForSlot(connection, start + 16 - 1 + 34);
  await program.methods.publishReferralEpoch(bn(1), [...sha('epoch-one')], bn(50_000_000))
    .accountsStrict({ escrow, epoch: epoch1, admin, systemProgram: SystemProgram.programId }).rpc();
  await assert.rejects(approve(1, owner1.publicKey, owner1Total, award11, 1_000_000_000, 31_000_000),
    /ReferralBudgetExceeded/, 'the per-owner cap spans epochs');
  await approve(1, owner1.publicKey, owner1Total, award11, 1_000_000_000, 30_000_000);
  state = await program.account.referralEscrow.fetch(escrow);
  assert.equal(state.available.toNumber(), 30_000_000);
  assert.equal(state.reserved.toNumber(), 120_000_000);
  const vaultBalance = await connection.getBalance(vault);
  await assert.rejects(
    program.methods.claimReferralAward().accountsStrict({ escrow, award: award10, referrer: wrongRecipient.publicKey }).rpc(),
    /InvalidReferralAward/, 'a claim cannot redirect SOL to another account');
  await assert.rejects(
    program.methods.withdrawReferralSurplus(bn(1))
      .accountsStrict({ escrow, admin, promotionFunder: promotionFunder.publicKey }).rpc(),
    /ReferralEscrowActive/, 'active campaign funds cannot be recalled');
  await program.methods.setReferralEscrowActive(false).accountsStrict({ escrow, admin }).rpc();
  await assert.rejects(approve(1, owner2.publicKey, owner2Total,
    pda(Buffer.from('referral_award'), escrow.toBuffer(), u64le(1), owner2.publicKey.toBuffer()),
    1_000_000_000, 1), /ReferralEscrowInactive/,
  );
  await assert.rejects(
    program.methods.withdrawReferralSurplus(bn(30_000_001))
      .accountsStrict({ escrow, admin, promotionFunder: promotionFunder.publicKey }).rpc(),
    /ReferralBudgetExceeded/, 'reserved awards cannot be withdrawn');
  await assert.rejects(
    program.methods.withdrawReferralSurplus(bn(30_000_000))
      .accountsStrict({ escrow, admin, promotionFunder: wrongRecipient.publicKey }).rpc(),
    /InvalidAuthority/, 'admin cannot redirect unused promotion funds');
  const funderBeforeSurplus = await connection.getBalance(promotionFunder.publicKey);
  await program.methods.withdrawReferralSurplus(bn(30_000_000))
    .accountsStrict({ escrow, admin, promotionFunder: promotionFunder.publicKey }).rpc();
  assert.equal((await connection.getBalance(promotionFunder.publicKey)) - funderBeforeSurplus, 30_000_000,
    'surplus returns only to the immutable fee recipient');
  const before = await connection.getBalance(referrer.publicKey);
  if (process.env.REFERRAL_TEST_RUN_WORKER === '1') {
    const latest = await connection.getSlot('confirmed');
    const finalizationDeadline = Date.now() + 75_000;
    while (await connection.getSlot('finalized') < latest) {
      if (Date.now() > finalizationDeadline) throw new Error('referral awards did not finalize before worker test');
      await delay(180);
    }
    const output = execFileSync(process.execPath,
      [new URL('../scripts/claim-referral-awards.mjs', import.meta.url).pathname,
        '--escrow', escrow.toBase58(), '--run', '--idl', process.env.CONTRACT_TEST_IDL_PATH],
      { encoding: 'utf8', timeout: 120_000, env: {
        ...process.env,
        REFERRAL_RPC_URL: process.env.ANCHOR_PROVIDER_URL,
        REFERRAL_CLAIM_PAYER: process.env.ANCHOR_WALLET,
        REFERRAL_IDL_SHA256: sha(readFileSync(process.env.CONTRACT_TEST_IDL_PATH)).toString('hex'),
      } });
    const results = output.trim().split('\n').map((line) => JSON.parse(line));
    assert.equal(results.filter((item) => item.status === 'paid-finalized').length, 3,
      'permissionless worker finalizes every funded award exactly once');
  } else {
    for (const award of [award10, award20, award11]) {
      await program.methods.claimReferralAward().accountsStrict({ escrow, award, referrer: referrer.publicKey }).rpc();
    }
  }
  const after = await connection.getBalance(referrer.publicKey);
  assert.equal(after - before, 120_000_000, 'the exact approved SOL total reaches the immutable referrer');
  await assert.rejects(
    program.methods.claimReferralAward().accountsStrict({ escrow, award: award10, referrer: referrer.publicKey }).rpc(),
    /ReferralAwardClaimed/, 'the retained award PDA prevents a second payout');
  state = await program.account.referralEscrow.fetch(escrow);
  assert.equal(state.totalFunded.toNumber(), 150_000_000);
  assert.equal(state.available.toNumber(), 0);
  assert.equal(state.reserved.toNumber(), 0);
  assert.equal(state.totalPaid.toNumber(), 120_000_000);
  assert.equal(state.totalWithdrawn.toNumber(), 30_000_000);
  assert.equal(await connection.getBalance(vault), vaultBalance,
    'promotion funding and awards never touch house vault SOL');
  const escrowInfo = await connection.getAccountInfo(escrow);
  assert.equal(await connection.getBalance(escrow),
    await connection.getMinimumBalanceForRentExemption(escrowInfo.data.length),
    'the escrow retains its rent floor after all accounted funds leave');
});
