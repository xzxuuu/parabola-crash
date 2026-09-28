import assert from 'node:assert/strict';
import test from 'node:test';
import { PublicKey } from '@solana/web3.js';
import { assertPairedUpgradeSnapshot } from './devnet-upgrade-snapshot.mjs';

const owner = new PublicKey('11111111111111111111111111111111');
const account = () => ({ owner, lamports: 10, executable: false,
  data: Buffer.from([1, 2, 3]) });
const view = (slot = 1000) => ({ head: slot + 1, slot,
  accounts: Array.from({ length: 4 }, account) });

test('upgrade preflight requires exact independent finalized account agreement', () => {
  const paired = assertPairedUpgradeSnapshot(view(), view(1002));
  assert.equal(paired.auditSnapshotSlot, 1002);
  for (const changed of [
    (v) => { v.accounts[1].data[1] = 9; },
    (v) => { v.accounts[2].lamports += 1; },
    (v) => { v.accounts[3] = null; },
  ]) {
    const audit = view();
    changed(audit);
    assert.throws(() => assertPairedUpgradeSnapshot(view(), audit),
      /providers disagree/);
  }
  assert.throws(() => assertPairedUpgradeSnapshot(view(), view(1130)),
    /divergent or stale/);
  assert.throws(() => assertPairedUpgradeSnapshot(view(),
    { ...view(), accounts: [account()] }), /invalid finalized/);
});
