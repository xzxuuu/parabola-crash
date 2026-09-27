import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import * as anchor from '@coral-xyz/anchor';
import { Connection, Keypair, LAMPORTS_PER_SOL, PublicKey, SYSVAR_SLOT_HASHES_PUBKEY,
  SystemProgram, Transaction } from '@solana/web3.js';
import { SolanaReferralCampaignVerifier } from '../apps/engine/src/referral-campaign-chain.ts';
import { ReferralCampaignService } from '../apps/engine/src/referral-campaign.ts';
import { DurableReferralPlacementIndex } from '../apps/engine/src/referral-placement-index.ts';
import { EngineStore } from '../apps/engine/src/store.ts';

const idl = JSON.parse(readFileSync(process.env.CONTRACT_TEST_IDL_PATH ??
  new URL('../target/idl/crash_bankroll.json', import.meta.url)));
const programId = new PublicKey(idl.address);
const pda = (...seeds) => PublicKey.findProgramAddressSync(seeds, programId)[0];
const root = resolve(import.meta.dirname, '..');
const script = join(root, 'scripts/referral-operator.mjs');
const engineScript = join(root, 'apps/engine/scripts/referral-campaign.ts');
const hash = (input) => createHash('sha256').update(input).digest();
const bn = (value) => new anchor.BN(value.toString());
const u64le = (value) => { const bytes = Buffer.alloc(8); bytes.writeBigUInt64LE(BigInt(value)); return bytes; };

async function waitForFinalizedSlot(connection, target, timeoutMs = 240_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await connection.getSlot('finalized') >= target) return;
    await delay(150);
  }
  throw new Error(`finalized slot ${target} was not reached`);
}

