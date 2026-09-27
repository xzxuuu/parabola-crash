import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

// Review gate for the ignored, generated V4 candidate IDL. The live served
// packages/idl/crash_bankroll.json remains V2 until a coordinated upgrade.
const path = process.env.V4_CANDIDATE_IDL;
const expectedSha = process.env.V4_CANDIDATE_IDL_SHA256?.toLowerCase();
assert.ok(path && /^[0-9a-f]{64}$/.test(expectedSha ?? ''),
  'set V4_CANDIDATE_IDL and exact V4_CANDIDATE_IDL_SHA256');
const bytes = readFileSync(resolve(path));
const sha = createHash('sha256').update(bytes).digest('hex');
assert.equal(sha, expectedSha, 'V4 candidate IDL differs from reviewed SHA-256');
const idl = JSON.parse(bytes.toString('utf8'));
assert.equal(idl.metadata?.name, 'crash_bankroll');
function requireUniqueNames(values, label) {
  assert.ok(Array.isArray(values), `missing ${label}`);
  const names = new Set();
  for (const value of values) {
    assert.ok(typeof value?.name === 'string' && value.name.length > 0,
      `${label} contains an unnamed entry`);
    assert.ok(!names.has(value.name), `${label} contains duplicate ${value.name}`);
    names.add(value.name);
  }
}
function requireUniqueDiscriminators(values, label) {
  const keys = new Set();
  for (const value of values) {
    assert.ok(Array.isArray(value.discriminator) && value.discriminator.length === 8 &&
      value.discriminator.every((byte) => Number.isInteger(byte) && byte >= 0 && byte <= 255),
    `${label} has invalid discriminator for ${value.name}`);
    const key = value.discriminator.join(',');
    assert.ok(!keys.has(key), `${label} has colliding discriminator for ${value.name}`);
    keys.add(key);
  }
}
requireUniqueNames(idl.accounts, 'IDL accounts');
requireUniqueNames(idl.types, 'IDL types');
requireUniqueNames(idl.instructions, 'IDL instructions');
requireUniqueDiscriminators(idl.accounts, 'IDL accounts');
requireUniqueDiscriminators(idl.instructions, 'IDL instructions');

const primitiveBytes = { pubkey: 32, u8: 1, bool: 1, u16: 2, u32: 4, u64: 8, u128: 16 };
function byteLength(type) {
  if (typeof type === 'string' && Object.hasOwn(primitiveBytes, type)) return primitiveBytes[type];
  if (type && typeof type === 'object' && Array.isArray(type.array) &&
      type.array.length === 2 && Number.isSafeInteger(type.array[1])) {
    return byteLength(type.array[0]) * type.array[1];
  }
  throw new Error(`V4 ABI contains unsupported fixed-account type ${JSON.stringify(type)}`);
}
function discriminator(namespace, name) {
  return [...createHash('sha256').update(`${namespace}:${name}`).digest().subarray(0, 8)];
}
let checkedAccountCount = 0;
function accountLayout(name, expectedBytes, expectedOffsets) {
  const account = idl.accounts?.find((value) => value.name === name);
  const type = idl.types?.find((value) => value.name === name)?.type;
  assert.ok(account && type?.kind === 'struct' && Array.isArray(type.fields), `missing ${name} account`);
  assert.deepEqual(account.discriminator, discriminator('account', name), `${name} discriminator differs`);
  let cursor = 8;
  const offsets = {};
  for (const field of type.fields) {
    assert.ok(!Object.hasOwn(offsets, field.name), `duplicate ${name}.${field.name}`);
    offsets[field.name] = cursor;
    cursor += byteLength(field.type);
  }
  assert.equal(cursor, expectedBytes, `${name} byte length differs from source-only decoder`);
  assert.deepEqual(offsets, expectedOffsets, `${name} field offsets differ from source-only decoder`);
  checkedAccountCount += 1;
}
let checkedInstructionCount = 0;
function instruction(name, accounts, args) {
  const value = idl.instructions?.find((item) => item.name === name);
  assert.ok(value, `missing ${name} instruction`);
  assert.deepEqual(value.discriminator, discriminator('global', name), `${name} discriminator differs`);
  assert.deepEqual(value.accounts?.map((account) => [account.name, !!account.writable, !!account.signer]),
    accounts, `${name} account order or privileges differ`);
  assert.deepEqual(value.args?.map((arg) => [arg.name, arg.type]), args, `${name} arguments differ`);
  checkedInstructionCount += 1;
}

