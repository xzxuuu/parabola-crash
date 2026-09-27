#!/usr/bin/env node
/**
 * Guarded referral campaign operator. Preview is the default. `--run` signs one
 * transaction after checking the generated ABI, deployed ELF, finalized
 * escrow/policy state, and the local closed-epoch ledger. This is an admin
 * attestation tool, not a substitute for independent review of the indexer.
 *
 * Environment: REFERRAL_RPC_URL, REFERRAL_CAMPAIGN_DB, REFERRAL_IDL_SHA256,
 * REFERRAL_ADMIN_KEYPAIR, REFERRAL_FEE_RECIPIENT_KEYPAIR. Devnet additionally
 * requires REFERRAL_PROGRAMDATA_SHA256 and, for localnet publish/approve,
 * REFERRAL_INDEX_ACTIVATION_SLOT equal to the on-chain ProgramData deployment
 * slot plus one, and REFERRAL_AUDIT_RPC_URL from an independent archival provider.
 * V3 paid campaign actions remain disabled on Devnet.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, lstatSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import * as anchor from '@coral-xyz/anchor';
import { Connection, Keypair, PublicKey, SystemProgram, Transaction } from '@solana/web3.js';
import { campaignIdHash, campaignPolicyHash } from '../apps/engine/src/referral-campaign.ts';
import { SolanaReferralCampaignVerifier } from '../apps/engine/src/referral-campaign-chain.ts';
import { DurableReferralPlacementIndex } from '../apps/engine/src/referral-placement-index.ts';

const DEVNET_PROGRAM = '9gVRGtjJ6kcP7d86Xy9ZdfCNqnKyz79PEANBmbqZogcB';
const LOCALNET_PROGRAM = '5h1JXxJmqywbq1sPJipTTNWrwje9zPDb7BajcYhGFqEX';
const DEVNET_GENESIS = 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG';
const MAINNET_GENESIS = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';
const TESTNET_GENESIS = '4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY';
const LOADER = new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111');
const U64_MAX = (1n << 64n) - 1n;
const SHA = (bytes) => createHash('sha256').update(bytes).digest('hex');
const SHA256_HEX = /^[0-9a-f]{64}$/;
const DEVNET_V3_BLOCKED_ACTIONS = new Set(['fund', 'activate', 'withdraw', 'publish', 'approve']);

export function devnetV3ActionBlocked(network, action) {
  return network === 'devnet' && DEVNET_V3_BLOCKED_ACTIONS.has(action);
}
const ROOT = resolve(import.meta.dirname, '..');
const GENERATED_IDL = resolve(ROOT, 'target/idl/crash_bankroll.json');
const expected = {
  initialize_referral_escrow: {
    args: ['campaign_id_hash','policy_hash','starts_at_slot','epoch_length_slots','per_owner_cap',
      'min_award_lamports','max_epoch_award','budget_cap'],
    accounts: ['vault','escrow','admin','system_program'],
  },
  collect_fees: { args: ['amount'], accounts: ['vault','fee_recipient'] },
  settle_bet: { args: ['expected_payout'],
    accounts: ['vault','exit_guard','round','bet','player'] },
  settle_play_bet: { args: ['expected_payout'],
    accounts: ['vault','exit_guard','round','play_bet','play'] },
  fund_referral_escrow: { args: ['amount'], accounts: ['escrow','funder','system_program'] },
  publish_referral_epoch: { args: ['epoch_index','evidence_digest','pool_lamports'],
    accounts: ['escrow','epoch','admin','system_program'] },
  approve_referral_award: { args: ['epoch_index','owner','referrer','settled_volume_lamports','amount'],
    accounts: ['escrow','epoch','owner_total','binding','award','admin','system_program'] },
  set_referral_escrow_active: { args: ['active'], accounts: ['escrow','admin'] },
  withdraw_referral_surplus: { args: ['amount'], accounts: ['escrow','admin','promotion_funder'] },
};
const expectedTypes = {
  ReferralEscrow: ['vault','admin','promotion_funder','campaign_id_hash','policy_hash','starts_at_slot',
    'epoch_length_slots','per_owner_cap','min_award_lamports','max_epoch_award','budget_cap',
    'next_epoch_index','total_funded','available','reserved','total_paid','total_withdrawn','active','bump'],
  ReferralEpoch: ['escrow','index','end_slot','evidence_digest','pool_lamports','approved_lamports','bump'],
  ReferralOwnerTotal: ['escrow','owner','approved_lamports','bump'],
  ReferralAward: ['escrow','epoch_index','owner','referrer','settled_volume_lamports','amount',
    'award_hash','claimed','claimed_slot','bump'],
  ReferralBinding: ['owner','referrer','bound_at_slot','bump'],
};

function usage() {
  throw new Error('usage: node scripts/referral-operator.mjs ' +
    'status|init|collect-fees|fund|activate|pause|withdraw|publish|approve --campaign ID ' +
    '[--amount LAMPORTS] [--epoch INDEX] [--owner PUBKEY] [--run]');
}

function parseArgs(argv) {
  if (argv.length === 0) usage();
  const [action, ...rest] = argv;
  if (!['status','init','collect-fees','fund','activate','pause','withdraw','publish','approve'].includes(action)) usage();
  const result = { action, run: false };
  for (let i = 0; i < rest.length; i += 1) {
    const option = rest[i];
    if (option === '--run') { if (result.run) usage(); result.run = true; continue; }
    if (!['--campaign','--amount','--epoch','--owner'].includes(option) || !rest[i + 1]) usage();
    const key = option.slice(2);
    if (result[key] !== undefined) usage();
    result[key] = rest[++i];
  }
  if (!result.campaign || !/^[a-z0-9][a-z0-9-]{0,47}$/.test(result.campaign)) usage();
  if (result.run && action === 'status') usage();
  if (['fund','collect-fees','withdraw'].includes(action) !== (result.amount !== undefined)) usage();
  if (['publish','approve'].includes(action) !== (result.epoch !== undefined)) usage();
  if ((action === 'approve') !== (result.owner !== undefined)) usage();
  if (result.amount !== undefined) result.amount = u64(result.amount, 'amount');
  if (result.epoch !== undefined) result.epoch = u64(result.epoch, 'epoch', false);
  if (result.owner !== undefined) result.owner = pubkey(result.owner, 'owner');
  return result;
}

function u64(value, label, nonzero = true) {
  const raw = typeof value === 'string' ? value : value?.toString();
  if (!/^(0|[1-9][0-9]*)$/.test(raw ?? '')) throw new Error(`invalid ${label}`);
  const n = BigInt(raw);
  if (n > U64_MAX || (nonzero && n === 0n)) throw new Error(`invalid ${label}`);
  return n;
}

function pubkey(value, label) {
  const key = new PublicKey(value);
  if (key.toBase58() !== value) throw new Error(`noncanonical ${label}`);
  return key;
}

function keypair(file, label) {
  if (!file) throw new Error(`${label} keypair path required with --run`);
  const path = resolve(file);
  const link = lstatSync(path);
  const info = statSync(path);
  if (link.isSymbolicLink() || !info.isFile() || (info.mode & 0o077) !== 0 ||
      (process.getuid && info.uid !== process.getuid())) {
    throw new Error(`${label} keypair must be an owner-only regular file`);
  }
  const raw = JSON.parse(readFileSync(path, 'utf8'));
  if (!Array.isArray(raw) || raw.length !== 64 || raw.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    throw new Error(`invalid ${label} keypair`);
  }
  return Keypair.fromSecretKey(Uint8Array.from(raw));
}

function generatedIdl(programId, run) {
  const bytes = readFileSync(GENERATED_IDL);
  const hash = SHA(bytes);
  const pin = process.env.REFERRAL_IDL_SHA256?.toLowerCase();
  if (run && (!/^[0-9a-f]{64}$/.test(pin ?? '') || pin !== hash)) {
    throw new Error('generated IDL SHA-256 is not pinned by REFERRAL_IDL_SHA256');
  }
  const idl = JSON.parse(bytes.toString('utf8'));
  // Devnet builds may carry the local fixture address in the generated IDL.
  // The instruction/type layout and the deployed ELF must match independently.
  if (![LOCALNET_PROGRAM, DEVNET_PROGRAM].includes(idl.address)) throw new Error('unsupported generated IDL address');
  if (programId.toBase58() === LOCALNET_PROGRAM && idl.address !== LOCALNET_PROGRAM) {
    throw new Error('localnet IDL address mismatch');
  }
  for (const [name, layout] of Object.entries(expected)) {
    const ix = idl.instructions?.find((entry) => entry.name === name);
    if (!ix || JSON.stringify(ix.args?.map((arg) => arg.name)) !== JSON.stringify(layout.args) ||
        JSON.stringify(ix.accounts?.map((account) => account.name)) !== JSON.stringify(layout.accounts) ||
        !Buffer.from(ix.discriminator ?? []).equals(createHash('sha256').update(`global:${name}`).digest().subarray(0, 8))) {
      throw new Error(`generated IDL referral ABI mismatch: ${name}`);
    }
    if ((name === 'settle_bet' || name === 'settle_play_bet') && ix.args[0].type !== 'u64') {
      throw new Error(`generated IDL checked payout type mismatch: ${name}`);
    }
  }
  for (const [name, fields] of Object.entries(expectedTypes)) {
    const type = idl.types?.find((entry) => entry.name === name);
    const account = idl.accounts?.find((entry) => entry.name === name);
    if (!type || !account || JSON.stringify(type.type?.fields?.map((field) => field.name)) !== JSON.stringify(fields) ||
        !Buffer.from(account.discriminator ?? []).equals(createHash('sha256').update(`account:${name}`).digest().subarray(0, 8))) {
      throw new Error(`generated IDL referral account ABI mismatch: ${name}`);
    }
  }
  return { idl: { ...idl, address: programId.toBase58() }, hash };
}

async function verifiedProgram(connection, rpcUrl) {
  const genesis = await connection.getGenesisHash();
  if (genesis === MAINNET_GENESIS || genesis === TESTNET_GENESIS) throw new Error('only localnet and Devnet are allowed');
  const network = genesis === DEVNET_GENESIS ? 'devnet' : 'localnet';
  if (network === 'localnet' && !['127.0.0.1','localhost','[::1]'].includes(new URL(rpcUrl).hostname)) {
    throw new Error('localnet RPC must be loopback');
  }
  const programId = new PublicKey(network === 'devnet' ? DEVNET_PROGRAM : LOCALNET_PROGRAM);
  const executable = await connection.getAccountInfo(programId, 'finalized');
  const [programDataAddress] = PublicKey.findProgramAddressSync([programId.toBuffer()], LOADER);
  if (!executable?.executable || !executable.owner.equals(LOADER) || executable.data.length < 36 ||
      executable.data.readUInt32LE(0) !== 2 ||
      !executable.data.subarray(4, 36).equals(programDataAddress.toBuffer())) {
    throw new Error('upgradeable program account mismatch');
  }
  const programData = await connection.getAccountInfo(programDataAddress, 'finalized');
  if (!programData || !programData.owner.equals(LOADER) || programData.data.length < 45 ||
      programData.data.readUInt32LE(0) !== 3 || programData.data[12] !== 1) {
    throw new Error('ProgramData account or upgrade authority missing');
  }
  const binaryPath = network === 'devnet'
    ? resolve(ROOT, 'target/devnet/build/crash_bankroll.so')
    : resolve(ROOT, 'target/deploy/crash_bankroll.so');
  const elf = readFileSync(binaryPath);
  const deployed = programData.data.subarray(45);
  if (!elf.length || deployed.length < elf.length || !deployed.subarray(0, elf.length).equals(elf) ||
      !deployed.subarray(elf.length).every((byte) => byte === 0)) {
    throw new Error('deployed ELF does not exactly match the local referral build');
  }
  const programDataSha256 = SHA(programData.data);
  const deploymentSlotBig = programData.data.readBigUInt64LE(4);
  if (deploymentSlotBig > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error('ProgramData deployment slot is not a safe integer');
  }
  const deploymentSlot = Number(deploymentSlotBig);
  if (network === 'devnet' && (process.env.REFERRAL_PROGRAMDATA_SHA256?.toLowerCase() !== programDataSha256 ||
      !/^[0-9a-f]{64}$/.test(process.env.REFERRAL_PROGRAMDATA_SHA256 ?? ''))) {
    throw new Error('Devnet ProgramData fingerprint mismatch');
  }
  return { network, genesisHash: genesis, programId, programDataSha256, deploymentSlot,
    upgradeAuthority: new PublicKey(programData.data.subarray(13, 45)) };
}

function policyFromDatabase(id, network, programId, writable = false) {
  const path = process.env.REFERRAL_CAMPAIGN_DB;
  if (!path) throw new Error('REFERRAL_CAMPAIGN_DB is required');
  const databasePath = resolve(path);
  if (!statSync(databasePath).isFile()) throw new Error('campaign database must be an existing regular file');
  const db = new DatabaseSync(databasePath, { readOnly: !writable });
  const row = db.prepare('SELECT * FROM referral_volume_campaigns WHERE id = ?').get(id);
  if (!row) { db.close(); throw new Error('campaign missing from read-only ledger'); }
  const policy = {
    id: row.id, network: row.network, playerProgramId: row.player_program_id,
    houseVaultAddress: row.house_vault, promotionTreasuryAddress: row.promotion_treasury,
    promotionFunderAddress: row.promotion_funder, startsAtSlot: u64(row.starts_at_slot, 'start slot', false),
    epochLengthSlots: u64(row.epoch_length_slots, 'epoch length'),
    volumeCommissionBps: row.volume_commission_bps, feeAllocationBps: row.fee_allocation_bps,
    perPlayerCapLamports: u64(row.per_player_cap, 'owner cap'),
    minAwardLamports: u64(row.min_award_lamports, 'minimum award'),
    maxEpochAwardLamports: u64(row.max_epoch_award, 'epoch cap'),
    budgetCapLamports: u64(row.budget_cap, 'budget cap'),
  };
  const [vault] = PublicKey.findProgramAddressSync([Buffer.from('vault')], programId);
  const [escrow] = PublicKey.findProgramAddressSync([Buffer.from('referral_escrow'), campaignIdHash(id)], programId);
  if (policy.network !== network || policy.playerProgramId !== programId.toBase58() ||
      policy.houseVaultAddress !== vault.toBase58() || policy.promotionTreasuryAddress !== escrow.toBase58() ||
      policy.promotionFunderAddress === policy.houseVaultAddress ||
      policy.minAwardLamports > policy.perPlayerCapLamports ||
      policy.minAwardLamports > policy.maxEpochAwardLamports ||
      policy.perPlayerCapLamports > policy.budgetCapLamports ||
      policy.maxEpochAwardLamports > policy.budgetCapLamports ||
      !Number.isInteger(policy.volumeCommissionBps) || policy.volumeCommissionBps < 1 ||
      policy.volumeCommissionBps > 100 || !Number.isInteger(policy.feeAllocationBps) ||
      policy.feeAllocationBps < 1 || policy.feeAllocationBps > 10_000) {
    db.close(); throw new Error('ledger campaign policy is invalid for this chain');
  }
  return { db, policy, vault, escrow, policyHash: campaignPolicyHash(policy) };
}

async function account(program, address, type) {
  const response = await program.provider.connection.getAccountInfoAndContext(address, 'finalized');
  if (!response.value) return null;
  if (!response.value.owner.equals(program.programId)) throw new Error(`${type} account owner mismatch`);
  const data = program.coder.accounts.decode(type, response.value.data);
  return { data, lamports: BigInt(response.value.lamports), slot: BigInt(response.context.slot) };
}

async function checkedState(program, context) {
  const { policy, vault: vaultAddress, escrow: escrowAddress, policyHash } = context;
  const vault = await account(program, vaultAddress, 'vault');
  if (!vault || !vault.data.feeRecipient.equals(pubkey(policy.promotionFunderAddress, 'fee recipient'))) {
    throw new Error(`configured vault fee recipient differs from campaign: ${vault?.data.feeRecipient.toBase58() ?? 'missing'} versus ${policy.promotionFunderAddress}`);
  }
  const escrow = await account(program, escrowAddress, 'referralEscrow');
  if (escrow) {
    const e = escrow.data;
    const fields = [
      [e.vault.equals(vaultAddress), 'vault'], [e.admin.equals(vault.data.admin), 'admin'],
      [e.promotionFunder.equals(vault.data.feeRecipient), 'funder'],
      [Buffer.from(e.campaignIdHash).equals(campaignIdHash(policy.id)), 'campaign hash'],
      [Buffer.from(e.policyHash).equals(policyHash), 'policy hash'],
      [u64(e.startsAtSlot, 'escrow start slot') === policy.startsAtSlot, 'start slot'],
      [u64(e.epochLengthSlots, 'escrow epoch length') === policy.epochLengthSlots, 'epoch length'],
      [u64(e.perOwnerCap, 'escrow owner cap') === policy.perPlayerCapLamports, 'owner cap'],
      [u64(e.minAwardLamports, 'escrow minimum award') === policy.minAwardLamports, 'minimum award'],
      [u64(e.maxEpochAward, 'escrow epoch cap') === policy.maxEpochAwardLamports, 'epoch cap'],
      [u64(e.budgetCap, 'escrow budget cap') === policy.budgetCapLamports, 'budget cap'],
    ];
    for (const [okay, label] of fields) if (!okay) throw new Error(`escrow ${label} differs from immutable policy`);
    const available = u64(e.available, 'available', false);
    const reserved = u64(e.reserved, 'reserved', false);
    const paid = u64(e.totalPaid, 'paid', false);
    const withdrawn = u64(e.totalWithdrawn, 'withdrawn', false);
    const funded = u64(e.totalFunded, 'funded', false);
    const rent = BigInt(await program.provider.connection.getMinimumBalanceForRentExemption(
      program.coder.accounts.size('referralEscrow'), 'finalized'));
    if (available + reserved + paid + withdrawn !== funded ||
        escrow.lamports < rent + available + reserved) throw new Error('escrow balance/accounting does not reconcile');
  }
  return { vault, escrow };
}

function epochPda(programId, escrow, index) {
  const n = Buffer.alloc(8); n.writeBigUInt64LE(index);
  return PublicKey.findProgramAddressSync([Buffer.from('referral_epoch'), escrow.toBuffer(), n], programId)[0];
}
function ownerPda(programId, escrow, owner) {
  return PublicKey.findProgramAddressSync([Buffer.from('referral_owner'), escrow.toBuffer(), owner.toBuffer()], programId)[0];
}
function bindingPda(programId, owner) {
  return PublicKey.findProgramAddressSync([Buffer.from('referral_binding'), owner.toBuffer()], programId)[0];
}
function awardPda(programId, escrow, index, owner) {
  const n = Buffer.alloc(8); n.writeBigUInt64LE(index);
  return PublicKey.findProgramAddressSync([Buffer.from('referral_award'), escrow.toBuffer(), n, owner.toBuffer()], programId)[0];
}

/** Payable attribution must be bound on this program before an in-campaign bet. */
export function eligibleReferrer(binding, wager, policy) {
  if (!binding || binding.network !== policy.network ||
      binding.programId !== policy.playerProgramId || binding.owner !== wager.owner ||
      wager.placementSlot < policy.startsAtSlot ||
      binding.boundSlot >= wager.placementSlot || binding.referrer === wager.owner) return null;
  return binding.referrer;
}