test('operator signs only a pinned, chain-replayed, separately funded campaign lifecycle',
  { timeout: 840_000 }, async () => {
    const provider = anchor.AnchorProvider.env();
    provider.opts.commitment = 'confirmed';
    anchor.setProvider(provider);
    const program = new anchor.Program(idl, provider);
    const connection = provider.connection;
    await waitForFinalizedSlot(connection, (await connection.getSlot('finalized')) + 3);
    const admin = provider.wallet.publicKey;
    const funder = Keypair.generate();
    const operator = Keypair.generate();
    const vault = pda(Buffer.from('vault'));
    const loader = new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111');
    const programData = PublicKey.findProgramAddressSync([programId.toBuffer()], loader)[0];
    const programDataAccount = await connection.getAccountInfo(programData, 'finalized');
    assert.ok(programDataAccount && programDataAccount.data.length > 45,
      'finalized upgradeable ProgramData must exist');
    const indexActivationSlot = Number(programDataAccount.data.readBigUInt64LE(4)) + 1;
    assert.ok(Number.isSafeInteger(indexActivationSlot));
    const programDataSha256 = hash(programDataAccount.data).toString('hex');
    const campaignId = `operator-${randomBytes(4).toString('hex')}`;
    const campaignHash = hash(`PARABOLA_REFERRAL_CAMPAIGN_V1:${campaignId}`);
    const escrow = pda(Buffer.from('referral_escrow'), campaignHash);
    const start = (await connection.getSlot('finalized')) + 100;
    const epochLength = 220;
    const directory = mkdtempSync(join(tmpdir(), 'referral-operator-localnet-'));
    const dbPath = join(directory, 'campaign.sqlite');
    const funderPath = join(directory, 'funder.json');
    writeFileSync(funderPath, JSON.stringify(Array.from(funder.secretKey)), { mode: 0o600 });
    const seedKeyHex = randomBytes(32).toString('hex');
    const store = new EngineStore(dbPath, Buffer.from(seedKeyHex, 'hex'));
    const db = store.db;
    const policy = {
      id: campaignId, network: 'localnet', playerProgramId: programId.toBase58(),
      houseVaultAddress: vault.toBase58(), promotionTreasuryAddress: escrow.toBase58(),
      promotionFunderAddress: funder.publicKey.toBase58(), startsAtSlot: BigInt(start),
      epochLengthSlots: BigInt(epochLength), volumeCommissionBps: 50,
      feeAllocationBps: 2_500, perPlayerCapLamports: 80_000_000n,
      minAwardLamports: 1_000n, maxEpochAwardLamports: 100_000_000n,
      budgetCapLamports: 150_000_000n,
    };
    const auditUrl = process.env.ANCHOR_PROVIDER_URL.replace('127.0.0.1', 'localhost');
    const audit = new Connection(auditUrl, { commitment: 'finalized' });
    const placementIndex = new DurableReferralPlacementIndex({
      db, primary: connection, audit, policy,
      genesisHash: await connection.getGenesisHash(),
      activationSlot: indexActivationSlot,
      reviewedProgramDataSha256: programDataSha256,
    });
    const verifier = new SolanaReferralCampaignVerifier(connection, policy, audit, 'v3-direct', placementIndex);
    const service = new ReferralCampaignService(store, verifier, process.env.ANCHOR_PROVIDER_URL,
      await connection.getGenesisHash(), true);
    service.createCampaign(policy);
    const env = {
      ...process.env, REFERRAL_RPC_URL: process.env.ANCHOR_PROVIDER_URL,
      REFERRAL_CAMPAIGN_DB: dbPath, REFERRAL_ADMIN_KEYPAIR: process.env.ANCHOR_WALLET,
      REFERRAL_FEE_RECIPIENT_KEYPAIR: funderPath,
      REFERRAL_AUDIT_RPC_URL: auditUrl,
      REFERRAL_INDEX_ACTIVATION_SLOT: String(indexActivationSlot),
      REFERRAL_PROGRAMDATA_SHA256: programDataSha256,
      REFERRAL_IDL_SHA256: hash(readFileSync(join(root, 'target/idl/crash_bankroll.json'))).toString('hex'),
    };
    const engineEnv = {
      ...env, ENGINE_RPC_URL: process.env.ANCHOR_PROVIDER_URL,
      ENGINE_REFERRAL_AUDIT_RPC_URL: auditUrl, ENGINE_DB_PATH: dbPath,
      ENGINE_SEED_KEY_HEX: seedKeyHex, ENGINE_PROGRAM_ID: programId.toBase58(),
      ENGINE_REFERRALS_ALLOW_LOCALNET: '1',
      ENGINE_REFERRAL_CAMPAIGN_IDL_SHA256: env.REFERRAL_IDL_SHA256,
      ENGINE_REFERRAL_CAMPAIGN_IDL_PATH: join(root, 'target/idl/crash_bankroll.json'),
      ENGINE_REFERRAL_INDEX_ACTIVATION_SLOT: String(indexActivationSlot),
      ENGINE_REFERRAL_INDEX_LOCALNET_PIN_SHA256: programDataSha256,
    };
    const engine = (...args) => JSON.parse(execFileSync(process.execPath,
      ['--experimental-strip-types', engineScript, ...args],
      { env: engineEnv, cwd: root, encoding: 'utf8' }));
    const run = (...args) => JSON.parse(execFileSync(process.execPath,
      [script, ...args, '--campaign', campaignId, '--run'], { env, cwd: root, encoding: 'utf8' })
      .trim().split('\n').at(-1));
    const preview = (...args) => JSON.parse(execFileSync(process.execPath,
      [script, ...args, '--campaign', campaignId], { env, cwd: root, encoding: 'utf8' }));
    try {
      const seed = randomBytes(32);
      await program.methods.initializeVault(operator.publicKey, funder.publicKey,
        [...hash(seed)], 25).accountsStrict({
        vault, programData, admin, payer: admin, systemProgram: SystemProgram.programId,
      }).rpc();
      const position = pda(Buffer.from('position'), admin.toBuffer());
      const exitGuard = pda(Buffer.from('exit_guard'), vault.toBuffer());
      await program.methods.deposit(bn(2 * LAMPORTS_PER_SOL), bn(2 * LAMPORTS_PER_SOL))
        .accountsStrict({ vault, position, staker: admin, systemProgram: SystemProgram.programId }).rpc();
      await provider.sendAndConfirm(new Transaction().add(SystemProgram.transfer({
        fromPubkey: admin, toPubkey: operator.publicKey, lamports: 1_200_000_000,
      })));
      await program.methods.fundOperatorBond(bn(LAMPORTS_PER_SOL))
        .accountsStrict({ vault, operator: operator.publicKey, systemProgram: SystemProgram.programId })
        .signers([operator]).rpc();
      await program.methods.initializeExitGuard().accountsStrict({ vault, exitGuard, admin,
        payer: admin, systemProgram: SystemProgram.programId }).rpc();
      assert.equal((await program.account.vault.fetch(vault)).feeRecipient.toBase58(), funder.publicKey.toBase58());
      await provider.sendAndConfirm(new Transaction().add(SystemProgram.transfer({
        fromPubkey: admin, toPubkey: funder.publicKey, lamports: 80_000_000,
      })));
      await waitForFinalizedSlot(connection, await connection.getSlot('confirmed'));
      assert.equal(preview('status').mode, 'preview-only');
      assert.equal(preview('init').escrow, escrow.toBase58());
      const wrongPin = spawnSync(process.execPath,
        [script, 'init', '--campaign', campaignId, '--run'],
        { env: { ...env, REFERRAL_IDL_SHA256: '0'.repeat(64) }, cwd: root, encoding: 'utf8' });
      assert.notEqual(wrongPin.status, 0);
      assert.match(wrongPin.stderr, /IDL SHA-256 is not pinned/);
      assert.equal(run('init').status, 'finalized');
      const created = await program.account.referralEscrow.fetch(escrow);
      assert.equal(created.promotionFunder.toBase58(), funder.publicKey.toBase58());
      assert.equal(preview('fund', '--amount', '20000000').signingRole, 'fee-recipient');
      const funded = run('fund', '--amount', '20000000');
      assert.equal(funded.status, 'finalized');
      assert.equal(await service.recordFunding(campaignId, funded.signature), 20_000_000n);
      assert.equal((await program.account.referralEscrow.fetch(escrow)).available.toString(), '20000000');
      assert.equal(run('activate').status, 'finalized');
      const blocked = spawnSync(process.execPath,
        [script, 'collect-fees', '--campaign', campaignId, '--amount', '1'],
        { env, cwd: root, encoding: 'utf8' });
      assert.notEqual(blocked.status, 0);
      assert.match(blocked.stderr, /exceeds accrued protocol fees/);

      // A full referred wager earns volume only after its finalized settlement.
      // The losing stake also creates a real protocol fee receipt that caps the
      // pool. Exercise the operator's positive approval and the claim worker.
      const end = start + epochLength - 1;
      await waitForFinalizedSlot(connection, end + 8);
      const referrer = Keypair.generate();
      await provider.sendAndConfirm(new Transaction().add(SystemProgram.transfer({
        fromPubkey: admin, toPubkey: referrer.publicKey, lamports: 1_000_000,
      })));
      await program.methods.bindReferrer(referrer.publicKey).accountsStrict({
        binding: pda(Buffer.from('referral_binding'), admin.toBuffer()), owner: admin,
        systemProgram: SystemProgram.programId,
      }).rpc();
      const round = pda(Buffer.from('round'), u64le(0));
      const roundStart = (await connection.getSlot('confirmed')) + 12;
      const duration = 10;
      await program.methods.openRound(bn(0), bn(roundStart), bn(duration)).accountsStrict({
        vault, exitGuard, round, operator: operator.publicKey, systemProgram: SystemProgram.programId,
      }).signers([operator]).rpc();
      const nonce = 77;
      const stake = 10_000_000;
      const bet = pda(Buffer.from('bet'), round.toBuffer(), admin.toBuffer(), u64le(nonce));
      const placed = await program.methods.placeBet(bn(nonce), bn(stake), 10_103).accountsStrict({
        vault, round, bet, player: admin, systemProgram: SystemProgram.programId,
      }).rpc();
      await waitForFinalizedSlot(connection, roundStart + duration + 2);
      await program.methods.captureEntropy().accountsStrict({
        round, slotHashes: SYSVAR_SLOT_HASHES_PUBKEY,
      }).rpc();
      await program.methods.revealRound([...seed]).accountsStrict({ vault, round }).rpc();
      const settled = await program.methods.settleBet(bn(0)).accountsStrict({
        vault, exitGuard, round, bet, player: admin,
      }).rpc();
      const betState = await program.account.bet.fetch(bet);
      assert.equal(betState.settled, true);
      assert.equal(betState.payout.toString(), '0', 'no cashout request means a settled loss');
      assert.equal((await program.account.vault.fetch(vault)).accruedFees.toString(), '25000');
      await waitForFinalizedSlot(connection, await connection.getSlot('confirmed'));
      const collected = run('collect-fees', '--amount', '25000');
      assert.equal(collected.status, 'finalized');

      const proof = await verifier.verifyEpochComplete(BigInt(start), BigInt(end));
      assert.ok(proof, 'two full block replays agree on the empty localnet epoch');
      assert.equal(proof.betAddresses.length, 0);
      const emptyEpoch = await service.closeEpoch(campaignId, 0n);
      assert.equal(emptyEpoch.poolLamports, 0n);
      assert.equal(emptyEpoch.earnedFeesLamports, 0n);
      assert.equal(preview('publish', '--epoch', '0').evidenceDigest, proof.evidenceDigest);
      assert.equal(run('publish', '--epoch', '0').status, 'finalized');
      const epochBytes = Buffer.alloc(8);
      const epoch = pda(Buffer.from('referral_epoch'), escrow.toBuffer(), epochBytes);
      assert.equal((await program.account.referralEpoch.fetch(epoch)).poolLamports.toString(), '0');

      const fakeOwner = Keypair.generate().publicKey;
      const fakeReferrer = Keypair.generate().publicKey;
      db.prepare('INSERT INTO referral_volume_awards ' +
        '(campaign_id,epoch_index,owner,referrer,settled_volume_lamports,award_lamports,status,reviewer,reviewed_at) ' +
        "VALUES (?,?,?,?,?,?,'pending',?,?)").run(
        campaignId, '0', fakeOwner.toBase58(), fakeReferrer.toBase58(), '5000000', '5000000',
        'reviewer', Date.now());
      const forged = spawnSync(process.execPath,
        [script, 'approve', '--campaign', campaignId, '--epoch', '0', '--owner', fakeOwner.toBase58(), '--run'],
        { env, cwd: root, encoding: 'utf8' });
      assert.notEqual(forged.status, 0);
      assert.match(forged.stderr, /award volume or referrer does not reconcile/);
      db.prepare('DELETE FROM referral_volume_awards WHERE campaign_id = ? AND epoch_index = ? AND owner = ?')
        .run(campaignId, '0', fakeOwner.toBase58());
      assert.equal(run('pause').status, 'finalized');
      const withdrawal = preview('withdraw', '--amount', '5000000');
      assert.equal(withdrawal.signingRole, 'admin');
      assert.equal(withdrawal.destination, funder.publicKey.toBase58());
      assert.equal(withdrawal.amountLamports, '5000000');
      assert.equal(run('withdraw', '--amount', '5000000').status, 'finalized');
      const afterWithdrawal = await program.account.referralEscrow.fetch(escrow);
      assert.equal(afterWithdrawal.available.toString(), '15000000');
      assert.equal(afterWithdrawal.totalWithdrawn.toString(), '5000000');
      assert.equal(run('activate').status, 'finalized');

      const firstEpochStart = start + epochLength;
      const firstEpochEnd = firstEpochStart + epochLength - 1;
      await waitForFinalizedSlot(connection, firstEpochEnd + 8);
      const [placeTx, settleTx, feeTx] = await Promise.all([placed, settled, collected.signature].map(
        (signature) => connection.getParsedTransaction(signature, {
          commitment: 'finalized', maxSupportedTransactionVersion: 1,
        })));
      assert.ok(placeTx && settleTx && feeTx);
      assert.ok(placeTx.slot >= firstEpochStart && settleTx.slot <= firstEpochEnd &&
        feeTx.slot <= firstEpochEnd,
      `all reward inputs finalized in epoch 1 [${firstEpochStart},${firstEpochEnd}]: ` +
      `place ${placeTx.slot}, settle ${settleTx.slot}, fee ${feeTx.slot}`);
      assert.equal((await service.recordSettlement(campaignId, placed, settled, bet.toBase58()))?.referrer,
        referrer.publicKey.toBase58());
      assert.equal(await service.recordFeeCollection(campaignId, collected.signature), 25_000n);
      const firstProof = await verifier.verifyEpochComplete(BigInt(firstEpochStart), BigInt(firstEpochEnd));
      assert.ok(firstProof, 'two finalized replays include the settled referred bet and collected fee');
      assert.deepEqual(firstProof.betAddresses, [bet.toBase58()]);
      assert.deepEqual(firstProof.feeCollectionKeys, [collected.signature + ':0']);
      const awardLamports = 6250;
      const settledEpoch = await service.closeEpoch(campaignId, 1n);
      assert.equal(settledEpoch.earnedFeesLamports, 25_000n);
      assert.equal(settledEpoch.poolLamports, BigInt(awardLamports));
      assert.equal(preview('publish', '--epoch', '1').earnedFeesLamports, '25000');
      assert.equal(run('publish', '--epoch', '1').status, 'finalized');
      const reviewed = engine('review', campaignId, '1', admin.toBase58(), 'reviewer');
      assert.equal(reviewed.award.status, 'pending');
      assert.equal(reviewed.award.awardLamports, String(awardLamports));
      assert.equal(preview('approve', '--epoch', '1', '--owner', admin.toBase58()).amountLamports,
        String(awardLamports));
      assert.equal(run('approve', '--epoch', '1', '--owner', admin.toBase58()).status, 'finalized');
      const award = pda(Buffer.from('referral_award'), escrow.toBuffer(), u64le(1), admin.toBuffer());
      assert.equal((await program.account.referralAward.fetch(award)).amount.toString(),
        String(awardLamports));
      assert.equal(engine('approve', campaignId, '1', admin.toBase58(), 'reviewer').award.status,
        'approved');
      const beforeClaim = await connection.getBalance(referrer.publicKey, 'finalized');
      const worker = execFileSync(process.execPath, [join(root, 'scripts/claim-referral-awards.mjs'),
        '--escrow', escrow.toBase58(), '--award', award.toBase58(), '--run', '--idl',
        join(root, 'target/idl/crash_bankroll.json')], { env: {
        ...env, REFERRAL_CLAIM_PAYER: process.env.ANCHOR_WALLET,
      }, cwd: root, encoding: 'utf8' });
      assert.equal(JSON.parse(worker.trim()).status, 'paid-finalized');
      assert.equal(await connection.getBalance(referrer.publicKey, 'finalized') - beforeClaim,
        awardLamports);
      const claimSignature = JSON.parse(worker.trim()).signature;
      assert.equal(engine('record-payout', campaignId, '1', admin.toBase58(), claimSignature).award.status,
        'paid');
      assert.equal(run('pause').status, 'finalized');
      assert.equal((await program.account.referralEscrow.fetch(escrow)).active, false);
    } finally { store.close(); }
  });