accountLayout('Vault', 198, {
  admin: 8, operator: 40, fee_recipient: 72, next_seed_commitment: 104,
  next_round_id: 136, active_round_id: 144, total_shares: 152,
  unsettled_stakes: 160, reserved_payout: 168, operator_bond: 176,
  accrued_fees: 184, protocol_fee_bps: 192, active: 194, paused: 195,
  chain_requires_rotation: 196, bump: 197,
});
accountLayout('Round', 191, {
  vault: 8, id: 40, start_slot: 48, end_slot: 56,
  seed_commitment: 64, entropy_hash: 96, revealed_seed: 128,
  crash_bps: 160, total_stakes: 164, reserved_payout: 172,
  outstanding_bets: 180, entropy_captured: 188, state: 189, bump: 190,
});
accountLayout('ReferralBinding', 81, {
  owner: 8, referrer: 40, bound_at_slot: 72, bump: 80,
});
accountLayout('BetV4', 234, {
  round: 8, player: 40, referrer: 72, escrow: 104, epoch: 136,
  nonce: 168, stake: 176, max_cashout_bps: 184, max_payout: 188,
  requested_bps: 196, cashout_slot: 200, placed_slot: 208, payout: 216,
  referral_reserve: 224, settled: 232, bump: 233,
});
accountLayout('PlayBetV4', 298, {
  round: 8, player: 40, delegate: 72, rent_payer: 104,
  referrer: 136, escrow: 168, epoch: 200, stake: 232,
  max_cashout_bps: 240, max_payout: 244, requested_bps: 252,
  cashout_slot: 256, placed_slot: 264, payout: 272,
  referral_reserve: 280, settled_slot: 288, settled: 296, bump: 297,
});
accountLayout('OwnerEpochVolumeV4', 202, {
  escrow: 8, epoch: 40, owner: 72, referrer: 104,
  pending_stake: 136, settled_volume: 152, earned_fees: 168,
  open_bets: 184, award_amount: 192, status: 200, bump: 201,
});
accountLayout('ReferralEpochV4', 204, {
  escrow: 8, index: 40, end_slot: 48, open_bets: 56, pending_stake: 64,
  settled_volume: 80, owner_count: 96, finalized_owner_count: 104,
  unallocated_released: 112, earned_fees: 113, gross_reserve: 129,
  locked_max: 145, pool: 153, remaining_pool: 161, summary_hash: 169,
  ever_wagered: 201, published: 202, bump: 203,
});
accountLayout('ReferralEscrowV4', 318, {
  vault: 8, admin: 40, promotion_funder: 72, campaign_id_hash: 104,
  policy_hash: 136, starts_at_slot: 168, epoch_length_slots: 176,
  volume_bps: 184, fee_allocation_bps: 186, max_epoch_award: 188,
  budget_cap: 196, min_award_lamports: 204, per_owner_epoch_cap: 212,
  max_owners_per_epoch: 220, total_funded: 228, available: 236,
  potential_locked: 244, epoch_pool_locked: 252, award_reserved: 260,
  total_paid: 268, total_withdrawn: 276, pending_bets: 284,
  unpublished_wager_epochs: 292, activated_slot: 300, closed_slot: 308,
  phase: 316, bump: 317,
});

instruction('initialize_vault', [
  ['vault', true, false], ['program_data', false, false], ['admin', false, true],
  ['payer', true, true], ['system_program', false, false],
], [['operator', 'pubkey'], ['fee_recipient', 'pubkey'],
  ['first_seed_commitment', { array: ['u8', 32] }], ['protocol_fee_bps', 'u16']]);
