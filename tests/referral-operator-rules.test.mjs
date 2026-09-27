import assert from 'node:assert/strict';
import { test } from 'node:test';
import { devnetV3ActionBlocked, eligibleReferrer, operatorIndexBoundary,
  proportionalAwardCeiling, reviewedPendingAward } from '../scripts/referral-operator.mjs';

test('V3 Devnet operator cannot fund, activate, withdraw, publish, or approve a paid campaign', () => {
  for (const action of ['fund', 'activate', 'withdraw', 'publish', 'approve']) {
    assert.equal(devnetV3ActionBlocked('devnet', action), true, action);
    assert.equal(devnetV3ActionBlocked('localnet', action), false, action);
  }
  for (const action of ['status', 'pause', 'collect-fees']) {
    assert.equal(devnetV3ActionBlocked('devnet', action), false, action);
  }
});

test('operator archival index starts after the mixed ProgramData upgrade slot', () => {
  const policy = { startsAtSlot: 120n };
  const verified = { deploymentSlot: 100, programDataSha256: 'a'.repeat(64) };
  assert.deepEqual(operatorIndexBoundary(policy, verified, '101', 'A'.repeat(64)), {
    activationSlot: 101, reviewedProgramDataSha256: 'a'.repeat(64),
  });
  assert.throws(() => operatorIndexBoundary(policy, verified, undefined, 'a'.repeat(64)),
    /explicit decimal slot/);
  assert.throws(() => operatorIndexBoundary(policy, verified, '100', 'a'.repeat(64)),
    /first slot after reviewed ProgramData deployment/);
  assert.throws(() => operatorIndexBoundary(policy, verified, '102', 'a'.repeat(64)),
    /first slot after reviewed ProgramData deployment/);
  assert.throws(() => operatorIndexBoundary(policy, verified, '101', 'b'.repeat(64)),
    /exact reviewed ProgramData SHA-256/);
  assert.throws(() => operatorIndexBoundary({ startsAtSlot: 100n }, verified, '101', 'a'.repeat(64)),
    /before campaign start/);
});

test('only a finalized binding before an in-campaign placement is payable', () => {
  const policy = { network: 'localnet', playerProgramId: 'program', startsAtSlot: 100n };
  const wager = { owner: 'invitee', placementSlot: 101n };
  const binding = { network: 'localnet', programId: 'program', owner: 'invitee',
    referrer: 'referrer', boundSlot: 99n };
  assert.equal(eligibleReferrer(binding, wager, policy), 'referrer');
  assert.equal(eligibleReferrer(binding, { ...wager, placementSlot: 99n }, policy), null,
    'a bet placed before campaign start cannot earn even if it settles in the epoch');
  assert.equal(eligibleReferrer({ ...binding, boundSlot: 101n }, wager, policy), null);
  assert.equal(eligibleReferrer({ ...binding, owner: 'another' }, wager, policy), null);
  assert.equal(eligibleReferrer({ ...binding, programId: 'another' }, wager, policy), null);
  assert.equal(eligibleReferrer({ ...binding, network: 'devnet' }, wager, policy), null);
  assert.equal(eligibleReferrer({ ...binding, referrer: 'invitee' }, wager, policy), null);
});

test('award approval ceiling is the floored share of the verified epoch pool', () => {
  assert.equal(proportionalAwardCeiling(0n, 1n, 1n), 0n);
  assert.equal(proportionalAwardCeiling(101n, 1n, 3n), 33n);
  assert.equal(proportionalAwardCeiling(101n, 2n, 3n), 67n);
  assert.equal(proportionalAwardCeiling(101n, 0n, 3n), 0n);
  assert.equal(proportionalAwardCeiling(101n, 1n, 0n), 0n);
});

test('operator signs only a locally reviewed candidate that is still pending on-chain approval', () => {
  const row = { status: 'pending', reviewer: 'independent-reviewer', reviewed_at: 123,
    payout_signature: null, paid_at: null };
  assert.equal(reviewedPendingAward(row), true);
  assert.equal(reviewedPendingAward({ ...row, reviewer: null }), false);
  assert.equal(reviewedPendingAward({ ...row, status: 'approved' }), false);
  assert.equal(reviewedPendingAward({ ...row, payout_signature: 'already-paid' }), false);
});
