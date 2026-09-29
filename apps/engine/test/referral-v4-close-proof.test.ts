import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Keypair, PublicKey, SystemProgram, Transaction } from "@solana/web3.js";
import { V4SponsorLedger, V4_UNBOUND_CAMPAIGN, type V4SponsorLedgerIdentity,
  type V4SponsorLedgerLimits } from "../src/referral-v4-sponsor-ledger.ts";
import { reconcileV4SponsorClose, reserveVerifiedV4CloseFee,
  type V4CloseRpc } from "../src/referral-v4-close-proof.ts";
import { reviewExactV4CloseRetryV1, sendPersistedV4SponsorCloseV1,
  type V4CloseRetryRpc }
  from "../src/referral-v4-close-retry.ts";
import { base58 } from "../src/referral-v4-sponsor-absence.ts";
import { signReservedV4CloseWithLocalKey }
  from "../src/referral-v4-sponsor-local-signer.ts";
import { V4SponsorWorkerLock }
  from "../src/referral-v4-sponsor-worker-lock.ts";
import { proveV4SponsorCloseAbsent }
  from "../src/referral-v4-sponsor-close-absence.ts";
import { assertClaimedV4CashoutTicket }
  from "../src/referral-v4-cashout-ticket.ts";
import { reconcileV4SponsorCashout }
  from "../src/referral-v4-cashout-proof.ts";
import { sendPersistedV4Cashout, type V4CashoutRetryRpc }
  from "../src/referral-v4-cashout-retry.ts";

const random = () => Keypair.generate().publicKey.toBase58();
const sponsor = Keypair.generate();
const program = new PublicKey(random());
const round = new PublicKey(random());
const owner = new PublicKey(random());
const wrongPayer = new PublicKey(random());
const bet = PublicKey.findProgramAddressSync(
  [Buffer.from("play_bet_v4"), round.toBuffer(), owner.toBuffer()], program);
const unboundBet = PublicKey.findProgramAddressSync(
  [Buffer.from("play_bet"), round.toBuffer(), owner.toBuffer()], program);
const loader = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
const programDataAddress = PublicKey.findProgramAddressSync([program.toBuffer()], loader)[0];
const programData = Buffer.alloc(46);
programData.writeUInt32LE(3, 0); programData.writeBigUInt64LE(100n, 4);
programData[12] = 0; programData[45] = 1;
const programAccount = Buffer.alloc(36);
programAccount.writeUInt32LE(2, 0);
programDataAddress.toBuffer().copy(programAccount, 4);
const hash = (value: Uint8Array) => createHash("sha256").update(value).digest("hex");
const identity: V4SponsorLedgerIdentity = {
  genesisHash: random(), programId: program.toBase58(),
  programDataSha256: hash(programData), sponsor: sponsor.publicKey.toBase58(),
};
const limits: V4SponsorLedgerLimits = {
  rollingDayPermanentLamports: 1_000n,
  outstandingPlayBetRentLamports: 1_000n,
  minimumWalletReserveLamports: 100n,
  uniqueOwnersPerEpoch: 3, uniqueOwnersPerReferrerEpoch: 3,
  ownerActionsPerWindow: 5, referrerActionsPerWindow: 5,
  globalActionsPerWindow: 10, actionWindowMs: 60_000,
  campaigns: { [random()]: { permanentLamports: 1_000n } },
};
const campaign = Object.keys(limits.campaigns)[0]!;
const system = SystemProgram.programId;
const account = (data: Buffer, ownerKey: PublicKey, lamports: number, executable = false) =>
  ({ data, owner: ownerKey, lamports, executable, rentEpoch: 0 });
const betData = Buffer.alloc(298);
createHash("sha256").update("account:PlayBetV4").digest().subarray(0, 8).copy(betData, 0);
round.toBuffer().copy(betData, 8); owner.toBuffer().copy(betData, 40);
sponsor.publicKey.toBuffer().copy(betData, 104);
betData.writeBigUInt64LE(600n, 288); betData[296] = 1; betData[297] = bet[1];
const beforeAccounts = [account(programAccount, loader, 1, true),
  account(programData, loader, 1), account(betData, program, 200),
  account(Buffer.alloc(0), system, 10_000)];
const unboundBetData = Buffer.alloc(186);
createHash("sha256").update("account:PlayBet").digest().subarray(0, 8)
  .copy(unboundBetData, 0);
round.toBuffer().copy(unboundBetData, 8);
owner.toBuffer().copy(unboundBetData, 40);
sponsor.publicKey.toBuffer().copy(unboundBetData, 104);
unboundBetData.writeBigUInt64LE(600n, 176);
unboundBetData[184] = 1;
unboundBetData[185] = unboundBet[1];

function makeFixture(path = ":memory:", policy = limits,
  routeKind: "referral" | "unbound" = "referral") {
  const ledger = new V4SponsorLedger(path, identity, policy);
  const playBet = routeKind === "unbound" ? unboundBet[0] : bet[0];
  const placementTx = new Transaction({ feePayer: sponsor.publicKey, recentBlockhash: random() });
  placementTx.add(SystemProgram.transfer({ fromPubkey: sponsor.publicKey,
    toPubkey: new PublicKey(random()), lamports: 1 }));
  const placed = ledger.reserve({ routeKind,
    campaign: routeKind === "unbound" ? V4_UNBOUND_CAMPAIGN : campaign,
    round: round.toBase58(), owner: owner.toBase58(),
    referrer: routeKind === "unbound" ? owner.toBase58() : random(),
    epochIndex: routeKind === "unbound" ? 0n : 1n,
    playBetAddress: playBet.toBase58(),
    ownerVolumeAddress: routeKind === "unbound" ? playBet.toBase58() : random(),
    message: placementTx.serializeMessage(),
    lastValidBlockHeight: 500n, firstOwnerInEpoch: routeKind === "referral",
    ownerRentLamports: routeKind === "unbound" ? 0n : 100n,
    playBetRentLamports: 200n, maximumFeeLamports: 10n,
    observedSponsorBalanceLamports: 10_000n, observedSlot: 450n,
    observedBlockHeight: 400n }, 1_000_000);
  placementTx.sign(sponsor);
  const signed = ledger.recordSigned(placed.key, placementTx.serialize(),
    { nowMs: 1_000_001, observedBlockHeight: 401n });
  ledger.recordFinalizedSuccess(placed.key, { signatureHex: signed.signatureHex!,
    finalizedSlot: 600n, sponsorPreLamports: 10_000n,
    sponsorPostLamports: routeKind === "unbound" ? 9_792n : 9_692n,
    feeLamports: 8n,
    ownerRentLamports: routeKind === "unbound" ? 0n : 100n,
    playBetRentLamports: 200n });
  const closeTx = new Transaction({ feePayer: sponsor.publicKey, recentBlockhash: random() });
  closeTx.add({ programId: program,
    data: createHash("sha256").update(routeKind === "unbound"
      ? "global:close_play_bet" : "global:close_referral_play_bet_v4")
      .digest().subarray(0, 8),
    keys: [{ pubkey: playBet, isSigner: false, isWritable: true },
      { pubkey: sponsor.publicKey, isSigner: true, isWritable: true }] });
  return { ledger, placed, closeTx };
}

