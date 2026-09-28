import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { Keypair, PublicKey, SystemProgram, Transaction } from "@solana/web3.js";
import { createHash } from "node:crypto";
import { V4SponsorLedger, V4_UNBOUND_CAMPAIGN, type V4SponsorIntent,
  type V4SponsorLedgerIdentity, type V4SponsorLedgerLimits }
  from "../src/referral-v4-sponsor-ledger.ts";

const randomAddress = () => Keypair.generate().publicKey.toBase58();
const sponsor = Keypair.generate();
const SIGNING_CONTEXT = { nowMs: 1_000_001, observedBlockHeight: 401n };
const identity: V4SponsorLedgerIdentity = {
  genesisHash: randomAddress(), programId: randomAddress(),
  programDataSha256: "a".repeat(64), sponsor: sponsor.publicKey.toBase58(),
};

function limits(overrides: Partial<V4SponsorLedgerLimits> = {}): V4SponsorLedgerLimits {
  return {
    rollingDayPermanentLamports: 1_000n,
    outstandingPlayBetRentLamports: 1_000n,
    minimumWalletReserveLamports: 100n,
    uniqueOwnersPerEpoch: 3, uniqueOwnersPerReferrerEpoch: 2,
    ownerActionsPerWindow: 3, referrerActionsPerWindow: 4,
    globalActionsPerWindow: 8, actionWindowMs: 60_000,
    campaigns: { A: { permanentLamports: 600n }, B: { permanentLamports: 600n } },
    ...overrides,
  };
}

function transaction(): Transaction {
  const tx = new Transaction({ feePayer: sponsor.publicKey,
    recentBlockhash: randomAddress() });
  tx.add(SystemProgram.transfer({ fromPubkey: sponsor.publicKey,
    toPubkey: Keypair.generate().publicKey, lamports: 1 }));
  return tx;
}

function intent(overrides: Partial<V4SponsorIntent> = {}): {
  input: V4SponsorIntent; tx: Transaction } {
  const tx = transaction();
  return { tx, input: {
    campaign: "A", round: randomAddress(), owner: randomAddress(),
    referrer: randomAddress(), epochIndex: 1n,
    playBetAddress: randomAddress(), ownerVolumeAddress: randomAddress(),
    message: tx.serializeMessage(), lastValidBlockHeight: 500n,
    firstOwnerInEpoch: true, ownerRentLamports: 100n,
    playBetRentLamports: 200n, maximumFeeLamports: 10n,
    observedSponsorBalanceLamports: 10_000n, observedSlot: 450n,
    observedBlockHeight: 400n,
    ...overrides,
  } };
}

function unbound(overrides: Partial<V4SponsorIntent> = {}) {
  const owner = randomAddress();
  const playBetAddress = randomAddress();
  return intent({ routeKind: "unbound", campaign: V4_UNBOUND_CAMPAIGN,
    owner, referrer: owner, epochIndex: 0n,
    playBetAddress, ownerVolumeAddress: playBetAddress,
    firstOwnerInEpoch: false, ownerRentLamports: 0n,
    ...overrides });
}

function mixedLimits(overrides: Partial<V4SponsorLedgerLimits> = {}) {
  return limits({ campaigns: { A: { permanentLamports: 600n },
    [V4_UNBOUND_CAMPAIGN]: { permanentLamports: 15n } },
  ...overrides });
}

function signed(ledger: V4SponsorLedger, f: ReturnType<typeof intent>) {
  const admission = ledger.reserve(f.input, 1_000_000);
  f.tx.sign(sponsor);
  const bytes = f.tx.serialize();
  const record = ledger.recordSigned(admission.key, bytes, SIGNING_CONTEXT);
  assert.deepEqual(record.signedTransaction, bytes);
  assert.equal(record.signatureHex?.length, 128);
  return { ...admission, signedBytes: bytes, signatureHex: record.signatureHex! };
}

function success(ledger: V4SponsorLedger, key: string, signatureHex: string,
  ownerRent = 100n, betRent = 200n, fee = 8n) {
  ledger.recordFinalizedSuccess(key, { signatureHex, finalizedSlot: 600n,
    sponsorPreLamports: 10_000n,
    sponsorPostLamports: 10_000n - ownerRent - betRent - fee,
    ownerRentLamports: ownerRent, playBetRentLamports: betRent, feeLamports: fee });
}