export function proportionalAwardCeiling(pool, ownerVolume, totalEligibleVolume) {
  if (totalEligibleVolume === 0n) return 0n;
  return pool * ownerVolume / totalEligibleVolume;
}

export function reviewedPendingAward(row) {
  return !!row && row.status === 'pending' && typeof row.reviewer === 'string' &&
    row.reviewer.length > 0 && Number.isSafeInteger(row.reviewed_at) && row.reviewed_at > 0 &&
    row.payout_signature === null && row.paid_at === null;
}

/** Exclude the mixed upgrade slot: it can contain pre-V3 game placements. */
export function operatorIndexBoundary(policy, verified, activationSlotText, programDataPin) {
  if (!/^(0|[1-9][0-9]*)$/.test(activationSlotText ?? '')) {
    throw new Error('REFERRAL_INDEX_ACTIVATION_SLOT must be an explicit decimal slot');
  }
  const activationSlot = Number(activationSlotText);
  const firstPureV3Slot = verified.deploymentSlot + 1;
  if (!Number.isSafeInteger(activationSlot) || !Number.isSafeInteger(firstPureV3Slot) ||
      activationSlot !== firstPureV3Slot ||
      BigInt(activationSlot) > policy.startsAtSlot) {
    throw new Error('referral index start must be the first slot after reviewed ProgramData deployment and before campaign start');
  }
  const pin = programDataPin?.toLowerCase();
  if (!SHA256_HEX.test(pin ?? '') || pin !== verified.programDataSha256) {
    throw new Error('referral index requires the exact reviewed ProgramData SHA-256');
  }
  return { activationSlot, reviewedProgramDataSha256: pin };
}

