import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { PublicKey } from "@solana/web3.js";
import { prepareV4ReferralClaim } from "./v4-referral-claim.ts";
import type { V4DeploymentReview } from "./v4-game-activation.ts";
import type { V4ReferralStats } from "./v4-referral-stats.ts";

const idlBytes = readFileSync(new URL("../../public/idl/crash_bankroll.v4.candidate.json",
  import.meta.url));
const idl = JSON.parse(idlBytes.toString()) as { address: string };
const programId = new PublicKey(idl.address);
const campaignIdHash = new Uint8Array(32).fill(9);
const escrow = PublicKey.findProgramAddressSync([
  Buffer.from("referral_escrow_v4"), campaignIdHash,
], programId)[0];
const referrer = new PublicKey(Buffer.alloc(32, 11));
const epoch = new PublicKey(Buffer.alloc(32, 12));
const owner = new PublicKey(Buffer.alloc(32, 13));
const address = new PublicKey(Buffer.alloc(32, 14));
const deployment: V4DeploymentReview = { review: { programId,
  genesisHash: "test-genesis", reviewedProgramDataSha256: "0".repeat(64),
  reviewedIdlSha256: "1".repeat(64), idlBytes, campaignIdHash,
  policyHash: new Uint8Array(32) }, finalizedSlot: 10 };
const stats: V4ReferralStats = { escrow, referrer, phase: "active",
  observedSlot: 10, referredWallets: 1, cohortRecords: 1, epochs: 1,
  settledVolume: 100n, pendingVolume: 0n, accruedFees: 50n,
  claimable: 50n, paid: 0n, pendingFinalizations: 0,
  claimableAwards: 1, paidAwards: 0,
  payableAwards: [{ address, epoch, owner, amount: 50n }] };

test("V4 award claim sends only to the reviewed immutable referrer", async () => {
  const instruction = await prepareV4ReferralClaim({ deployment, stats,
    referrer, awardAddress: address });
  assert.equal(instruction.programId.toBase58(), programId.toBase58());
  assert.deepEqual(instruction.keys.map((key) => [key.pubkey.toBase58(),
    key.isWritable, key.isSigner]), [
    [escrow.toBase58(), true, false], [epoch.toBase58(), false, false],
    [address.toBase58(), true, false], [referrer.toBase58(), true, false],
  ]);
  assert.deepEqual([...instruction.data], [243, 81, 56, 101, 84, 33, 104, 104]);
});

test("V4 award claim fails closed on absent award or altered ABI", async () => {
  await assert.rejects(prepareV4ReferralClaim({ deployment, stats,
    referrer, awardAddress: owner }), /no longer payable/);
  const changed = JSON.parse(idlBytes.toString());
  changed.instructions.find((item: { name: string }) =>
    item.name === "claim_owner_award_v4").accounts[3].writable = false;
  await assert.rejects(prepareV4ReferralClaim({
    deployment: { ...deployment, review: { ...deployment.review,
      idlBytes: Buffer.from(JSON.stringify(changed)) } }, stats, referrer,
    awardAddress: address }), /ABI differs/);
  await assert.rejects(prepareV4ReferralClaim({ deployment, stats,
    referrer: owner, awardAddress: address }), /campaign differs/);
  await assert.rejects(prepareV4ReferralClaim({ deployment,
    stats: { ...stats, escrow: epoch }, referrer,
    awardAddress: address }), /campaign differs/);
});