function signedClose(ledger: V4SponsorLedger, placementKey: string, playBetAddress: string,
  nowMs = 1_000_001) {
  const closeDisc = createHash("sha256").update("global:close_referral_play_bet_v4")
    .digest().subarray(0, 8);
  const tx = new Transaction({ feePayer: sponsor.publicKey, recentBlockhash: randomAddress() });
  tx.add({ programId: new PublicKey(identity.programId), data: closeDisc,
    keys: [{ pubkey: new PublicKey(playBetAddress), isWritable: true, isSigner: false },
      { pubkey: sponsor.publicKey, isWritable: true, isSigner: true }] });
  const admission = ledger.reserveCloseFee({ placementKey, message: tx.serializeMessage(),
    lastValidBlockHeight: 500n, observedSlot: 216_600n,
    observedBlockHeight: 400n, observedSponsorBalanceLamports: 10_000n,
    maximumFeeLamports: 5n, retentionSlot: 216_600n,
    playBetDataSha256: "e".repeat(64), finalizedFloorSlot: 216_599n,
    finalizedFloorBlockHeight: 399n,
    finalizedFloorBlockhash: randomAddress() }, nowMs);
  tx.sign(sponsor);
  const signed = ledger.recordSignedClose(admission.key, tx.serialize(),
    { nowMs: nowMs + 1, observedBlockHeight: 401n });
  return { admission, signed, tx };
}

test("first owner, same owner, and new epoch reserve permanent and float separately", () => {
  const ledger = new V4SponsorLedger(":memory:", identity, limits());
  const owner = randomAddress(), referrer = randomAddress();
  const first = intent({ owner, referrer });
  ledger.reserve(first.input, 1_000_000);
  assert.deepEqual(ledger.snapshot(1_000_000), {
    dailyPermanentLamports: 110n, outstandingPlayBetRentLamports: 200n,
    campaignPermanentLamports: { A: 110n }, pendingIntentCount: 1, haltReason: null,
  });
  const next = intent({ owner, referrer, firstOwnerInEpoch: false, ownerRentLamports: 0n });
  ledger.reserve(next.input, 1_000_001);
  const newEpoch = intent({ owner, referrer, epochIndex: 2n });
  ledger.reserve(newEpoch.input, 1_000_002);
  assert.equal(ledger.snapshot(1_000_002).dailyPermanentLamports, 230n);
  assert.equal(ledger.snapshot(1_000_002).outstandingPlayBetRentLamports, 600n);
  ledger.close();
});

test("global float, wallet reserve, campaign cap, day cap, and rolling boundary fail closed", () => {
  const f = intent();
  const global = new V4SponsorLedger(":memory:", identity, limits({
    outstandingPlayBetRentLamports: 300n,
  }));
  global.reserve(f.input, 2_000_000);
  assert.throws(() => global.reserve(intent({ campaign: "B" }).input, 2_000_001), /outstanding rent cap/);
  global.close();

  const wallet = new V4SponsorLedger(":memory:", identity, limits());
  assert.throws(() => wallet.reserve(intent({ observedSponsorBalanceLamports: 409n }).input, 2_000_000),
    /wallet reserve/);
  assert.equal(wallet.snapshot(2_000_000).pendingIntentCount, 0);
  wallet.close();

  const campaign = new V4SponsorLedger(":memory:", identity, limits({
    campaigns: { A: { permanentLamports: 150n }, B: { permanentLamports: 600n } },
  }));
  campaign.reserve(f.input, 2_000_000);
  assert.throws(() => campaign.reserve(intent().input, 2_000_001), /permanent spend/);
  campaign.reserve(intent({ campaign: "B" }).input, 2_000_002);
  assert.deepEqual(campaign.snapshot(2_000_002).campaignPermanentLamports, { A: 110n, B: 110n });
  campaign.close();

  const daily = new V4SponsorLedger(":memory:", identity, limits({
    rollingDayPermanentLamports: 150n,
  }));
  const firstDay = daily.reserve(f.input, 2_000_000);
  assert.throws(() => daily.reserve(intent({ campaign: "B" }).input, 2_000_001), /permanent spend/);
  f.tx.sign(sponsor);
  const signedFirstDay = daily.recordSigned(firstDay.key, f.tx.serialize(),
    { nowMs: 2_000_001, observedBlockHeight: 401n });
  success(daily, firstDay.key, signedFirstDay.signatureHex!);
  daily.reserve(intent({ campaign: "B" }).input, 2_000_000 + 86_400_000);
  assert.equal(daily.snapshot(2_000_000 + 86_400_000).dailyPermanentLamports, 110n);
  daily.close();
});

