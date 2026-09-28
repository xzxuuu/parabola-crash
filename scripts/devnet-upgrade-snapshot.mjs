import assert from 'node:assert/strict';

const MAX_FINALIZED_HEAD_GAP = 128;

/** Fail closed if two finalized RPC views do not describe the same cutover bank
 * accounts. Matching bytes are still a snapshot, not a retention guarantee. */
export function assertPairedUpgradeSnapshot(primary, audit) {
  const views = [primary, audit];
  for (const view of views) {
    assert.ok(Number.isSafeInteger(view?.head) && view.head >= 0 &&
      Number.isSafeInteger(view?.slot) && view.slot >= 0 &&
      Array.isArray(view?.accounts) && view.accounts.length === 4,
    'upgrade provider returned an invalid finalized account snapshot');
  }
  const highest = Math.max(primary.head, audit.head, primary.slot, audit.slot);
  const lowest = Math.min(primary.head, audit.head, primary.slot, audit.slot);
  assert.ok(highest - lowest <= MAX_FINALIZED_HEAD_GAP,
    'upgrade providers have divergent or stale finalized heads');
  for (let index = 0; index < 4; index += 1) {
    const left = primary.accounts[index];
    const right = audit.accounts[index];
    assert.ok(left && right && left.owner?.equals(right.owner) &&
      left.lamports === right.lamports &&
      left.executable === right.executable &&
      Buffer.isBuffer(left.data) && Buffer.isBuffer(right.data) &&
      left.data.equals(right.data),
    `upgrade providers disagree on finalized account ${index}`);
  }
  return Object.freeze({ primarySnapshotSlot: primary.slot,
    auditSnapshotSlot: audit.slot, primaryHeadSlot: primary.head,
    auditHeadSlot: audit.head });
}