async function verifiedEpochLedger(program, context, index, verified, rpcUrl) {
  const { db, policy } = context;
  const start = policy.startsAtSlot + index * policy.epochLengthSlots;
  const end = start + policy.epochLengthSlots - 1n;
  const row = db.prepare('SELECT * FROM referral_volume_epochs WHERE campaign_id = ? AND epoch_index = ?')
    .get(policy.id, index.toString());
  if (!row || u64(row.start_slot, 'epoch start', false) !== start ||
      u64(row.end_slot, 'epoch end', false) !== end ||
      !/^[0-9a-f]{64}$/.test(row.evidence_digest) ||
      u64(row.pool_lamports, 'epoch pool', false) > policy.maxEpochAwardLamports) {
    throw new Error('closed epoch ledger row is missing or mismatched');
  }
  const auditUrl = process.env.REFERRAL_AUDIT_RPC_URL;
  if (verified.network === 'devnet' && (!auditUrl || auditUrl === rpcUrl ||
      new URL(auditUrl).hostname === new URL(rpcUrl).hostname)) {
    throw new Error('independent archival referral audit RPC required for Devnet epoch proof');
  }
  const audit = new Connection(auditUrl || rpcUrl, { commitment: 'finalized' });
  const auditVerified = await verifiedProgram(audit, auditUrl || rpcUrl);
  if (auditVerified.genesisHash !== verified.genesisHash ||
      !auditVerified.programId.equals(verified.programId) ||
      auditVerified.programDataSha256 !== verified.programDataSha256 ||
      auditVerified.deploymentSlot !== verified.deploymentSlot ||
      !auditVerified.upgradeAuthority.equals(verified.upgradeAuthority)) {
    throw new Error('audit RPC program deployment differs from primary');
  }
  const boundary = operatorIndexBoundary(policy, verified,
    process.env.REFERRAL_INDEX_ACTIVATION_SLOT, process.env.REFERRAL_PROGRAMDATA_SHA256);
  if (end > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('epoch exceeds safe archival slot range');
  const placementIndex = new DurableReferralPlacementIndex({
    db, primary: program.provider.connection, audit, policy,
    genesisHash: verified.genesisHash, ...boundary,
  });
  if (!await placementIndex.ensureThrough(Number(end))) {
    const status = placementIndex.status();
    throw new Error(`durable referral placement coverage incomplete: ${status.coveredThroughSlot} of ${end}`);
  }
  const verifier = new SolanaReferralCampaignVerifier(program.provider.connection, policy, audit,
    'v3-direct', placementIndex);
  const proof = await verifier.verifyEpochComplete(start, end);
  if (!proof || proof.evidenceDigest !== row.evidence_digest || proof.endSlot !== end ||
      proof.startSlot !== start || proof.finalizedThroughSlot <= end ||
      proof.betAddresses.length !== row.settled_bets) {
    throw new Error('independent finalized epoch replay does not match closed ledger');
  }
  const settlements = db.prepare('SELECT * FROM referral_volume_settlements WHERE campaign_id = ? AND epoch_index = ?')
    .all(policy.id, index.toString());
  const observed = settlements.map((entry) => entry.bet_address).sort();
  if (new Set(observed).size !== observed.length ||
      JSON.stringify(observed) !== JSON.stringify([...proof.betAddresses].sort())) {
    throw new Error('settlement rows do not match complete finalized epoch index');
  }
  const byBet = new Map(settlements.map((entry) => [entry.bet_address, entry]));
  const vault = await account(program, context.vault, 'vault');
  const feeBps = vault?.data.protocolFeeBps;
  if (!Number.isSafeInteger(feeBps) || feeBps < 0 || feeBps > 50) {
    throw new Error('finalized vault protocol fee is invalid');
  }
  let eligibleVolume = 0n;
  let earnedFees = 0n;
  for (const pair of proof.settlementProofs ?? []) {
    const item = await verifier.verifySettledWager(pair.placementSignature, pair.settlementSignature,
      pair.betAddress);
    const saved = item && byBet.get(item.betAddress);
    if (!item || !saved || item.placementSignature !== saved.placement_signature ||
        item.settlementSignature !== saved.settlement_signature ||
        item.owner !== saved.owner || item.stakeLamports !== u64(saved.stake_lamports, 'stake') ||
        item.payoutLamports !== u64(saved.payout_lamports, 'payout', false) ||
        item.placementSlot !== u64(saved.placement_slot, 'placement slot', false) ||
        item.settlementSlot !== u64(saved.settlement_slot, 'settlement slot', false)) {
      throw new Error('settlement ledger detail differs from finalized chain proof');
    }
    const binding = await verifier.verifyReferralBinding(item.owner);
    if (item.payoutLamports === 0n) {
      earnedFees += item.stakeLamports * BigInt(feeBps) / 10_000n;
    }
    const referrer = eligibleReferrer(binding, item, policy);
    if (saved.referrer !== referrer) throw new Error('payable referral attribution differs from on-chain binding');
    if (referrer) eligibleVolume += item.stakeLamports;
  }
  if ((proof.settlementProofs ?? []).length !== settlements.length ||
      eligibleVolume !== u64(row.eligible_volume, 'eligible volume', false) ||
      earnedFees !== u64(row.earned_fees, 'earned protocol fees', false)) {
    throw new Error('eligible volume or earned protocol fees do not reconcile');
  }
  const fees = db.prepare('SELECT * FROM referral_volume_fee_collections WHERE campaign_id = ?')
    .all(policy.id).filter((entry) => BigInt(entry.slot) >= start && BigInt(entry.slot) <= end);
  const feeKeys = fees.map((entry) => `${entry.signature}:${entry.instruction_index}`).sort();
  if (JSON.stringify(feeKeys) !== JSON.stringify([...proof.feeCollectionKeys].sort()) ||
      fees.reduce((sum, entry) => sum + u64(entry.amount_lamports, 'collected fee'), 0n) !==
      u64(row.collected_fees, 'epoch collected fees', false)) {
    throw new Error('collected fee ledger differs from finalized index');
  }
  for (const saved of fees) {
    const matching = (await verifier.verifyFeeCollections(saved.signature)).find(
      (entry) => entry.instructionIndex === saved.instruction_index);
    if (!matching || matching.slot !== u64(saved.slot, 'fee slot', false) ||
        matching.amountLamports !== u64(saved.amount_lamports, 'collected fee')) {
      throw new Error('collected fee amount differs from finalized transfer');
    }
  }
  const funding = db.prepare('SELECT * FROM referral_volume_funding WHERE campaign_id = ?').all(policy.id);
  let fundedAtEnd = 0n;
  let fundedTotal = 0n;
  const seenFunding = new Set();
  for (const saved of funding) {
    const receipt = await verifier.verifyCampaignFunding(saved.signature);
    const key = `${saved.signature}:${saved.instruction_index}`;
    if (seenFunding.has(key) || !receipt || receipt.instructionIndex !== saved.instruction_index ||
        receipt.source !== policy.promotionFunderAddress ||
        receipt.destination !== policy.promotionTreasuryAddress ||
        receipt.slot !== u64(saved.slot, 'funding slot', false) ||
        receipt.amountLamports !== u64(saved.amount_lamports, 'funding amount')) {
      throw new Error('funding ledger differs from finalized escrow transfers');
    }
    seenFunding.add(key);
    fundedTotal += receipt.amountLamports;
    if (receipt.slot <= end) fundedAtEnd += receipt.amountLamports;
  }
  const escrow = await account(program, context.escrow, 'referralEscrow');
  if (!escrow || fundedTotal !== u64(escrow.data.totalFunded, 'escrow total funded', false)) {
    throw new Error('funding receipts do not reconcile with on-chain escrow total');
  }
  const olderAwards = db.prepare('SELECT * FROM referral_volume_awards WHERE campaign_id = ?').all(policy.id)
    .filter((entry) => u64(entry.epoch_index, 'award epoch', false) < index &&
      ['pending','approved','paid'].includes(entry.status));
  const priorCommitted = olderAwards.reduce((sum, entry) =>
    sum + u64(entry.award_lamports, 'prior award'), 0n);
  const withdrawn = u64(escrow.data.totalWithdrawn, 'withdrawn', false);
  const fundedHistoricalCapacity = fundedAtEnd > priorCommitted + withdrawn
    ? fundedAtEnd - priorCommitted - withdrawn : 0n;
  const pool = [eligibleVolume * BigInt(policy.volumeCommissionBps) / 10_000n,
    u64(row.collected_fees, 'epoch collected fees', false) * BigInt(policy.feeAllocationBps) / 10_000n,
    earnedFees * BigInt(policy.feeAllocationBps) / 10_000n,
    fundedHistoricalCapacity, policy.maxEpochAwardLamports].reduce((a, b) => a < b ? a : b);
  if (u64(row.pool_lamports, 'epoch pool', false) > pool) {
    throw new Error('epoch pool exceeds verified volume, earned fees, or collected fees');
  }
  return { row, start, end, eligibleVolume, earnedFees, settlements,
    placementCoverage: placementIndex.status() };
}

async function sendOne(program, instruction, payer, expectedAfter) {
  const connection = program.provider.connection;
  const blockhash = await connection.getLatestBlockhash('finalized');
  const tx = new Transaction({ feePayer: payer.publicKey, recentBlockhash: blockhash.blockhash }).add(instruction);
  const signature = await connection.sendTransaction(tx, [payer], {
    preflightCommitment: 'finalized', maxRetries: 3,
  });
  const confirmation = await connection.confirmTransaction({ signature, ...blockhash }, 'finalized');
  if (confirmation.value.err) throw new Error(`operator transaction failed at finality: ${JSON.stringify(confirmation.value.err)}`);
  const finalized = await connection.getTransaction(signature, { commitment: 'finalized', maxSupportedTransactionVersion: 0 });
  if (!finalized || finalized.meta?.err || !await expectedAfter()) {
    throw new Error('transaction sent but finalized account proof did not reconcile');
  }
  return signature;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const rpcUrl = process.env.REFERRAL_RPC_URL;
  if (!rpcUrl || !['http:','https:'].includes(new URL(rpcUrl).protocol)) {
    throw new Error('REFERRAL_RPC_URL is required');
  }
  const connection = new Connection(rpcUrl, { commitment: 'finalized' });
  const verified = await verifiedProgram(connection, rpcUrl);
  if (devnetV3ActionBlocked(verified.network, args.action)) {
    throw new Error('V3 paid referral actions are disabled on Devnet until the V4 liability and payout design is deployed and audited');
  }
  const { idl, hash: idlSha256 } = generatedIdl(verified.programId, args.run);
  const payableEpochAction = args.action === 'publish' || args.action === 'approve';
  const context = policyFromDatabase(args.campaign, verified.network, verified.programId, payableEpochAction);
  try {
    const provider = new anchor.AnchorProvider(connection, new anchor.Wallet(Keypair.generate()), {
      commitment: 'finalized', preflightCommitment: 'finalized',
    });
    const program = new anchor.Program(idl, provider);
    const { vault, escrow } = await checkedState(program, context);
    const summary = {
      action: args.action, mode: args.run ? 'submit-one-finalized-transaction' : 'preview-only',
      network: verified.network, programId: verified.programId.toBase58(),
      programDataSha256: verified.programDataSha256, idlSha256,
      campaignId: args.campaign, policyHash: context.policyHash.toString('hex'),
      escrow: context.escrow.toBase58(), active: escrow?.data.active ?? false,
      availableLamports: escrow?.data.available?.toString() ?? '0',
      reservedLamports: escrow?.data.reserved?.toString() ?? '0',
    };
    let instruction = null;
    let role = null;
    let after = null;
    if (args.action === 'status') { /* read-only summary */ }
    else if (args.action === 'init') {
      if (escrow) throw new Error('campaign escrow is already initialized');
      const slot = BigInt(await connection.getSlot('finalized'));
      if (context.policy.startsAtSlot <= slot) throw new Error('campaign must start after initialization');
      if (!verified.upgradeAuthority.equals(vault.data.admin)) throw new Error('vault admin differs from program upgrade authority');
      role = 'admin';
      instruction = await program.methods.initializeReferralEscrow(
        [...campaignIdHash(args.campaign)], [...context.policyHash],
        new anchor.BN(context.policy.startsAtSlot.toString()),
        new anchor.BN(context.policy.epochLengthSlots.toString()),
        new anchor.BN(context.policy.perPlayerCapLamports.toString()),
        new anchor.BN(context.policy.minAwardLamports.toString()),
        new anchor.BN(context.policy.maxEpochAwardLamports.toString()),
        new anchor.BN(context.policy.budgetCapLamports.toString()),
      ).accountsStrict({ vault: context.vault, escrow: context.escrow,
        admin: vault.data.admin, systemProgram: SystemProgram.programId }).instruction();
      after = async () => !!(await checkedState(program, context)).escrow;
      summary.startsAtSlot = context.policy.startsAtSlot.toString();
    } else {
      if (!escrow) throw new Error('campaign escrow is not initialized');
      if (args.action === 'collect-fees') {
        if (args.amount > u64(vault.data.accruedFees, 'accrued fees', false)) {
          throw new Error('collection exceeds accrued protocol fees');
        }
        role = 'admin';
        instruction = await program.methods.collectFees(new anchor.BN(args.amount.toString()))
          .accountsStrict({ vault: context.vault, feeRecipient: vault.data.feeRecipient }).instruction();
        after = async () => !!(await checkedState(program, context)).vault;
        summary.amountLamports = args.amount.toString();
      } else if (args.action === 'fund') {
        if (u64(escrow.data.totalFunded, 'funded', false) + args.amount > context.policy.budgetCapLamports) {
          throw new Error('funding exceeds immutable campaign budget cap');
        }
        role = 'fee-recipient';
        instruction = await program.methods.fundReferralEscrow(new anchor.BN(args.amount.toString()))
          .accountsStrict({ escrow: context.escrow, funder: vault.data.feeRecipient,
            systemProgram: SystemProgram.programId }).instruction();
        after = async () => {
          const state = await checkedState(program, context);
          return u64(state.escrow.data.totalFunded, 'funded', false) >=
            u64(escrow.data.totalFunded, 'previous funded', false) + args.amount;
        };
        summary.amountLamports = args.amount.toString();
      } else if (args.action === 'withdraw') {
        if (escrow.data.active) throw new Error('surplus withdrawal requires a paused escrow');
        if (args.amount > u64(escrow.data.available, 'available', false)) {
          throw new Error('surplus withdrawal exceeds unreserved campaign funds');
        }
        role = 'admin';
        instruction = await program.methods.withdrawReferralSurplus(new anchor.BN(args.amount.toString()))
          .accountsStrict({ escrow: context.escrow, admin: vault.data.admin,
            promotionFunder: vault.data.feeRecipient }).instruction();
        after = async () => {
          const state = await checkedState(program, context);
          return u64(state.escrow.data.totalWithdrawn, 'withdrawn', false) >=
            u64(escrow.data.totalWithdrawn, 'previous withdrawn', false) + args.amount;
        };
        summary.amountLamports = args.amount.toString();
        summary.destination = vault.data.feeRecipient.toBase58();
      } else if (args.action === 'activate' || args.action === 'pause') {
        const active = args.action === 'activate';
        if (escrow.data.active === active) throw new Error(`campaign is already ${active ? 'active' : 'paused'}`);
        if (active && u64(escrow.data.available, 'available', false) === 0n) {
          throw new Error('campaign escrow has no spendable promotion budget');
        }
        role = 'admin';
        instruction = await program.methods.setReferralEscrowActive(active)
          .accountsStrict({ escrow: context.escrow, admin: vault.data.admin }).instruction();
        after = async () => (await checkedState(program, context)).escrow.data.active === active;
      } else if (args.action === 'publish' || args.action === 'approve') {
        if (!escrow.data.active) throw new Error('campaign escrow is paused');
        const proof = await verifiedEpochLedger(program, context, args.epoch, verified, rpcUrl);
        const epochAddress = epochPda(verified.programId, context.escrow, args.epoch);
        const epoch = await account(program, epochAddress, 'referralEpoch');
        summary.epoch = args.epoch.toString();
        summary.evidenceDigest = proof.row.evidence_digest;
        summary.placementIndexActivationSlot = proof.placementCoverage.activationSlot;
        summary.placementIndexCoveredThroughSlot = proof.placementCoverage.coveredThroughSlot;
        summary.placementIndexLastProducedSlot = proof.placementCoverage.lastProducedSlot;
        summary.earnedFeesLamports = proof.earnedFees.toString();
        summary.collectedFeesLamports = proof.row.collected_fees;
        summary.poolLamports = proof.row.pool_lamports;
        if (args.action === 'publish') {
          if (epoch) throw new Error('epoch is already published on-chain');
          if (u64(escrow.data.nextEpochIndex, 'next epoch', false) !== args.epoch) {
            throw new Error('epoch is not the next publishable index');
          }
          if (BigInt(await connection.getSlot('finalized')) <= proof.end + 32n) {
            throw new Error('epoch finality delay has not elapsed');
          }
          if (u64(proof.row.pool_lamports, 'epoch pool', false) >
              u64(escrow.data.available, 'available', false)) {
            throw new Error('published pool exceeds available escrow budget');
          }
          role = 'admin';
          instruction = await program.methods.publishReferralEpoch(
            new anchor.BN(args.epoch.toString()), [...Buffer.from(proof.row.evidence_digest, 'hex')],
            new anchor.BN(proof.row.pool_lamports),
          ).accountsStrict({ escrow: context.escrow, epoch: epochAddress,
            admin: vault.data.admin, systemProgram: SystemProgram.programId }).instruction();
          after = async () => {
            const published = await account(program, epochAddress, 'referralEpoch');
            return !!published && Buffer.from(published.data.evidenceDigest).toString('hex') === proof.row.evidence_digest &&
              u64(published.data.poolLamports, 'published pool', false) ===
              u64(proof.row.pool_lamports, 'ledger pool', false);
          };
        } else {
          if (!epoch || !epoch.data.escrow.equals(context.escrow) ||
              u64(epoch.data.index, 'epoch index', false) !== args.epoch ||
              u64(epoch.data.endSlot, 'epoch end', false) !== proof.end ||
              Buffer.from(epoch.data.evidenceDigest).toString('hex') !== proof.row.evidence_digest ||
              u64(epoch.data.poolLamports, 'epoch pool', false) !==
              u64(proof.row.pool_lamports, 'ledger pool', false)) {
            throw new Error('published epoch differs from reviewed finalized evidence');
          }
          const row = context.db.prepare('SELECT * FROM referral_volume_awards WHERE campaign_id = ? AND epoch_index = ? AND owner = ?')
            .get(args.campaign, args.epoch.toString(), args.owner.toBase58());
          if (!reviewedPendingAward(row)) {
            throw new Error('award requires a reviewed pending candidate in campaign ledger');
          }
          const volume = proof.settlements.filter((item) => item.owner === row.owner && item.referrer === row.referrer)
            .reduce((sum, item) => sum + u64(item.stake_lamports, 'stake'), 0n);
          if (volume !== u64(row.settled_volume_lamports, 'award volume') || volume === 0n ||
              row.owner === row.referrer) throw new Error('award volume or referrer does not reconcile');
          const amount = u64(row.award_lamports, 'award amount');
          const proportionalCeiling = proportionalAwardCeiling(
            u64(proof.row.pool_lamports, 'epoch pool', false), volume, proof.eligibleVolume);
          if (amount > proportionalCeiling) {
            throw new Error('reviewed award exceeds its verified pro-rata epoch share');
          }
          const owner = args.owner;
          const referrer = pubkey(row.referrer, 'referrer');
          const bindingAddress = bindingPda(verified.programId, owner);
          const binding = await account(program, bindingAddress, 'referralBinding');
          if (!binding || !binding.data.owner.equals(owner) || !binding.data.referrer.equals(referrer) ||
              u64(binding.data.boundAtSlot, 'binding slot') >= proof.end) {
            throw new Error('on-chain immutable binding does not match reviewed award');
          }
          const ownerAddress = ownerPda(verified.programId, context.escrow, owner);
          const ownerTotal = await account(program, ownerAddress, 'referralOwnerTotal');
          const spent = ownerTotal ? u64(ownerTotal.data.approvedLamports, 'owner approved', false) : 0n;
          if (ownerTotal && (!ownerTotal.data.escrow.equals(context.escrow) || !ownerTotal.data.owner.equals(owner))) {
            throw new Error('owner cap PDA mismatch');
          }
          if (amount < context.policy.minAwardLamports || amount >
              u64(escrow.data.available, 'available', false) ||
              amount + spent > context.policy.perPlayerCapLamports ||
              amount + u64(epoch.data.approvedLamports, 'epoch approved', false) >
                u64(epoch.data.poolLamports, 'epoch pool', false)) {
            throw new Error('award exceeds escrow, owner, epoch, or minimum policy limit');
          }
          const awardAddress = awardPda(verified.programId, context.escrow, args.epoch, owner);
          if (await account(program, awardAddress, 'referralAward')) throw new Error('award already exists on-chain');
          role = 'admin';
          instruction = await program.methods.approveReferralAward(
            new anchor.BN(args.epoch.toString()), owner, referrer,
            new anchor.BN(volume.toString()), new anchor.BN(amount.toString()),
          ).accountsStrict({ escrow: context.escrow, epoch: epochAddress,
            ownerTotal: ownerAddress, binding: bindingAddress, award: awardAddress,
            admin: vault.data.admin, systemProgram: SystemProgram.programId }).instruction();
          after = async () => {
            const approved = await account(program, awardAddress, 'referralAward');
            return !!approved && approved.data.owner.equals(owner) && approved.data.referrer.equals(referrer) &&
              u64(approved.data.amount, 'approved amount') === amount &&
              u64(approved.data.settledVolumeLamports, 'approved volume') === volume;
          };
          summary.owner = owner.toBase58();
          summary.referrer = referrer.toBase58();
          summary.award = awardAddress.toBase58();
          summary.amountLamports = amount.toString();
        }
      }
    }
    summary.signingRole = role ?? 'none';
    summary.transactionAccounts = instruction?.keys.map((key) => ({
      address: key.pubkey.toBase58(), signer: key.isSigner, writable: key.isWritable,
    })) ?? [];
    process.stdout.write(JSON.stringify(summary, null, 2) + '\n');
    if (!args.run) return;
    assert.ok(instruction && role && after);
    const payer = role === 'fee-recipient'
      ? keypair(process.env.REFERRAL_FEE_RECIPIENT_KEYPAIR, 'fee recipient')
      : keypair(process.env.REFERRAL_ADMIN_KEYPAIR, 'admin');
    const expectedSigner = role === 'fee-recipient' ? vault.data.feeRecipient : vault.data.admin;
    if (!payer.publicKey.equals(expectedSigner)) throw new Error(`${role} keypair does not match configured on-chain authority`);
    const beforeSend = await verifiedProgram(connection, rpcUrl);
    if (beforeSend.programDataSha256 !== verified.programDataSha256) {
      throw new Error('program binary changed during operator review');
    }
    const signature = await sendOne(program, instruction, payer, after);
    const afterSend = await verifiedProgram(connection, rpcUrl);
    if (afterSend.programDataSha256 !== verified.programDataSha256) {
      throw new Error('program binary changed before finalized operator proof');
    }
    process.stdout.write(JSON.stringify({ action: args.action, status: 'finalized', signature,
      campaignId: args.campaign, escrow: context.escrow.toBase58() }) + '\n');
  } finally { context.db.close(); }
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) main().catch((error) => {
  let message = error instanceof Error ? error.message : String(error);
  for (const name of ['REFERRAL_RPC_URL','REFERRAL_AUDIT_RPC_URL']) {
    if (!process.env[name]) continue;
    const url = process.env[name];
    message = message.replaceAll(url, '[RPC URL]');
    try {
      const parsed = new URL(url);
      const tokens = [...parsed.searchParams.values(), ...parsed.pathname.split('/')]
        .filter((value) => value.length >= 12);
      for (const token of tokens) message = message.replaceAll(token, '[RPC credential]');
    } catch { /* URL validation in main handles malformed endpoints. */ }
  }
  process.stderr.write(`referral operator stopped: ${message}\n`);
  process.exitCode = 1;
});