test("referral and unbound share float, day, wallet, and action limits", () => {
  const shared = new V4SponsorLedger(":memory:", identity, mixedLimits({
    outstandingPlayBetRentLamports: 300n,
  }));
  shared.reserve(intent().input, 2_000_000);
  assert.throws(() => shared.reserve(unbound().input, 2_000_001),
    /outstanding rent cap/);
  shared.close();

  const day = new V4SponsorLedger(":memory:", identity, mixedLimits({
    rollingDayPermanentLamports: 115n,
  }));
  day.reserve(intent().input, 2_000_000);
  assert.throws(() => day.reserve(unbound().input, 2_000_001),
    /permanent spend/);
  day.close();

  const wallet = new V4SponsorLedger(":memory:", identity, mixedLimits());
  wallet.reserve(intent({ observedSponsorBalanceLamports: 500n }).input, 2_000_000);
  assert.throws(() => wallet.reserve(unbound({
    observedSponsorBalanceLamports: 500n }).input, 2_000_001),
  /wallet reserve/);
  wallet.close();

  const actions = new V4SponsorLedger(":memory:", identity, mixedLimits({
    globalActionsPerWindow: 1,
  }));
  actions.reserve(unbound().input, 2_000_000);
  assert.throws(() => actions.reserve(intent().input, 2_000_001),
    /action rate cap/);
  actions.close();
});