function cashoutTransaction(routeKind: "referral" | "unbound" = "referral") {
  const delegate = Keypair.generate();
  const session = PublicKey.findProgramAddressSync([
    Buffer.from("play_session"), owner.toBuffer(),
  ], program)[0];
  const tx = new Transaction({ feePayer: sponsor.publicKey,
    recentBlockhash: random() });
  tx.add({ programId: program,
    data: createHash("sha256").update(routeKind === "unbound"
      ? "global:request_play_cashout" : "global:request_referral_play_cashout_v4")
      .digest().subarray(0, 8),
    keys: [
      { pubkey: round, isSigner: false, isWritable: false },
      { pubkey: routeKind === "unbound" ? unboundBet[0] : bet[0],
        isSigner: false, isWritable: true },
      { pubkey: session, isSigner: false, isWritable: false },
      { pubkey: delegate.publicKey, isSigner: true, isWritable: false },
      { pubkey: sponsor.publicKey, isSigner: true, isWritable: true },
    ] });
  tx.partialSign(delegate);
  return tx;
}

function cashoutFeeIntent(placementKey: string, tx = cashoutTransaction()) {
  return { placementKey,
    delegateSignedTransaction: tx.serialize({ requireAllSignatures: false }),
    lastValidBlockHeight: 500n, observedSlot: 700n,
    observedBlockHeight: 450n, observedSponsorBalanceLamports: 10_000n,
    maximumFeeLamports: 10n, finalizedFloorSlot: 650n,
    finalizedFloorBlockHeight: 400n, finalizedFloorBlockhash: random() };
}

function cashoutReceiptRpc(tx: Transaction, endpoint: string,
  options: { fee?: number; missing?: boolean; height?: number;
    failure?: boolean } = {}): V4CashoutRetryRpc {
  const keys = tx.compileMessage().accountKeys;
  const before = keys.map(() => 0); before[0] = 10_000;
  const after = [...before]; after[0] = 10_000 - (options.fee ?? 5);
  const err = options.failure ? { InstructionError: [0, { Custom: 1 }] } : null;
  const signature = base58(tx.signatures[0]!.signature!);
  return {
    rpcEndpoint: endpoint,
    getGenesisHash: async () => identity.genesisHash,
    getTransaction: async () => options.missing ? null : ({
      slot: 701, version: "legacy",
      transaction: { message: tx.compileMessage(),
        signatures: tx.signatures.map((entry) => base58(entry.signature!)) },
      meta: { err, fee: options.fee ?? 5, preBalances: before,
        postBalances: after, loadedAddresses: { writable: [], readonly: [] } },
    }),
    getSignatureStatuses: async () => ({ context: { slot: 701 },
      value: [options.missing ? null :
        { confirmationStatus: "finalized", slot: 701, err }] }),
    getBlockHeight: async () => options.height ?? 450,
    getSlot: async () => 701,
    isBlockhashValid: async () => ({ context: { slot: 701 }, value: true }),
    getAccountInfoAndContext: async (address: PublicKey) => ({
      context: { slot: 701 },
      value: address.equals(program) ? account(programAccount, loader, 1, true) :
        account(programData, loader, 1) }),
    getMultipleAccountsInfoAndContext: async () => ({ context: { slot: 701 },
      value: [account(programAccount, loader, 1, true),
        account(programData, loader, 1)] }),
  } as unknown as V4CashoutRetryRpc;
}

test("cashout fee shares the sponsor budget and preserves delegate bytes", () => {
  const { ledger, placed } = makeFixture();
  try {
    const tx = cashoutTransaction();
    const fee = ledger.reserveCashoutFee(cashoutFeeIntent(placed.key, tx), 1_000_002);
    assert.equal(fee.status, "reserved_unsigned");
    assert.equal(ledger.pendingWalletCommitmentLamports(), 10n);
    assert.equal(ledger.snapshot(1_000_002).campaignPermanentLamports[campaign], 118n);
    assert.deepEqual(ledger.reservedCashoutDelegateTransaction(fee.key),
      tx.serialize({ requireAllSignatures: false }));
    assert.throws(() => ledger.reserveCashoutFee(
      cashoutFeeIntent(placed.key), 1_000_003), /uncertain cashout/);
    const delegateSignature = Buffer.from(tx.signatures[1]!.signature!);
    tx.partialSign(sponsor);
    const signed = ledger.recordSignedCashout(fee.key, tx.serialize(),
      { nowMs: 1_000_003, observedBlockHeight: 451n });
    assert.equal(signed.status, "signed");
    assert.deepEqual(Transaction.from(signed.signedTransaction!).signatures[1]!.signature,
      delegateSignature);
    assert.deepEqual(ledger.exactCashoutRetry(fee.key, tx.serializeMessage(),
      { nowMs: 1_000_004, observedBlockHeight: 452n }).signedTransaction,
      tx.serialize());
    ledger.recordFinalizedCashout(fee.key, { signatureHex: signed.signatureHex!,
      finalizedSlot: 701n, sponsorPreLamports: 10_000n,
      sponsorPostLamports: 9_995n, feeLamports: 5n, success: true }, 1_000_005);
    assert.equal(ledger.pendingWalletCommitmentLamports(), 0n);
    assert.equal(ledger.snapshot(1_000_005).campaignPermanentLamports[campaign], 113n);
    assert.throws(() => ledger.reserveCashoutFee(
      cashoutFeeIntent(placed.key), 1_000_006), /already confirmed/);
  } finally { ledger.close(); }
});

test("unbound cashout journal binds the legacy action and finalized fee", async () => {
  const policy: V4SponsorLedgerLimits = { ...limits,
    campaigns: { ...limits.campaigns,
      [V4_UNBOUND_CAMPAIGN]: { permanentLamports: 1_000n } } };
  const { ledger, placed } = makeFixture(":memory:", policy, "unbound");
  try {
    const tx = cashoutTransaction("unbound");
    const admitted = ledger.reserveCashoutFee(cashoutFeeIntent(placed.key, tx),
      1_000_002);
    assert.match(admitted.key, /request_play_cashout/);
    assert.deepEqual(ledger.reservedCashoutDelegateTransaction(admitted.key),
      tx.serialize({ requireAllSignatures: false }));
    tx.partialSign(sponsor);
    ledger.recordSignedCashout(admitted.key, tx.serialize(),
      { nowMs: 1_000_003, observedBlockHeight: 451n });
    const a = cashoutReceiptRpc(tx, "http://127.0.0.1:8899");
    const b = cashoutReceiptRpc(tx, "http://127.0.0.1:8898");
    const result = await reconcileV4SponsorCashout(ledger, admitted.key,
      a, b, "localnet", 1_000_005);
    assert.equal(result.kind, "finalized_success");
    assert.equal(ledger.snapshot(1_000_005).campaignPermanentLamports[V4_UNBOUND_CAMPAIGN],
      13n);
    assert.equal(ledger.pendingWalletCommitmentLamports(), 0n);
    assert.throws(() => ledger.reserveCashoutFee(cashoutFeeIntent(
      placed.key, cashoutTransaction()), 1_000_006),
    /does not match a finalized sponsored PlayBet/);
  } finally { ledger.close(); }
});