instruction('initialize_exit_guard', [
  ['vault', false, false], ['exit_guard', true, false], ['admin', false, true],
  ['payer', true, true], ['system_program', false, false],
], []);
instruction('open_round', [
  ['vault', true, false], ['exit_guard', false, false], ['round', true, false],
  ['operator', true, true], ['system_program', false, false],
], [['round_id', 'u64'], ['start_slot', 'u64'], ['duration_slots', 'u64']]);
instruction('reveal_round', [
  ['vault', true, false], ['round', true, false],
], [['seed', { array: ['u8', 32] }]]);
instruction('cancel_round', [
  ['vault', true, false], ['round', true, false],
], []);
instruction('initialize_referral_router_v4', [
  ['vault', false, false], ['router', true, false], ['admin', false, true],
  ['payer', true, true],
  ['system_program', false, false],
], []);
instruction('initialize_referral_escrow_v4', [
  ['vault', false, false], ['escrow', true, false], ['admin', false, true],
  ['payer', true, true],
  ['system_program', false, false],
], [
  ['campaign_id_hash', { array: ['u8', 32] }],
  ['policy_hash', { array: ['u8', 32] }],
  ['starts_at_slot', 'u64'], ['epoch_length_slots', 'u64'],
  ['volume_bps', 'u16'], ['fee_allocation_bps', 'u16'],
  ['max_epoch_award', 'u64'], ['budget_cap', 'u64'],
  ['min_award_lamports', 'u64'], ['per_owner_epoch_cap', 'u64'],
  ['max_owners_per_epoch', 'u64'],
]);
instruction('open_referral_epoch_v4', [
  ['escrow', false, false], ['epoch', true, false], ['payer', true, true],
  ['system_program', false, false],
], [['index', 'u64']]);
instruction('fund_referral_escrow_v4', [
  ['escrow', true, false], ['funder', true, true], ['system_program', false, false],
], [['amount', 'u64']]);
instruction('activate_referral_escrow_v4', [
  ['router', true, false], ['escrow', true, false], ['epoch', false, false],
  ['admin', false, true],
], []);
instruction('close_referral_accrual_v4', [
  ['router', true, false], ['escrow', true, false], ['admin', false, true],
], []);
instruction('cancel_unactivated_referral_escrow_v4', [
  ['escrow', true, false], ['admin', false, true],
], []);
instruction('expire_unactivated_referral_escrow_v4', [
  ['escrow', true, false],
], []);
instruction('finish_referral_closeout_v4', [
  ['escrow', true, false],
], []);
instruction('withdraw_referral_surplus_v4', [
  ['escrow', true, false], ['promotion_funder', true, false],
], [['amount', 'u64']]);
instruction('place_referral_bet_v4', [
  ['vault', true, false], ['round', true, false], ['router', false, false],
  ['escrow', true, false], ['epoch', true, false], ['binding', false, false],
  ['referrer', false, false], ['owner_volume', true, false],
  ['bet', true, false], ['player', true, true], ['system_program', false, false],
], [['nonce', 'u64'], ['stake', 'u64'], ['max_cashout_bps', 'u32']]);
instruction('request_referral_cashout_v4', [
  ['round', false, false], ['bet', true, false], ['player', false, true],
], []);
for (const name of ['settle_referral_bet_v4', 'refund_referral_bet_v4']) {
  instruction(name, [
    ['vault', true, false], ['exit_guard', true, false], ['round', true, false],
    ['bet', true, false], ['escrow', true, false], ['epoch', true, false],
    ['owner_volume', true, false], ['player', true, false],
  ], name === 'settle_referral_bet_v4' ? [['expected_payout', 'u64']] : []);
}
instruction('publish_referral_epoch_v4', [
  ['escrow', true, false], ['epoch', true, false],
], [['index', 'u64'], ['expected_pool', 'u64']]);
instruction('finalize_owner_award_v4', [
  ['escrow', true, false], ['epoch', true, false], ['owner_volume', true, false],
], []);
instruction('claim_owner_award_v4', [
  ['escrow', true, false], ['epoch', false, false],
  ['owner_volume', true, false], ['referrer', true, false],
], []);
instruction('release_unallocated_epoch_v4', [
  ['escrow', true, false], ['epoch', true, false],
], []);
instruction('close_referral_bet_v4', [
  ['bet', true, false], ['player', true, true],
], []);
instruction('place_referral_play_bet_v4', [
  ['vault', true, false], ['round', true, false], ['play', true, false],
  ['session', true, false], ['router', false, false], ['escrow', true, false],
  ['epoch', true, false], ['binding', false, false], ['referrer', false, false],
  ['owner_volume', true, false], ['play_bet_v4', true, false],
  ['delegate', false, true], ['sponsor', true, true], ['system_program', false, false],
], [['stake', 'u64'], ['max_cashout_bps', 'u32']]);
instruction('request_referral_play_cashout_v4', [
  ['round', false, false], ['play_bet_v4', true, false], ['session', false, false],
  ['authority', false, true], ['sponsor', true, true],
], []);
for (const name of ['settle_referral_play_bet_v4', 'refund_referral_play_bet_v4']) {
  instruction(name, [
    ['vault', true, false], ['exit_guard', true, false], ['round', true, false],
    ['play_bet_v4', true, false], ['play', true, false], ['escrow', true, false],
    ['epoch', true, false], ['owner_volume', true, false],
  ], name === 'settle_referral_play_bet_v4' ? [['expected_payout', 'u64']] : []);
}
instruction('close_referral_play_bet_v4', [
  ['play_bet_v4', true, false], ['rent_payer', true, false],
], []);

process.stdout.write(JSON.stringify({ idlSha256: sha, idlBytes: bytes.length,
  accountLayoutsChecked: checkedAccountCount, instructionsChecked: checkedInstructionCount }, null, 2) + '\n');