test("unbound budget, sentinel identity, and restart are fail closed", () => {
  const noBudget = new V4SponsorLedger(":memory:", identity, limits());
  assert.throws(() => noBudget.reserve(unbound().input), /no budget/);
  noBudget.close();
  const ledger = new V4SponsorLedger(":memory:", identity, mixedLimits());
  assert.throws(() => ledger.reserve(intent({
    campaign: V4_UNBOUND_CAMPAIGN }).input), /cannot use unbound budget/);
  const f = unbound();
  for (const change of [
    { referrer: randomAddress() }, { ownerVolumeAddress: randomAddress() },
    { epochIndex: 1n }, { ownerRentLamports: 1n,
      firstOwnerInEpoch: true },
  ]) {
    assert.throws(() => ledger.reserve({ ...f.input, ...change }, 1_000_000),
      /unbound reservation identity or rent/);
  }
  const admission = ledger.reserve(f.input, 1_000_000);
  assert.equal(ledger.snapshot(1_000_000).campaignPermanentLamports[
    V4_UNBOUND_CAMPAIGN], 10n);
  assert.throws(() => ledger.reserve(unbound().input, 1_000_001),
    /permanent spend/);
  assert.throws(() => ledger.reserve({ ...f.input,
    message: transaction().serializeMessage() }, 1_000_001),
    /intent bytes changed/);
  assert.equal(admission.status, "reserved_unsigned");
  ledger.close();

  const dir = mkdtempSync(join(tmpdir(), "v4-unbound-restart-"));
  const path = join(dir, "journal.sqlite");
  try {
    let persisted = new V4SponsorLedger(path, identity, mixedLimits());
    persisted.reserve(unbound().input, 1_000_000);
    persisted.close();
    persisted = new V4SponsorLedger(path, identity, mixedLimits());
    assert.match(persisted.haltReason() ?? "", /restart/);
    assert.throws(() => persisted.reserve(intent().input, 1_000_001),
      /unavailable/);
    persisted.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("referral-only rent close cannot charge an unbound placement", () => {
  const ledger = new V4SponsorLedger(":memory:", identity, mixedLimits());
  try {
    const f = unbound();
    const placed = signed(ledger, f);
    success(ledger, placed.key, placed.signatureHex, 0n);
    assert.throws(() => signedClose(ledger, placed.key,
      f.input.playBetAddress), /not bound to an outstanding placed bet/);
  } finally { ledger.close(); }
});

test("unique owners and action windows constrain Sybil cohorts", () => {
  const referrer = randomAddress();
  const ledger = new V4SponsorLedger(":memory:", identity, limits({
    uniqueOwnersPerEpoch: 2, uniqueOwnersPerReferrerEpoch: 1,
  }));
  ledger.reserve(intent({ referrer }).input, 3_000_000);
  assert.throws(() => ledger.reserve(intent({ referrer }).input, 3_000_001), /unique-owner cap/);
  ledger.reserve(intent({ referrer: randomAddress() }).input, 3_000_002);
  assert.throws(() => ledger.reserve(intent({ referrer: randomAddress() }).input, 3_000_003),
    /unique-owner cap/);
  ledger.close();

  const rate = new V4SponsorLedger(":memory:", identity, limits({
    ownerActionsPerWindow: 1,
  }));
  const owner = randomAddress();
  rate.reserve(intent({ owner }).input, 4_000_000);
  assert.throws(() => rate.reserve(intent({ owner, firstOwnerInEpoch: false,
    ownerRentLamports: 0n }).input, 4_000_001), /action rate cap/);
  rate.reserve(intent({ owner, firstOwnerInEpoch: false,
    ownerRentLamports: 0n }).input, 4_060_000);
  rate.close();

  const sharedReferrer = randomAddress();
  const referrerRate = new V4SponsorLedger(":memory:", identity, limits({
    referrerActionsPerWindow: 1,
  }));
  referrerRate.reserve(intent({ referrer: sharedReferrer }).input, 4_100_000);
  assert.throws(() => referrerRate.reserve(intent({ referrer: sharedReferrer }).input, 4_100_001),
    /action rate cap/);
  referrerRate.close();

  const globalRate = new V4SponsorLedger(":memory:", identity, limits({
    globalActionsPerWindow: 1,
  }));
  globalRate.reserve(intent().input, 4_200_000);
  assert.throws(() => globalRate.reserve(intent().input, 4_200_001), /action rate cap/);
  globalRate.close();
});

test("two connections serialize distinct admissions and reject changed intent bytes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "v4-sponsor-"));
  const path = join(dir, "journal.sqlite");
  try {
    const a = new V4SponsorLedger(path, identity, limits({
      outstandingPlayBetRentLamports: 200n,
    }));
    const b = new V4SponsorLedger(path, identity, limits({
      outstandingPlayBetRentLamports: 200n,
    }));
    const one = intent(), two = intent();
    const results = await Promise.allSettled([
      Promise.resolve().then(() => a.reserve(one.input, 5_000_000)),
      Promise.resolve().then(() => b.reserve(two.input, 5_000_000)),
    ]);
    assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
    assert.equal(a.snapshot(5_000_000).outstandingPlayBetRentLamports, 200n);
    const admitted = results[0]?.status === "fulfilled" ? one : two;
    const duplicate = a.reserve(admitted.input, 5_000_001);
    assert.equal(duplicate.status, "reserved_unsigned");
    assert.throws(() => a.reserve({ ...admitted.input, observedSlot: 451n }, 5_000_002),
      /quote or account binding changed/);
    assert.throws(() => a.reserve({ ...admitted.input, message: transaction().serializeMessage() }, 5_000_002),
      /intent bytes changed/);
    a.close(); b.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("signed bytes survive restart, exact retry is immutable, and pending intent halts admission", () => {
  const dir = mkdtempSync(join(tmpdir(), "v4-sponsor-"));
  const path = join(dir, "journal.sqlite");
  try {
    let ledger = new V4SponsorLedger(path, identity, limits());
    const f = intent();
    const result = signed(ledger, f);
    assert.deepEqual(ledger.exactRetry(result.key, f.input.message, SIGNING_CONTEXT).signedTransaction, result.signedBytes);
    assert.throws(() => ledger.reserve(f.input, 1_000_002), /requires exactRetry/);
    assert.throws(() => ledger.exactRetry(result.key, transaction().serializeMessage(), SIGNING_CONTEXT),
      /retry message/);
    ledger.close();
    ledger = new V4SponsorLedger(path, identity, limits());
    assert.match(ledger.haltReason() ?? "", /restart/);
    assert.deepEqual(ledger.exactRetry(result.key, f.input.message, SIGNING_CONTEXT).signedTransaction, result.signedBytes);
    assert.throws(() => ledger.reserve(f.input, 1_000_002), /unavailable/);
    assert.throws(() => ledger.reserve(intent().input, 6_000_000), /unavailable/);
    assert.throws(() => ledger.clearHaltAfterReconciliation(), /unfinalized intents/);
    success(ledger, result.key, result.signatureHex);
    ledger.clearHaltAfterReconciliation();
    assert.throws(() => ledger.reserve(f.input, 6_000_001), /already finalized/);
    ledger.reserve(intent().input, 6_000_001);
    ledger.close();
    assert.throws(() => new V4SponsorLedger(path, { ...identity, sponsor: randomAddress() }, limits()),
      /identity or hard limits changed/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("unsigned reservation cannot be signed after restart", () => {
  const dir = mkdtempSync(join(tmpdir(), "v4-sponsor-"));
  const path = join(dir, "journal.sqlite");
  try {
    let ledger = new V4SponsorLedger(path, identity, limits());
    const f = intent();
    const admission = ledger.reserve(f.input, 7_000_000);
    ledger.close();
    ledger = new V4SponsorLedger(path, identity, limits());
    f.tx.sign(sponsor);
    assert.throws(() => ledger.recordSigned(admission.key, f.tx.serialize(), SIGNING_CONTEXT), /not signable/);
    assert.throws(() => ledger.reserve(intent().input, 7_000_001), /unavailable/);
    ledger.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("stale pending intent halts new signing after blockhash expiry or TTL", () => {
  const expired = new V4SponsorLedger(":memory:", identity, limits());
  expired.reserve(intent().input, 7_000_000);
  assert.throws(() => expired.reserve(intent({ observedBlockHeight: 501n,
    lastValidBlockHeight: 700n }).input, 7_000_001), /stale unresolved intent/);
  assert.match(expired.haltReason() ?? "", /stale unresolved/);
  assert.throws(() => expired.reserve(intent().input, 7_000_002), /unavailable/);
  expired.close();

  const aged = new V4SponsorLedger(":memory:", identity, limits());
  const agedIntent = intent();
  aged.reserve(agedIntent.input, 8_000_000);
  assert.throws(() => aged.reserve(agedIntent.input, 8_120_000), /stale unresolved intent/);
  assert.match(aged.haltReason() ?? "", /stale unresolved/);
  aged.close();

  const lateSign = new V4SponsorLedger(":memory:", identity, limits());
  const toSign = intent();
  const reserved = lateSign.reserve(toSign.input, 9_000_000);
  toSign.tx.sign(sponsor);
  assert.throws(() => lateSign.recordSigned(reserved.key, toSign.tx.serialize(),
    { nowMs: 9_120_000, observedBlockHeight: 401n }), /expired before signing/);
  assert.match(lateSign.haltReason() ?? "", /stale unresolved/);
  lateSign.close();

  const lateRetry = new V4SponsorLedger(":memory:", identity, limits());
  const retryIntent = intent();
  const signedRetry = signed(lateRetry, retryIntent);
  assert.throws(() => lateRetry.exactRetry(signedRetry.key, retryIntent.input.message,
    { nowMs: 1_000_002, observedBlockHeight: 501n }), /expired before signing/);
  assert.match(lateRetry.haltReason() ?? "", /stale unresolved/);
  lateRetry.close();
});

test("signed-byte retry rejects a journal signature changed independently of saved bytes", () => {
  const ledger = new V4SponsorLedger(":memory:", identity, limits());
  const f = intent();
  const receipt = signed(ledger, f);
  ledger.db.prepare("UPDATE v4_sponsor_intents SET signature_hex = ? WHERE intent_key = ?")
    .run("d".repeat(128), receipt.key);
  assert.throws(() => ledger.exactRetry(receipt.key, f.input.message, SIGNING_CONTEXT),
    /saved signature or message does not match journal/);
  ledger.close();
});

test("missing journal binding with existing reservations fails closed", () => {
  const dir = mkdtempSync(join(tmpdir(), "v4-sponsor-"));
  const path = join(dir, "journal.sqlite");
  try {
    const ledger = new V4SponsorLedger(path, identity, limits());
    ledger.reserve(intent().input, 7_100_000);
    ledger.close();
    const db = new DatabaseSync(path);
    db.exec("DELETE FROM v4_sponsor_meta");
    db.close();
    assert.throws(() => new V4SponsorLedger(path, identity, limits()),
      /binding is missing/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("journal rejects public WAL directory and symlinked database path", () => {
  const dir = mkdtempSync(join(tmpdir(), "v4-sponsor-private-"));
  try {
    const publicDirectory = join(dir, "public");
    mkdirSync(publicDirectory, { mode: 0o755 });
    chmodSync(publicDirectory, 0o755);
    assert.throws(() => new V4SponsorLedger(join(publicDirectory, "journal.sqlite"),
      identity, limits()), /directory must be owner-only/);
    const path = join(dir, "journal.sqlite");
    new V4SponsorLedger(path, identity, limits()).close();
    const alias = join(dir, "journal-link.sqlite");
    symlinkSync(path, alias);
    assert.throws(() => new V4SponsorLedger(alias, identity, limits()),
      /owner-only regular file/);
    const dangling = join(dir, "dangling-link.sqlite");
    symlinkSync(join(dir, "missing.sqlite"), dangling);
    assert.throws(() => new V4SponsorLedger(dangling, identity, limits()),
      /owner-only regular file/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("non-restart halt cannot be bypassed by exact placement or close retry", () => {
  const ledger = new V4SponsorLedger(":memory:", identity, limits());
  try {
    const f = intent();
    const placed = signed(ledger, f);
    success(ledger, placed.key, placed.signatureHex);
    const close = signedClose(ledger, placed.key, f.input.playBetAddress,
      1_000_002);
    const reason = "provider disagreement requires manual reconciliation";
    ledger.halt(reason);
    assert.throws(() => ledger.exactRetry(placed.key, f.input.message,
      { nowMs: 1_000_004, observedBlockHeight: 402n }),
    /requires manual halt reconciliation/);
    assert.throws(() => ledger.exactCloseRetry(close.admission.key,
      close.tx.serializeMessage(),
      { nowMs: 1_000_004, observedBlockHeight: 402n }),
    /requires manual halt reconciliation/);
    assert.equal(ledger.haltReason(), reason);
    assert.equal(ledger.pendingWalletCommitmentLamports(), 5n);
  } finally { ledger.close(); }
});

test("restart preserves a prior manual halt while signed liability remains", () => {
  const dir = mkdtempSync(join(tmpdir(), "v4-sponsor-"));
  const path = join(dir, "journal.sqlite");
  try {
    let ledger = new V4SponsorLedger(path, identity, limits());
    signed(ledger, intent());
    ledger.halt("provider disagreement requires manual review");
    ledger.close();
    ledger = new V4SponsorLedger(path, identity, limits());
    assert.equal(ledger.haltReason(), "provider disagreement requires manual review");
    assert.throws(() => ledger.clearHaltAfterReconciliation(), /unfinalized intents/);
    ledger.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("finalized failure charges only fee; settlement does not release rent; close must prove refund", () => {
  const ledger = new V4SponsorLedger(":memory:", identity, limits());
  const failed = intent();
  const failReceipt = signed(ledger, failed);
  ledger.recordFinalizedFailure(failReceipt.key, {
    signatureHex: failReceipt.signatureHex, finalizedSlot: 600n,
    sponsorPreLamports: 10_000n, sponsorPostLamports: 9_993n,
    feeLamports: 7n, ownerRentLamports: 0n, playBetRentLamports: 0n,
  });
  assert.equal(ledger.snapshot(1_000_000).dailyPermanentLamports, 7n);
  assert.equal(ledger.snapshot(1_000_000).outstandingPlayBetRentLamports, 0n);

  const won = intent();
  const winReceipt = signed(ledger, won);
  success(ledger, winReceipt.key, winReceipt.signatureHex);
  assert.equal(ledger.snapshot(1_000_000).outstandingPlayBetRentLamports, 200n);
  const closeAttempt = signedClose(ledger, winReceipt.key, won.input.playBetAddress);
  const close = {
    closeSignatureHex: closeAttempt.signed.signatureHex!, finalizedSlot: 216_601n,
    retentionSlot: 216_600n, terminal: true,
    rentPayer: identity.sponsor, playBetAddress: won.input.playBetAddress,
    sponsorPreLamports: 10_000n, sponsorPostLamports: 10_195n,
    closeFeeLamports: 5n, rentReturnedLamports: 200n,
  };
  assert.throws(() => ledger.recordFinalizedClose(closeAttempt.admission.key, {
    ...close, finalizedSlot: 216_599n }), /incomplete/);
  assert.throws(() => ledger.recordFinalizedClose(closeAttempt.admission.key, {
    ...close, rentPayer: randomAddress() }), /incomplete/);
  assert.throws(() => ledger.recordFinalizedClose(closeAttempt.admission.key, {
    ...close, sponsorPostLamports: 10_194n }), /incomplete/);
  assert.equal(ledger.snapshot(1_000_000).outstandingPlayBetRentLamports, 200n);
  ledger.recordFinalizedClose(closeAttempt.admission.key, close);
  assert.equal(ledger.snapshot(1_000_000).outstandingPlayBetRentLamports, 0n);
  assert.equal(ledger.snapshot().campaignPermanentLamports.A, 120n,
    "verified close fee is a permanent sponsor expense");
  ledger.close();
});

test("float cap is reusable only after exact finalized PlayBet close", () => {
  const ledger = new V4SponsorLedger(":memory:", identity, limits({
    outstandingPlayBetRentLamports: 200n,
  }));
  const first = intent();
  const placed = signed(ledger, first);
  success(ledger, placed.key, placed.signatureHex);
  const next = intent();
  assert.throws(() => ledger.reserve(next.input, 1_000_001), /outstanding rent cap/);
  const closeAttempt = signedClose(ledger, placed.key, first.input.playBetAddress);
  ledger.recordFinalizedClose(closeAttempt.admission.key, {
    closeSignatureHex: closeAttempt.signed.signatureHex!, finalizedSlot: 216_601n,
    retentionSlot: 216_600n, terminal: true, rentPayer: identity.sponsor,
    playBetAddress: first.input.playBetAddress,
    sponsorPreLamports: 10_000n, sponsorPostLamports: 10_195n,
    closeFeeLamports: 5n, rentReturnedLamports: 200n,
  }, 1_000_002);
  ledger.reserve(next.input, 1_000_003);
  assert.equal(ledger.snapshot(1_000_003).outstandingPlayBetRentLamports, 200n);
  ledger.close();
});

test("mutating a signed transaction or configuration cannot expand an admission", () => {
  const mutableLimits = limits();
  const ledger = new V4SponsorLedger(":memory:", identity, mutableLimits);
  mutableLimits.outstandingPlayBetRentLamports = 9_000_000n;
  mutableLimits.campaigns.A!.permanentLamports = 9_000_000n;
  const f = intent();
  const reserved = ledger.reserve(f.input, 1_000_000);
  f.tx.sign(sponsor);
  const altered = Buffer.from(f.tx.serialize());
  altered[2] = altered[2]! ^ 1;
  assert.throws(() => ledger.recordSigned(reserved.key, altered, SIGNING_CONTEXT), /signatures do not verify/);
  assert.equal(ledger.snapshot(1_000_000).pendingIntentCount, 1);
  ledger.recordSigned(reserved.key, f.tx.serialize(), SIGNING_CONTEXT);
  assert.equal(ledger.limits.outstandingPlayBetRentLamports, 1_000n);
  assert.equal(ledger.limits.campaigns.A!.permanentLamports, 600n);
  ledger.close();
});

test("conflicting finalized cost halts future sponsorship", () => {
  const ledger = new V4SponsorLedger(":memory:", identity, limits());
  const f = intent();
  const receipt = signed(ledger, f);
  assert.throws(() => ledger.recordFinalizedSuccess(receipt.key, {
    signatureHex: receipt.signatureHex, finalizedSlot: 600n,
    sponsorPreLamports: 10_000n, sponsorPostLamports: 9_000n,
    feeLamports: 8n, ownerRentLamports: 100n, playBetRentLamports: 200n,
  }), /cost mismatch/);
  assert.match(ledger.haltReason() ?? "", /disagrees/);
  assert.throws(() => ledger.reserve(intent().input, 8_000_000), /unavailable/);
  ledger.close();
});

test("finalized pre-signing floor is all-or-none, canonical, and immutable", () => {
  const ledger = new V4SponsorLedger(":memory:", identity, limits());
  const f = intent();
  assert.throws(() => ledger.reserve({ ...f.input, finalizedFloorSlot: 390n }, 1_000_000),
    /must have slot, height, and blockhash/);
  assert.throws(() => ledger.reserve({ ...f.input, finalizedFloorSlot: 390n,
    finalizedFloorBlockHeight: 390n, finalizedFloorBlockhash: "not-a-blockhash" }, 1_000_000),
    /floor blockhash/);
  assert.throws(() => ledger.reserve({ ...f.input, finalizedFloorSlot: 450n,
    finalizedFloorBlockHeight: 390n, finalizedFloorBlockhash: randomAddress() }, 1_000_000),
    /must precede/);
  const floor = { finalizedFloorSlot: 390n, finalizedFloorBlockHeight: 390n,
    finalizedFloorBlockhash: randomAddress() };
  const placed = ledger.reserve({ ...f.input, ...floor }, 1_000_000);
  const row = ledger.db.prepare(`SELECT finalized_floor_slot, finalized_floor_block_height,
    finalized_floor_blockhash FROM v4_sponsor_intents WHERE intent_key = ?`)
    .get(placed.key) as Record<string, string>;
  assert.deepEqual({ ...row }, { finalized_floor_slot: "390",
    finalized_floor_block_height: "390",
    finalized_floor_blockhash: floor.finalizedFloorBlockhash });
  assert.throws(() => ledger.reserve(f.input, 1_000_001), /quote or account binding changed/);
  assert.throws(() => ledger.reserve({ ...f.input, ...floor,
    finalizedFloorBlockhash: randomAddress() }, 1_000_001), /quote or account binding changed/);
  assert.equal(ledger.snapshot(1_000_001).pendingIntentCount, 1);
  ledger.close();
});

test("legacy journal migration preserves NULL floor and cannot attach a later checkpoint", () => {
  const dir = mkdtempSync(join(tmpdir(), "v4-sponsor-legacy-"));
  const path = join(dir, "journal.sqlite");
  try {
    let ledger = new V4SponsorLedger(path, identity, limits());
    const f = intent();
    const placed = ledger.reserve(f.input, 1_000_000);
    ledger.close();
    const old = new DatabaseSync(path);
    for (const column of ["finalized_floor_slot", "finalized_floor_block_height",
      "finalized_floor_blockhash", "absence_digest", "absence_terminal_slot",
      "absence_terminal_block_height", "route_kind"]) {
      old.exec(`ALTER TABLE v4_sponsor_intents DROP COLUMN ${column}`);
    }
    old.close();
    ledger = new V4SponsorLedger(path, identity, limits());
    const migrated = ledger.db.prepare(`SELECT route_kind, finalized_floor_slot,
      finalized_floor_block_height, finalized_floor_blockhash
      FROM v4_sponsor_intents WHERE intent_key = ?`).get(placed.key) as Record<string, string | null>;
    assert.deepEqual({ ...migrated }, { route_kind: "referral", finalized_floor_slot: null,
      finalized_floor_block_height: null, finalized_floor_blockhash: null });
    assert.throws(() => ledger.reserve({ ...f.input, finalizedFloorSlot: 390n,
      finalizedFloorBlockHeight: 390n, finalizedFloorBlockhash: randomAddress() }, 1_000_001),
    /quote or account binding changed/);
    assert.equal(ledger.snapshot(1_000_001).outstandingPlayBetRentLamports, 200n);
    ledger.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a transcript-free proven absence cannot survive restart", () => {
  const dir = mkdtempSync(join(tmpdir(), "v4-sponsor-absence-"));
  const path = join(dir, "journal.sqlite");
  try {
    let ledger = new V4SponsorLedger(path, identity, limits({
      outstandingPlayBetRentLamports: 200n,
      ownerActionsPerWindow: 1,
      uniqueOwnersPerReferrerEpoch: 1,
    }));
    const f = intent();
    const placed = ledger.reserve(f.input, 1_000_000);
    assert.throws(() => ledger.reserve(intent().input, 1_000_001), /outstanding rent cap/);
    // The archive verifier owns this atomic transition; this test injects its
    // terminal row to exercise the journal's durable accounting contract.
    ledger.db.prepare(`UPDATE v4_sponsor_intents SET status='proven_absent',
      actual_owner_rent='0', actual_bet_rent='0', actual_fee='0',
      absence_digest=?, absence_terminal_slot='550',
      absence_terminal_block_height='501' WHERE intent_key=?`)
      .run("f".repeat(64), placed.key);
    assert.equal(ledger.snapshot(1_000_002).dailyPermanentLamports, 0n);
    assert.equal(ledger.snapshot(1_000_002).outstandingPlayBetRentLamports, 0n);
    assert.equal(ledger.pendingWalletCommitmentLamports(), 0n);
    assert.equal(ledger.snapshot(1_000_002).pendingIntentCount, 0);
    ledger.close();
    assert.throws(() => new V4SponsorLedger(path, identity, limits({
      outstandingPlayBetRentLamports: 200n,
      ownerActionsPerWindow: 1,
      uniqueOwnersPerReferrerEpoch: 1,
    })), /absence transcript cardinality differs/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("corrupt floor and absence terminal fields never reduce journal liabilities", () => {
  const ledger = new V4SponsorLedger(":memory:", identity, limits());
  const f = intent();
  const placed = ledger.reserve(f.input, 1_000_000);
  ledger.db.prepare("UPDATE v4_sponsor_intents SET finalized_floor_slot='390' WHERE intent_key=?")
    .run(placed.key);
  assert.throws(() => ledger.snapshot(1_000_000), /finalized floor journal row is corrupt/);
  ledger.db.prepare("UPDATE v4_sponsor_intents SET finalized_floor_slot=NULL WHERE intent_key=?")
    .run(placed.key);
  ledger.db.prepare(`UPDATE v4_sponsor_intents SET status='proven_absent',
    actual_owner_rent='0', actual_bet_rent='0', actual_fee='0',
    absence_digest=?, absence_terminal_slot='550',
    absence_terminal_block_height='500' WHERE intent_key=?`)
    .run("f".repeat(64), placed.key);
  assert.throws(() => ledger.snapshot(1_000_000), /proven-absence journal row is corrupt/);
  ledger.db.prepare("UPDATE v4_sponsor_intents SET absence_terminal_block_height='501', actual_fee='1' WHERE intent_key=?")
    .run(placed.key);
  assert.throws(() => ledger.snapshot(1_000_000), /proven-absence journal row is corrupt/);
  ledger.close();
});

test("signed proven absence without a transcript blocks startup", () => {
  const dir = mkdtempSync(join(tmpdir(), "v4-sponsor-signed-absence-"));
  const path = join(dir, "journal.sqlite");
  try {
    let ledger = new V4SponsorLedger(path, identity, limits());
    const f = intent();
    const placed = signed(ledger, f);
    ledger.db.prepare(`UPDATE v4_sponsor_intents SET status='proven_absent',
      actual_owner_rent='0', actual_bet_rent='0', actual_fee='0',
      absence_digest=?, absence_terminal_slot='550',
      absence_terminal_block_height='501' WHERE intent_key=?`)
      .run("f".repeat(64), placed.key);
    assert.equal(ledger.snapshot(1_000_002).pendingIntentCount, 0);
    ledger.close();
    assert.throws(() => new V4SponsorLedger(path, identity, limits()),
      /absence transcript cardinality differs/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("orphaned absence transcript tables block startup", () => {
  const dir = mkdtempSync(join(tmpdir(), "v4-sponsor-orphaned-proof-"));
  const path = join(dir, "journal.sqlite");
  try {
    const ledger = new V4SponsorLedger(path, identity, limits());
    ledger.db.exec(`CREATE TABLE v4_sponsor_absence_transcripts (
      intent_key TEXT PRIMARY KEY);
      CREATE TABLE v4_sponsor_absence_transcript_blocks (
        intent_key TEXT NOT NULL);`);
    ledger.db.prepare("INSERT INTO v4_sponsor_absence_transcripts(intent_key) VALUES (?)")
      .run("orphan");
    ledger.close();
    assert.throws(() => new V4SponsorLedger(path, identity, limits()),
      /absence transcript cardinality differs/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