test("signed unbound cashout survives restart as a held exact-byte liability", () => {
  const directory = mkdtempSync(join(tmpdir(), "v4-unbound-cashout-restart-"));
  const path = join(directory, "sponsor.sqlite");
  const policy: V4SponsorLedgerLimits = { ...limits,
    campaigns: { ...limits.campaigns,
      [V4_UNBOUND_CAMPAIGN]: { permanentLamports: 1_000n } } };
  const { ledger, placed } = makeFixture(path, policy, "unbound");
  try {
    const tx = cashoutTransaction("unbound");
    const admitted = ledger.reserveCashoutFee(cashoutFeeIntent(placed.key, tx),
      1_000_002);
    tx.partialSign(sponsor);
    ledger.recordSignedCashout(admitted.key, tx.serialize(),
      { nowMs: 1_000_003, observedBlockHeight: 451n });
    ledger.close();
    const reopened = new V4SponsorLedger(path, identity, policy);
    try {
      assert.match(reopened.haltReason() ?? "", /reconcile on chain/);
      assert.equal(reopened.pendingWalletCommitmentLamports(), 10n);
      assert.equal(reopened.snapshot(1_000_004).pendingIntentCount, 1);
      assert.throws(() => reopened.clearHaltAfterReconciliation(),
        /need reconciliation/);
    } finally { reopened.close(); }
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("cashout admission cannot spend beyond placement's shared campaign cap", () => {
  const policy: V4SponsorLedgerLimits = { ...limits,
    campaigns: { [campaign]: { permanentLamports: 115n } } };
  const { ledger, placed } = makeFixture(":memory:", policy);
  try {
    assert.equal(ledger.snapshot(1_000_002).campaignPermanentLamports[campaign], 108n);
    assert.throws(() => ledger.reserveCashoutFee(
      cashoutFeeIntent(placed.key), 1_000_002), /cashout fee budget reached/);
    assert.equal(ledger.pendingWalletCommitmentLamports(), 0n);
  } finally { ledger.close(); }
});

test("unsigned cashout restarts halted and a fabricated claim is rejected", async () => {
  const directory = mkdtempSync(join(tmpdir(), "v4-cashout-journal-"));
  const path = join(directory, "sponsor.sqlite");
  const { ledger, placed } = makeFixture(path);
  try {
    const admission = ledger.reserveCashoutFee(cashoutFeeIntent(placed.key), 1_000_002);
    assert.equal(ledger.pendingWalletCommitmentLamports(), 10n);
    ledger.close();
    const reopened = new V4SponsorLedger(path, identity, limits);
    try {
      assert.match(reopened.haltReason() ?? "", /reconcile on chain/);
      assert.throws(() => reopened.reservedCashoutDelegateTransaction(admission.key),
        /not signable in this process/);
      assert.throws(() => reopened.clearHaltAfterReconciliation(), /need reconciliation/);
      assert.equal(reopened.pendingWalletCommitmentLamports(), 10n);
      const unreachable = {} as V4CashoutRetryRpc;
      await assert.rejects(reconcileV4SponsorCashout(reopened, admission.key,
        unreachable, unreachable, "localnet"), /requires the serial worker/);
      await assert.rejects(sendPersistedV4Cashout(reopened, admission.key,
        unreachable, unreachable, "localnet",
        { async sendRawTransaction() { throw new Error("unreachable"); } }),
      /requires the serial worker/);
    } finally { reopened.close(); }
    assert.throws(() => assertClaimedV4CashoutTicket({ quote: {} as never,
      delegateSignedBytes: Buffer.from([1]) }), /not produced intact/);
  } finally {
    ledger.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("two finalized cashout receipts release only the actual fee", async () => {
  const { ledger, placed } = makeFixture();
  try {
    const tx = cashoutTransaction();
    const reserved = ledger.reserveCashoutFee(cashoutFeeIntent(placed.key, tx), 1_000_002);
    tx.partialSign(sponsor);
    ledger.recordSignedCashout(reserved.key, tx.serialize(),
      { nowMs: 1_000_003, observedBlockHeight: 451n });
    const result = await reconcileV4SponsorCashout(ledger, reserved.key,
      cashoutReceiptRpc(tx, "http://127.0.0.1:8899"),
      cashoutReceiptRpc(tx, "http://127.0.0.1:8898"), "localnet", 1_000_004);
    assert.equal(result.kind, "finalized_success");
    assert.equal(ledger.pendingWalletCommitmentLamports(), 0n);
    assert.equal(ledger.snapshot(1_000_004).campaignPermanentLamports[campaign], 113n);
  } finally { ledger.close(); }
});

test("matching nonfinal cashout statuses retain exact bytes and fee until both receipts finalize", async (t) => {
  for (const routeKind of ["referral", "unbound"] as const) {
    const policy = { ...limits, campaigns: { ...limits.campaigns,
      [V4_UNBOUND_CAMPAIGN]: { permanentLamports: 1_000n } } };
    const { ledger, placed } = makeFixture(":memory:", policy, routeKind);
    try {
      const tx = cashoutTransaction(routeKind);
      const reserved = ledger.reserveCashoutFee(cashoutFeeIntent(placed.key, tx), 1_000_002);
      tx.partialSign(sponsor);
      ledger.recordSignedCashout(reserved.key, tx.serialize(),
        { nowMs: 1_000_003, observedBlockHeight: 451n });
      const options = { missing: true };
      const a = cashoutReceiptRpc(tx, "http://127.0.0.1:8899", options);
      const b = cashoutReceiptRpc(tx, "http://127.0.0.1:8898", options);
      let confirmationStatus: "processed" | "confirmed" | "finalized" = "processed";
      for (const provider of [a, b]) t.mock.method(provider, "getSignatureStatuses",
        async () => ({ context: { slot: 701 }, value: [{
          confirmationStatus, slot: 701, err: null }] }));
      const snapshot = ledger.snapshot(1_000_004);
      const saved = ledger.db.prepare(`SELECT status,signed_transaction,signature_hex
        FROM v4_sponsor_cashout_intents WHERE cashout_key=?`).get(reserved.key);
      for (const status of ["processed", "confirmed"] as const) {
        confirmationStatus = status;
        const pending = await reconcileV4SponsorCashout(ledger, reserved.key,
          a, b, "localnet", 1_000_004);
        assert.equal(pending.kind, "pending", `${routeKind}: ${status}`);
        assert.equal(ledger.haltReason(), null);
        assert.deepEqual(ledger.snapshot(1_000_004), snapshot);
        assert.deepEqual(ledger.db.prepare(`SELECT status,signed_transaction,signature_hex
          FROM v4_sponsor_cashout_intents WHERE cashout_key=?`).get(reserved.key), saved);
        assert.equal(ledger.pendingWalletCommitmentLamports(), 10n);
      }
      confirmationStatus = "finalized";
      options.missing = false;
      assert.equal((await reconcileV4SponsorCashout(ledger, reserved.key,
        a, b, "localnet", 1_000_004)).kind, "finalized_success");
      assert.equal(ledger.pendingWalletCommitmentLamports(), 0n);
    } finally { ledger.close(); }
  }
});

test("nonfinal cashout conflicts, unavailable finalized receipt, and expiry retain the fee and halt", async (t) => {
  for (const mutation of ["missing", "slot", "old-slot", "context", "finality",
    "error", "finalized", "expired"] as const) {
    const { ledger, placed } = makeFixture();
    try {
      const tx = cashoutTransaction();
      const reserved = ledger.reserveCashoutFee(cashoutFeeIntent(placed.key, tx), 1_000_002);
      tx.partialSign(sponsor);
      ledger.recordSignedCashout(reserved.key, tx.serialize(),
        { nowMs: 1_000_003, observedBlockHeight: 451n });
      const a = cashoutReceiptRpc(tx, "http://127.0.0.1:8899", {
        missing: true, height: mutation === "expired" ? 501 : 450 });
      const b = cashoutReceiptRpc(tx, "http://127.0.0.1:8898", {
        missing: true, height: mutation === "expired" ? 501 : 450 });
      for (const [index, provider] of [a, b].entries()) {
        t.mock.method(provider, "getSignatureStatuses", async () => ({
          context: { slot: mutation === "context" ? 700 : 701 },
          value: [mutation === "missing" && index === 1 ? null : {
            confirmationStatus: mutation === "finalized" ? "finalized" :
              mutation === "finality" && index === 1 ? "processed" : "confirmed",
            slot: mutation === "old-slot" ? 699 :
              mutation === "slot" && index === 1 ? 700 : 701,
            err: mutation === "error" && index === 1
              ? { InstructionError: [0, "InvalidArgument"] } : null,
          }],
        }));
      }
      await assert.rejects(reconcileV4SponsorCashout(ledger, reserved.key,
        a, b, "localnet", 1_000_004), /cashout proof/, mutation);
      assert.equal(ledger.pendingWalletCommitmentLamports(), 10n, mutation);
      assert.match(ledger.haltReason() ?? "", /ambiguous/, mutation);
    } finally { ledger.close(); }
  }
});

test("divergent or pruned cashout receipts halt with fee reserved", async () => {
  for (const kind of ["divergent", "pruned"] as const) {
    const { ledger, placed } = makeFixture();
    try {
      const tx = cashoutTransaction();
      const reserved = ledger.reserveCashoutFee(cashoutFeeIntent(placed.key, tx), 1_000_002);
      tx.partialSign(sponsor);
      ledger.recordSignedCashout(reserved.key, tx.serialize(),
        { nowMs: 1_000_003, observedBlockHeight: 451n });
      const a = cashoutReceiptRpc(tx, "http://127.0.0.1:8899",
        kind === "pruned" ? { missing: true, height: 501 } : {});
      const b = cashoutReceiptRpc(tx, "http://127.0.0.1:8898",
        kind === "pruned" ? { missing: true, height: 501 } : { fee: 6 });
      await assert.rejects(reconcileV4SponsorCashout(ledger, reserved.key,
        a, b, "localnet", 1_000_004), /cashout proof/);
      assert.match(ledger.haltReason() ?? "", /ambiguous/);
      assert.equal(ledger.pendingWalletCommitmentLamports(), 10n);
    } finally { ledger.close(); }
  }
});

test("cashout retry sends only persisted bytes and keeps ambiguous send reserved", async () => {
  const { ledger, placed } = makeFixture();
  try {
    const tx = cashoutTransaction();
    const reserved = ledger.reserveCashoutFee(cashoutFeeIntent(placed.key, tx), 1_000_002);
    tx.partialSign(sponsor);
    ledger.recordSignedCashout(reserved.key, tx.serialize(),
      { nowMs: 1_000_003, observedBlockHeight: 451n });
    const a = cashoutReceiptRpc(tx, "http://127.0.0.1:8899", { missing: true });
    const b = cashoutReceiptRpc(tx, "http://127.0.0.1:8898", { missing: true });
    let sent: Buffer | null = null;
    const result = await sendPersistedV4Cashout(ledger, reserved.key,
      a, b, "localnet", { async sendRawTransaction(bytes) {
        sent = Buffer.from(bytes);
        throw new Error("uncertain network response");
      } }, 1_000_004);
    assert.equal(result.kind, "submission_unknown");
    assert.deepEqual(sent, tx.serialize());
    assert.equal(ledger.pendingWalletCommitmentLamports(), 10n);
    assert.equal(ledger.haltReason(), null);
  } finally { ledger.close(); }
});

test("cashout exact-byte retry reads signed-hash validity after both processed tips", async (t) => {
  const { ledger, placed } = makeFixture();
  try {
    const tx = cashoutTransaction();
    const reserved = ledger.reserveCashoutFee(cashoutFeeIntent(placed.key, tx), 1_000_002);
    tx.partialSign(sponsor);
    ledger.recordSignedCashout(reserved.key, tx.serialize(),
      { nowMs: 1_000_003, observedBlockHeight: 451n });
    const a = cashoutReceiptRpc(tx, "http://127.0.0.1:8899", { missing: true });
    const b = cashoutReceiptRpc(tx, "http://127.0.0.1:8898", { missing: true });
    let tipsRead = 0;
    const minimums: number[] = [];
    for (const provider of [a, b]) {
      t.mock.method(provider, "getSlot", async () => {
        await new Promise<void>((resolve) => setImmediate(resolve));
        tipsRead++;
        return 701;
      });
      t.mock.method(provider, "isBlockhashValid", async (blockhash: string,
        config: { minContextSlot?: number }) => {
        assert.equal(blockhash, tx.recentBlockhash);
        minimums.push(config.minContextSlot ?? 0);
        return { context: { slot: tipsRead === 2 ? 701 : 700 }, value: true };
      });
    }
    let sent: Buffer | undefined;
    const result = await sendPersistedV4Cashout(ledger, reserved.key,
      a, b, "localnet", { async sendRawTransaction(bytes) {
        sent = Buffer.from(bytes);
        throw new Error("uncertain response");
      } }, 1_000_004);
    assert.equal(result.kind, "submission_unknown");
    assert.deepEqual(minimums, [701, 701]);
    assert.deepEqual(sent, tx.serialize());
    assert.equal(ledger.pendingWalletCommitmentLamports(), 10n);
    assert.equal(ledger.haltReason(), null);
  } finally { ledger.close(); }
});

test("cashout exact-byte retry rejects stale validity, expired height, provider skew, and changed code", async (t) => {
  for (const mutation of ["invalid", "stale", "expired", "slot-skew",
    "height-skew", "code"] as const) {
    const { ledger, placed } = makeFixture();
    try {
      const tx = cashoutTransaction();
      const reserved = ledger.reserveCashoutFee(cashoutFeeIntent(placed.key, tx), 1_000_002);
      tx.partialSign(sponsor);
      ledger.recordSignedCashout(reserved.key, tx.serialize(),
        { nowMs: 1_000_003, observedBlockHeight: 451n });
      const a = cashoutReceiptRpc(tx, "http://127.0.0.1:8899", { missing: true });
      const b = cashoutReceiptRpc(tx, "http://127.0.0.1:8898", { missing: true });
      if (mutation === "invalid" || mutation === "stale") {
        t.mock.method(b, "isBlockhashValid", async () => ({
          context: { slot: mutation === "stale" ? 700 : 701 },
          value: mutation !== "invalid" }));
      }
      if (mutation === "expired" || mutation === "height-skew") {
        t.mock.method(b, "getBlockHeight", async (commitment: string) =>
          commitment === "finalized" ? 450 : mutation === "expired" ? 501 : 453);
      }
      if (mutation === "slot-skew") t.mock.method(b, "getSlot", async () => 704);
      if (mutation === "code") {
        const read = b.getAccountInfoAndContext.bind(b);
        t.mock.method(b, "getAccountInfoAndContext", async (...args: Parameters<
          V4CashoutRetryRpc["getAccountInfoAndContext"]>) => {
          const snapshot = await read(...args);
          return args[0].equals(programDataAddress) && snapshot.value
            ? { ...snapshot, value: { ...snapshot.value,
              data: Buffer.from(snapshot.value.data).fill(9, 45) } } : snapshot;
        });
      }
      let sends = 0;
      await assert.rejects(sendPersistedV4Cashout(ledger, reserved.key,
        a, b, "localnet", { async sendRawTransaction() {
          sends++;
          return "unreachable";
        } }, 1_000_004), /exact saved-byte retry unavailable/, mutation);
      assert.equal(sends, 0, mutation);
      assert.equal(ledger.pendingWalletCommitmentLamports(), 10n, mutation);
      assert.match(ledger.haltReason() ?? "", /exact retry evidence is incomplete/, mutation);
      const saved = ledger.db.prepare(`SELECT status,signed_transaction
        FROM v4_sponsor_cashout_intents WHERE cashout_key=?`).get(reserved.key) as {
        status: string; signed_transaction: Uint8Array };
      assert.equal(saved.status, "signed", mutation);
      assert.deepEqual(Buffer.from(saved.signed_transaction), tx.serialize(), mutation);
    } finally { ledger.close(); }
  }
});

function rpc(closeTx: Transaction, outcome: "success" | "failure" = "success",
  mutation: "none" | "early" | "rent_payer" | "receipt_fee" | "post_bet" |
    "program" | "stale_height" = "none",
  endpoint = "http://127.0.0.1:8899",
  routeKind: "referral" | "unbound" = "referral"): V4CloseRpc {
  const changedBet = Buffer.from(routeKind === "unbound" ? unboundBetData : betData);
  if (mutation === "early") changedBet.writeBigUInt64LE(602n,
    routeKind === "unbound" ? 176 : 288);
  if (mutation === "rent_payer") wrongPayer.toBuffer().copy(changedBet, 104);
  const snapshot = [...beforeAccounts];
  snapshot[2] = account(changedBet, program, 200);
  const keys = closeTx.compileMessage().accountKeys;
  const betIndex = keys.findIndex((key) => key.equals(
    routeKind === "unbound" ? unboundBet[0] : bet[0]));
  const pre = keys.map(() => 0); pre[0] = 10_000; pre[betIndex] = 200;
  const post = [...pre];
  post[0] = outcome === "success" ? 10_195 : 9_995;
  post[betIndex] = outcome === "success" ? 0 : 200;
  const base58 = () => {
    const digits = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
    let value = BigInt(`0x${closeTx.signature!.toString("hex")}`), result = "";
    while (value > 0n) { result = digits[Number(value % 58n)] + result; value /= 58n; }
    return result;
  };
  const error = outcome === "success" ? null : { InstructionError: [0, { Custom: 1 }] };
  return {
    rpcEndpoint: endpoint,
    getGenesisHash: async () => identity.genesisHash,
    getSlot: async () => 216_600,
    getBlocks: async () => [216_600],
    getBlock: async () => ({ blockhash: new PublicKey(Buffer.alloc(32, 31)).toBase58(),
      previousBlockhash: new PublicKey(Buffer.alloc(32, 30)).toBase58(),
      parentSlot: 216_599, blockHeight: 399 }),
    getMultipleAccountsInfoAndContext: async (addresses: PublicKey[]) => ({
      context: { slot: 216_601 },
      value: addresses.length === 4 ? snapshot :
        [mutation === "program" ? account(Buffer.from(programAccount).fill(0), loader, 1, true) : snapshot[0],
          snapshot[1], outcome === "success" && mutation !== "post_bet" ? null : snapshot[2]],
    }),
    getLatestBlockhashAndContext: async () => ({ context: { slot: 216_601 },
      value: { blockhash: closeTx.recentBlockhash!, lastValidBlockHeight: 500 } }),
    getFeeForMessage: async () => ({ context: { slot: 216_601 }, value: 5 }),
    getBlockHeight: async () => mutation === "stale_height" ? 380 : 400,
    getTransaction: async () => ({ slot: 216_601, version: "legacy",
      transaction: { message: closeTx.compileMessage(), signatures: [base58()] },
      meta: { err: error, fee: mutation === "receipt_fee" ? 6 : 5,
        preBalances: pre, postBalances: post, loadedAddresses: { writable: [], readonly: [] } },
    }),
    getSignatureStatuses: async () => ({ context: { slot: 216_601 },
      value: [{ confirmationStatus: "finalized", slot: 216_601, err: error }] }),
  } as unknown as V4CloseRpc;
}

function pendingRpc(closeTx: Transaction, endpoint: string,
  options: { valid?: boolean; changedCode?: boolean } = {}): V4CloseRetryRpc {
  const base = rpc(closeTx, "success", "none", endpoint);
  return { ...base,
    getTransaction: async () => null,
    getSignatureStatuses: async () => ({ context: { slot: 216_601 }, value: [null] }),
    getBlockHeight: async () => 400,
    getSlot: async () => 216_601,
    isBlockhashValid: async () => ({ context: { slot: 216_601 },
      value: options.valid !== false }),
    getAccountInfoAndContext: async (address: PublicKey) => ({
      context: { slot: 216_601 },
      value: address.equals(program) ? account(programAccount, loader, 1, true) :
        account(options.changedCode ? Buffer.from(programData).fill(0) : programData,
          loader, 1),
    }),
  } as unknown as V4CloseRetryRpc;
}

test("dual-RPC terminal quote reserves fee; finalized close releases exact rent", async () => {
  const { ledger, placed, closeTx } = makeFixture();
  const a = rpc(closeTx), b = rpc(closeTx, "success", "none", "http://127.0.0.1:8898");
  const admitted = await reserveVerifiedV4CloseFee(ledger, placed.key,
    closeTx.serializeMessage(), a, b, "localnet", 1_000_002);
  assert.equal(ledger.pendingWalletCommitmentLamports(), 5n);
  assert.equal(ledger.snapshot(1_000_002).campaignPermanentLamports[campaign], 113n);
  closeTx.sign(sponsor);
  const signed = ledger.recordSignedClose(admitted.key, closeTx.serialize(),
    { nowMs: 1_000_003, observedBlockHeight: 401n });
  assert.deepEqual(ledger.exactCloseRetry(admitted.key, closeTx.serializeMessage(),
    { nowMs: 1_000_004, observedBlockHeight: 402n }).signedTransaction, closeTx.serialize());
  assert.equal(signed.signatureHex?.length, 128);
  const result = await reconcileV4SponsorClose(ledger, admitted.key, a, b, "localnet", 1_000_005);
  assert.equal(result.kind, "finalized_success");
  assert.equal(ledger.pendingWalletCommitmentLamports(), 0n);
  assert.equal(ledger.snapshot(1_000_005).outstandingPlayBetRentLamports, 0n);
  ledger.close();
});

test("unbound close proves legacy PlayBet rent returns to its recorded sponsor", async () => {
  const policy: V4SponsorLedgerLimits = { ...limits,
    campaigns: { ...limits.campaigns,
      [V4_UNBOUND_CAMPAIGN]: { permanentLamports: 1_000n } } };
  const { ledger, placed, closeTx } = makeFixture(":memory:", policy, "unbound");
  try {
    const a = rpc(closeTx, "success", "none", "http://127.0.0.1:8899", "unbound");
    const b = rpc(closeTx, "success", "none", "http://127.0.0.1:8898", "unbound");
    const admitted = await reserveVerifiedV4CloseFee(ledger, placed.key,
      closeTx.serializeMessage(), a, b, "localnet", 1_000_002);
    assert.match(admitted.key, /close_play_bet/);
    assert.equal(ledger.snapshot(1_000_002).outstandingPlayBetRentLamports, 200n);
    closeTx.sign(sponsor);
    ledger.recordSignedClose(admitted.key, closeTx.serialize(),
      { nowMs: 1_000_003, observedBlockHeight: 401n });
    const result = await reconcileV4SponsorClose(ledger, admitted.key,
      a, b, "localnet", 1_000_005);
    assert.equal(result.kind, "finalized_success");
    assert.equal(ledger.snapshot(1_000_005).outstandingPlayBetRentLamports, 0n);
    assert.equal(ledger.snapshot(1_000_005).campaignPermanentLamports[V4_UNBOUND_CAMPAIGN],
      13n);
  } finally { ledger.close(); }
});

test("unbound close rejects the referral ABI before reserving a fee", async () => {
  const policy: V4SponsorLedgerLimits = { ...limits,
    campaigns: { ...limits.campaigns,
      [V4_UNBOUND_CAMPAIGN]: { permanentLamports: 1_000n } } };
  const { ledger, placed, closeTx } = makeFixture(":memory:", policy, "unbound");
  try {
    closeTx.instructions[0]!.data = createHash("sha256")
      .update("global:close_referral_play_bet_v4").digest().subarray(0, 8);
    const a = rpc(closeTx, "success", "none", "http://127.0.0.1:8899", "unbound");
    const b = rpc(closeTx, "success", "none", "http://127.0.0.1:8898", "unbound");
    await assert.rejects(reserveVerifiedV4CloseFee(ledger, placed.key,
      closeTx.serializeMessage(), a, b, "localnet", 1_000_002),
    /exact reviewed ABI/);
    assert.equal(ledger.pendingWalletCommitmentLamports(), 0n);
  } finally { ledger.close(); }
});

test("failed unbound close charges its fee and retains PlayBet rent", async () => {
  const policy: V4SponsorLedgerLimits = { ...limits,
    campaigns: { ...limits.campaigns,
      [V4_UNBOUND_CAMPAIGN]: { permanentLamports: 1_000n } } };
  const { ledger, placed, closeTx } = makeFixture(":memory:", policy, "unbound");
  try {
    const a = rpc(closeTx, "failure", "none", "http://127.0.0.1:8899", "unbound");
    const b = rpc(closeTx, "failure", "none", "http://127.0.0.1:8898", "unbound");
    const admitted = await reserveVerifiedV4CloseFee(ledger, placed.key,
      closeTx.serializeMessage(), a, b, "localnet", 1_000_002);
    closeTx.sign(sponsor);
    ledger.recordSignedClose(admitted.key, closeTx.serialize(),
      { nowMs: 1_000_003, observedBlockHeight: 401n });
    const result = await reconcileV4SponsorClose(ledger, admitted.key,
      a, b, "localnet", 1_000_005);
    assert.equal(result.kind, "finalized_failure");
    assert.equal(ledger.snapshot(1_000_005).outstandingPlayBetRentLamports, 200n);
    assert.equal(ledger.snapshot(1_000_005).campaignPermanentLamports[V4_UNBOUND_CAMPAIGN],
      13n);
  } finally { ledger.close(); }
});

test("local close signer requires a reserved message, matching key, and held lock", async () => {
  const directory = mkdtempSync(join(tmpdir(), "v4-close-local-signer-"));
  const path = join(directory, "sponsor.sqlite");
  const keyPath = join(directory, "sponsor.json");
  const { ledger, placed, closeTx } = makeFixture(path);
  let worker: V4SponsorWorkerLock | null = null;
  try {
    writeFileSync(keyPath, JSON.stringify([...sponsor.secretKey]),
      { flag: "wx", mode: 0o600 });
    worker = V4SponsorWorkerLock.acquire(path);
    const a = rpc(closeTx);
    const b = rpc(closeTx, "success", "none", "http://127.0.0.1:8898");
    const message = closeTx.serializeMessage();
    const admitted = await reserveVerifiedV4CloseFee(ledger, placed.key,
      message, a, b, "localnet", 1_000_002);
    await worker.runExclusive(path, () => {
      assert.throws(() => signReservedV4CloseWithLocalKey(ledger, worker!,
        admitted, Buffer.from(message).fill(1), keyPath), /not a live reserved message/);
    });
    const wrongKeyPath = join(directory, "wrong.json");
    writeFileSync(wrongKeyPath, JSON.stringify([...Keypair.generate().secretKey]),
      { flag: "wx", mode: 0o600 });
    await worker.runExclusive(path, () => {
      assert.throws(() => signReservedV4CloseWithLocalKey(ledger, worker!,
        admitted, message, wrongKeyPath), /differs from journal sponsor/);
    });
    worker.close();
    assert.throws(() => signReservedV4CloseWithLocalKey(ledger, worker!,
      admitted, message, keyPath), /does not own/);
    worker = V4SponsorWorkerLock.acquire(path);
    assert.throws(() => signReservedV4CloseWithLocalKey(ledger, worker!,
      admitted, message, keyPath), /active exclusive operation/);
    const signed = await worker.runExclusive(path, () =>
      signReservedV4CloseWithLocalKey(ledger, worker!, admitted, message, keyPath));
    assert.ok(Transaction.from(signed).verifySignatures());
    assert.deepEqual(Transaction.from(signed).serializeMessage(), message);
    const persisted = ledger.recordSignedClose(admitted.key, signed,
      { nowMs: 1_000_003, observedBlockHeight: 401n });
    assert.equal(persisted.signatureHex, Transaction.from(signed).signature?.toString("hex"));
    assert.equal(ledger.pendingWalletCommitmentLamports(), 5n);
    let bypassSends = 0;
    await assert.rejects(sendPersistedV4SponsorCloseV1(ledger, admitted.key,
      a as V4CloseRetryRpc, b as V4CloseRetryRpc, "localnet",
      { async sendRawTransaction() { bypassSends++; return "unreachable"; } }),
    /requires the serial worker/);
    await assert.rejects(proveV4SponsorCloseAbsent(ledger, admitted.key,
      a as unknown as Parameters<typeof proveV4SponsorCloseAbsent>[2],
      b as unknown as Parameters<typeof proveV4SponsorCloseAbsent>[3]),
    /requires the serial worker/);
    assert.equal(bypassSends, 0);
    assert.equal(ledger.haltReason(), null);
  } finally {
    worker?.close();
    ledger.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("active placement, close, and cashout absence scans pause exact close retries", async () => {
  const { ledger, placed, closeTx } = makeFixture();
  try {
    const a = rpc(closeTx);
    const b = rpc(closeTx, "success", "none", "http://127.0.0.1:8898");
    const admitted = await reserveVerifiedV4CloseFee(ledger, placed.key,
      closeTx.serializeMessage(), a, b, "localnet", 1_000_002);
    closeTx.sign(sponsor);
    ledger.recordSignedClose(admitted.key, closeTx.serialize(),
      { nowMs: 1_000_003, observedBlockHeight: 401n });
    for (const reason of [
      "V4 sponsor absence proof in progress; pending intent remains held",
      "V4 sponsor close absence proof in progress; pending close held",
      "V4 sponsor cashout absence proof in progress; pending cashout held",
    ]) {
      ledger.halt(reason);
      assert.throws(() => ledger.exactCloseRetry(admitted.key,
        closeTx.serializeMessage(),
        { nowMs: 1_000_004, observedBlockHeight: 402n }),
      /paused during absence proof/);
      assert.equal(ledger.haltReason(), reason);
      assert.equal(ledger.pendingWalletCommitmentLamports(), 5n);
    }
  } finally { ledger.close(); }
});

test("receipt-first close retry returns only persisted bytes while both RPCs pin code", async () => {
  const { ledger, placed, closeTx } = makeFixture();
  try {
    const a = pendingRpc(closeTx, "http://127.0.0.1:8899");
    const b = pendingRpc(closeTx, "http://127.0.0.1:8898");
    const admitted = await reserveVerifiedV4CloseFee(ledger, placed.key,
      closeTx.serializeMessage(), a, b, "localnet", 1_000_002);
    closeTx.sign(sponsor);
    ledger.recordSignedClose(admitted.key, closeTx.serialize(),
      { nowMs: 1_000_003, observedBlockHeight: 401n });
    const retry = await reviewExactV4CloseRetryV1(ledger, admitted.key,
      a, b, "localnet", 1_000_004);
    assert.equal(retry.kind, "exact_retry");
    if (retry.kind === "exact_retry") {
      assert.deepEqual(retry.signedTransaction, closeTx.serialize());
      assert.equal(retry.signatureHex, closeTx.signature?.toString("hex"));
    }
    assert.equal(ledger.pendingWalletCommitmentLamports(), 5n);
  } finally { ledger.close(); }
});

test("close retry holds fee and halts on invalid blockhash or changed ProgramData", async () => {
  for (const options of [{ valid: false }, { changedCode: true }]) {
    const { ledger, placed, closeTx } = makeFixture();
    try {
      const initialA = pendingRpc(closeTx, "http://127.0.0.1:8899");
      const initialB = pendingRpc(closeTx, "http://127.0.0.1:8898");
      const admitted = await reserveVerifiedV4CloseFee(ledger, placed.key,
        closeTx.serializeMessage(), initialA, initialB, "localnet", 1_000_002);
      closeTx.sign(sponsor);
      ledger.recordSignedClose(admitted.key, closeTx.serialize(),
        { nowMs: 1_000_003, observedBlockHeight: 401n });
      const a = pendingRpc(closeTx, "http://127.0.0.1:8899", options);
      const b = pendingRpc(closeTx, "http://127.0.0.1:8898", options);
      await assert.rejects(reviewExactV4CloseRetryV1(ledger, admitted.key,
        a, b, "localnet", 1_000_004), /exact saved-byte retry unavailable/);
      assert.ok(ledger.haltReason());
      assert.equal(ledger.pendingWalletCommitmentLamports(), 5n);
    } finally { ledger.close(); }
  }
});

test("close sender uses only saved bytes and keeps ambiguous transport reserved", async () => {
  const { ledger, placed, closeTx } = makeFixture();
  try {
    const a = pendingRpc(closeTx, "http://127.0.0.1:8899");
    const b = pendingRpc(closeTx, "http://127.0.0.1:8898");
    const admitted = await reserveVerifiedV4CloseFee(ledger, placed.key,
      closeTx.serializeMessage(), a, b, "localnet", 1_000_002);
    closeTx.sign(sponsor);
    const original = closeTx.serialize();
    ledger.recordSignedClose(admitted.key, original,
      { nowMs: 1_000_003, observedBlockHeight: 401n });
    const submitted = await sendPersistedV4SponsorCloseV1(ledger, admitted.key,
      a, b, "localnet", { sendRawTransaction: async (bytes, options) => {
        assert.deepEqual(Buffer.from(bytes), original);
        assert.deepEqual(options, { skipPreflight: false, maxRetries: 0 });
        return base58(closeTx.signature!);
      } }, 1_000_004);
    assert.equal(submitted.kind, "submitted");
    const unknown = await sendPersistedV4SponsorCloseV1(ledger, admitted.key,
      a, b, "localnet", { sendRawTransaction: async () => {
        throw Error("simulated transport timeout");
      } }, 1_000_005);
    assert.equal(unknown.kind, "submission_unknown");
    assert.equal(ledger.pendingWalletCommitmentLamports(), 5n);
    await assert.rejects(sendPersistedV4SponsorCloseV1(ledger, admitted.key,
      a, b, "localnet", { sendRawTransaction: async () => random() }, 1_000_006),
    /transport signature mismatch/);
    assert.ok(ledger.haltReason()?.startsWith("V4 close sender returned"));
    assert.equal(ledger.pendingWalletCommitmentLamports(), 5n);
  } finally { ledger.close(); }
});

test("failed finalized close charges fee while retaining rent and allowing a new attempt", async () => {
  const { ledger, placed, closeTx } = makeFixture();
  const a = rpc(closeTx, "failure");
  const b = rpc(closeTx, "failure", "none", "http://127.0.0.1:8898");
  const first = await reserveVerifiedV4CloseFee(ledger, placed.key,
    closeTx.serializeMessage(), a, b, "localnet", 1_000_002);
  closeTx.sign(sponsor);
  ledger.recordSignedClose(first.key, closeTx.serialize(),
    { nowMs: 1_000_003, observedBlockHeight: 401n });
  assert.equal((await reconcileV4SponsorClose(ledger, first.key, a, b,
    "localnet", 1_000_004)).kind, "finalized_failure");
  assert.equal(ledger.snapshot(1_000_004).outstandingPlayBetRentLamports, 200n);
  assert.equal(ledger.snapshot(1_000_004).campaignPermanentLamports[campaign], 113n);
  closeTx.recentBlockhash = random();
  const retryA = rpc(closeTx), retryB = rpc(closeTx, "success", "none", "http://127.0.0.1:8898");
  const second = await reserveVerifiedV4CloseFee(ledger, placed.key,
    closeTx.serializeMessage(), retryA, retryB, "localnet", 1_000_005);
  assert.equal(second.attempt, 1);
  assert.equal(ledger.snapshot(1_000_005).campaignPermanentLamports[campaign], 118n);
  ledger.close();
});

test("untrusted terminal identity and diverging finalized receipts halt without releasing rent", async () => {
  const bad = makeFixture();
  await assert.rejects(reserveVerifiedV4CloseFee(bad.ledger, bad.placed.key,
    bad.closeTx.serializeMessage(), rpc(bad.closeTx, "success", "rent_payer"),
    rpc(bad.closeTx, "success", "rent_payer", "http://127.0.0.1:8898"),
    "localnet", 1_000_002), /terminal PlayBet/);
  assert.match(bad.ledger.haltReason() ?? "", /close quote/);
  assert.equal(bad.ledger.snapshot().outstandingPlayBetRentLamports, 200n);
  bad.ledger.close();

  const f = makeFixture();
  const a = rpc(f.closeTx), b = rpc(f.closeTx, "success", "none", "http://127.0.0.1:8898");
  const close = await reserveVerifiedV4CloseFee(f.ledger, f.placed.key,
    f.closeTx.serializeMessage(), a, b, "localnet", 1_000_002);
  f.closeTx.sign(sponsor);
  f.ledger.recordSignedClose(close.key, f.closeTx.serialize(),
    { nowMs: 1_000_003, observedBlockHeight: 401n });
  await assert.rejects(reconcileV4SponsorClose(f.ledger, close.key, a,
    rpc(f.closeTx, "success", "receipt_fee", "http://127.0.0.1:8898"),
    "localnet", 1_000_004), /finalized close/);
  assert.match(f.ledger.haltReason() ?? "", /ambiguous/);
  assert.equal(f.ledger.snapshot().outstandingPlayBetRentLamports, 200n);
  assert.equal(f.ledger.pendingWalletCommitmentLamports(), 5n);
  f.ledger.close();
});

test("ordinary pre-retention close denial leaves sponsorship usable", async () => {
  const f = makeFixture();
  await assert.rejects(reserveVerifiedV4CloseFee(f.ledger, f.placed.key,
    f.closeTx.serializeMessage(), rpc(f.closeTx, "success", "early"),
    rpc(f.closeTx, "success", "early", "http://127.0.0.1:8898"),
    "localnet", 1_000_002), /before retention deadline/);
  assert.equal(f.ledger.haltReason(), null);
  assert.equal(f.ledger.pendingWalletCommitmentLamports(), 0n);
  const close = await reserveVerifiedV4CloseFee(f.ledger, f.placed.key,
    f.closeTx.serializeMessage(), rpc(f.closeTx),
    rpc(f.closeTx, "success", "none", "http://127.0.0.1:8898"),
    "localnet", 1_000_003);
  assert.equal(close.attempt, 0);
  f.ledger.close();
});

test("a finalized blockhash advancing before the close quote can be retried", async () => {
  const f = makeFixture();
  const advanced = {
    ...rpc(f.closeTx),
    getLatestBlockhashAndContext: async () => ({ context: { slot: 216_601 },
      value: { blockhash: random(), lastValidBlockHeight: 500 } }),
  } as V4CloseRpc;
  await assert.rejects(reserveVerifiedV4CloseFee(f.ledger, f.placed.key,
    f.closeTx.serializeMessage(), advanced,
    { ...advanced, rpcEndpoint: "http://127.0.0.1:8898" },
    "localnet", 1_000_002), /blockhash advanced/);
  assert.equal(f.ledger.haltReason(), null);
  assert.equal(f.ledger.pendingWalletCommitmentLamports(), 0n);
  f.ledger.close();
});

test("a stale second RPC block height cannot approve a close fee quote", async () => {
  const f = makeFixture();
  await assert.rejects(reserveVerifiedV4CloseFee(f.ledger, f.placed.key,
    f.closeTx.serializeMessage(), rpc(f.closeTx),
    rpc(f.closeTx, "success", "stale_height", "http://127.0.0.1:8898"),
    "localnet", 1_000_002), /validity window/);
  assert.match(f.ledger.haltReason() ?? "", /providers disagreed/);
  assert.equal(f.ledger.pendingWalletCommitmentLamports(), 0n);
  f.ledger.close();
});

test("pending close survives restart, holds cap, and cannot be re-signed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "v4-close-"));
  const path = join(dir, "journal.sqlite");
  try {
    const f = makeFixture(path);
    const close = await reserveVerifiedV4CloseFee(f.ledger, f.placed.key,
      f.closeTx.serializeMessage(), rpc(f.closeTx),
      rpc(f.closeTx, "success", "none", "http://127.0.0.1:8898"),
      "localnet", 1_000_002);
    f.ledger.close();
    const restarted = new V4SponsorLedger(path, identity, limits);
    assert.match(restarted.haltReason() ?? "", /restart/);
    assert.equal(restarted.pendingWalletCommitmentLamports(), 5n);
    assert.throws(() => restarted.clearHaltAfterReconciliation(), /unfinalized/);
    f.closeTx.sign(sponsor);
    assert.throws(() => restarted.recordSignedClose(close.key, f.closeTx.serialize(),
      { nowMs: 1_000_003, observedBlockHeight: 401n }), /not signable/);
    restarted.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
