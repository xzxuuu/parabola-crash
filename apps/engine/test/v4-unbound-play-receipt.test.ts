import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { Keypair, PublicKey, SystemProgram, Transaction,
  TransactionInstruction, type AccountInfo,
  type VersionedTransactionResponse } from "@solana/web3.js";
import { V4SponsorLedger, V4_UNBOUND_CAMPAIGN }
  from "../src/referral-v4-sponsor-ledger.ts";
import { reconcileV4SponsorPlacement, type V4SponsorReceiptRpc }
  from "../src/referral-v4-sponsor-receipt.ts";
import { reviewExactV4SponsorRetryV1,
  type V4SponsorLifecycleRpcs }
  from "../src/referral-v4-sponsor-lifecycle.ts";

const hash = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");
const address = () => Keypair.generate().publicKey.toBase58();
const program = Keypair.generate().publicKey;
const sponsor = Keypair.generate();
const delegate = Keypair.generate();
const owner = Keypair.generate().publicKey;
const roundId = 7n, stake = 10_000_000n, target = 20_000;
const loader = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
const dataAddress = PublicKey.findProgramAddressSync([program.toBuffer()], loader)[0];
const programData = Buffer.alloc(46);
programData.writeUInt32LE(3);
programData.writeBigUInt64LE(500n, 4);
const identity = { genesisHash: address(), programId: program.toBase58(),
  programDataSha256: hash(programData), sponsor: sponsor.publicKey.toBase58() };
const alphabet = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function base58(bytes: Uint8Array): string {
  let number = BigInt(`0x${Buffer.from(bytes).toString("hex")}`);
  let text = "";
  while (number > 0n) { text = alphabet[Number(number % 58n)] + text; number /= 58n; }
  let zeros = 0;
  while (zeros < bytes.length && bytes[zeros] === 0) zeros++;
  return "1".repeat(zeros) + text;
}
const u64 = (value: bigint) => {
  const bytes = Buffer.alloc(8); bytes.writeBigUInt64LE(value); return bytes;
};
const pda = (seed: string, ...parts: Uint8Array[]) =>
  PublicKey.findProgramAddressSync([Buffer.from(seed), ...parts], program);
const vault = pda("vault")[0];
const round = pda("round", u64(roundId))[0];
const play = pda("play", owner.toBuffer())[0];
const session = pda("play_session", owner.toBuffer())[0];
const [playBet, betBump] = pda("play_bet", round.toBuffer(), owner.toBuffer());

function ledger() {
  return new V4SponsorLedger(":memory:", identity, {
    rollingDayPermanentLamports: 100_000n,
    outstandingPlayBetRentLamports: 3_000_000n,
    minimumWalletReserveLamports: 1_000_000n,
    uniqueOwnersPerEpoch: 5, uniqueOwnersPerReferrerEpoch: 5,
    ownerActionsPerWindow: 5, referrerActionsPerWindow: 5,
    globalActionsPerWindow: 5, actionWindowMs: 60_000,
    campaigns: { [V4_UNBOUND_CAMPAIGN]: { permanentLamports: 100_000n } },
  });
}
function placed(journal: V4SponsorLedger, sign = true) {
  const data = Buffer.alloc(20);
  createHash("sha256").update("global:place_play_bet")
    .digest().copy(data, 0, 0, 8);
  data.writeBigUInt64LE(stake, 8);
  data.writeUInt32LE(target, 16);
  const keys = [vault, round, play, session, playBet,
    delegate.publicKey, sponsor.publicKey, SystemProgram.programId];
  const tx = new Transaction({ feePayer: sponsor.publicKey,
    recentBlockhash: address() });
  tx.add(new TransactionInstruction({ programId: program, data,
    keys: keys.map((pubkey, index) => ({ pubkey,
      isWritable: index <= 4 || index === 6,
      isSigner: index === 5 || index === 6 })) }));
  tx.partialSign(delegate);
  const admitted = journal.reserve({ routeKind: "unbound",
    campaign: V4_UNBOUND_CAMPAIGN, round: round.toBase58(),
    owner: owner.toBase58(), referrer: owner.toBase58(), epochIndex: 0n,
    playBetAddress: playBet.toBase58(),
    ownerVolumeAddress: playBet.toBase58(),
    message: tx.serializeMessage(), lastValidBlockHeight: 700n,
    firstOwnerInEpoch: false, ownerRentLamports: 0n,
    playBetRentLamports: 2_500_000n, maximumFeeLamports: 12_000n,
    observedSponsorBalanceLamports: 20_000_000n,
    observedSlot: 450n, observedBlockHeight: 600n,
  }, 1_000_000);
  if (sign) {
    tx.partialSign(sponsor);
    journal.recordSigned(admitted.key, tx.serialize(),
      { nowMs: 1_000_001, observedBlockHeight: 601n });
  }
  return { tx, key: admitted.key };
}
function account(ownerKey: PublicKey, data: Buffer, lamports: number): AccountInfo<Buffer> {
  return { owner: ownerKey, data, lamports, executable: false, rentEpoch: 0 };
}
function betData(): Buffer {
  const data = Buffer.alloc(186);
  createHash("sha256").update("account:PlayBet")
    .digest().copy(data, 0, 0, 8);
  [round, owner, delegate.publicKey, sponsor.publicKey]
    .forEach((key, index) => key.toBuffer().copy(data, 8 + 32 * index));
  data.writeBigUInt64LE(stake, 136);
  data.writeUInt32LE(target, 144);
  data.writeBigUInt64LE(stake * BigInt(target) / 10_000n, 148);
  data[185] = betBump;
  return data;
}
type Fixture = {
  receipt: VersionedTransactionResponse | null;
  status: { confirmationStatus: string; slot: number; err: unknown } | null;
  height: number; bet: AccountInfo<Buffer> | null;
  programData: AccountInfo<Buffer>;
};
function fixture(tx: Transaction, succeeded = true): Fixture {
  const message = tx.compileMessage();
  const preBalances = message.accountKeys.map(() => 0);
  const postBalances = message.accountKeys.map(() => 0);
  const index = (key: PublicKey) => message.accountKeys.findIndex((item) => item.equals(key));
  preBalances[index(sponsor.publicKey)] = 20_000_000;
  postBalances[index(sponsor.publicKey)] = 20_000_000 - 10_000 -
    (succeeded ? 2_500_000 : 0);
  postBalances[index(playBet)] = succeeded ? 2_500_000 : 0;
  const err = succeeded ? null : { InstructionError: [0, { Custom: 6000 }] };
  return { receipt: { slot: 650, transaction: { message,
    signatures: tx.signatures.map((item) => base58(item.signature!)) },
    meta: { err, fee: 10_000, preBalances, postBalances }, version: "legacy" },
  status: { confirmationStatus: "finalized", slot: 650, err },
  height: 650, bet: succeeded ? account(program, betData(), 2_500_000) : null,
  programData: account(loader, Buffer.from(programData), 1_000_000) };
}
function rpc(state: Fixture, endpoint: string): V4SponsorReceiptRpc {
  const executable = Buffer.alloc(36);
  executable.writeUInt32LE(2);
  dataAddress.toBuffer().copy(executable, 4);
  return { rpcEndpoint: endpoint,
    async getGenesisHash() { return identity.genesisHash; },
    async getTransaction() { return state.receipt; },
    async getSignatureStatuses() {
      return { context: { slot: 700 }, value: [state.status] };
    },
    async getBlockHeight() { return state.height; },
    async getAccountInfoAndContext(key: PublicKey) {
      const value = key.equals(program)
        ? { ...account(loader, executable, 1_000_000), executable: true }
        : key.equals(dataAddress) ? state.programData
          : key.equals(playBet) ? state.bet : null;
      return { context: { slot: 700 }, value };
    },
  } as unknown as V4SponsorReceiptRpc;
}
function endpoints(left: Fixture, right: Fixture = left) {
  return [rpc(left, "http://localhost:8899"),
    rpc(right, "http://localhost:8898")] as const;
}

test("two finalized unbound receipts charge only exact sponsor fee and PlayBet rent", async () => {
  const journal = ledger();
  try {
    const { tx, key } = placed(journal);
    const [primary, audit] = endpoints(fixture(tx));
    const result = await reconcileV4SponsorPlacement(journal, key,
      primary, audit, "localnet");
    assert.equal(result.kind, "finalized_success");
    if (result.kind !== "finalized_success") throw new Error("unexpected receipt");
    assert.equal(result.proof.ownerRentLamports, 0n);
    assert.equal(result.proof.playBetRentLamports, 2_500_000n);
    assert.equal(journal.snapshot(1_000_002).outstandingPlayBetRentLamports,
      2_500_000n);
  } finally { journal.close(); }
});

test("finalized unbound failure releases rent and charges only the network fee", async () => {
  const journal = ledger();
  try {
    const { tx, key } = placed(journal);
    const [primary, audit] = endpoints(fixture(tx, false));
    const result = await reconcileV4SponsorPlacement(journal, key,
      primary, audit, "localnet");
    assert.equal(result.kind, "finalized_failure");
    assert.equal(journal.snapshot(1_000_002).outstandingPlayBetRentLamports, 0n);
    assert.equal(journal.snapshot(1_000_002).dailyPermanentLamports, 10_000n);
  } finally { journal.close(); }
});

test("missing or conflicting unbound evidence keeps the full reservation", async () => {
  for (const mutation of ["pruned", "payer", "rent", "code", "fee"] as const) {
    const journal = ledger();
    try {
      const { tx, key } = placed(journal);
      const left = fixture(tx), right = fixture(tx);
      if (mutation === "pruned") {
        left.receipt = right.receipt = null;
        left.status = right.status = null;
        left.height = right.height = 701;
      }
      if (mutation === "payer") owner.toBuffer().copy(right.bet!.data, 104);
      if (mutation === "rent") right.receipt!.meta!.postBalances[
        tx.compileMessage().accountKeys.findIndex((key) => key.equals(playBet))] = 2_400_000;
      if (mutation === "code") right.programData.data[45] = 1;
      if (mutation === "fee") right.receipt!.meta!.fee = 9_999;
      const [primary, audit] = endpoints(left, right);
      await assert.rejects(reconcileV4SponsorPlacement(journal, key,
        primary, audit, "localnet"), /V4 sponsor receipt:/, mutation);
      assert.equal(journal.snapshot(1_000_002).pendingIntentCount, 1, mutation);
      assert.match(journal.haltReason() ?? "", /ambiguous/, mutation);
    } finally { journal.close(); }
  }
});

test("pending and unsigned unbound placements require receipt or archive evidence", async () => {
  const signedJournal = ledger();
  try {
    const { tx, key } = placed(signedJournal);
    const state = fixture(tx);
    state.receipt = null; state.status = null; state.height = 699;
    const [primary, audit] = endpoints(state);
    const pending = await reconcileV4SponsorPlacement(signedJournal,
      key, primary, audit, "localnet");
    assert.equal(pending.kind, "pending");
    assert.equal(signedJournal.snapshot(1_000_002).pendingIntentCount, 1);
    state.height = 701;
    await assert.rejects(reconcileV4SponsorPlacement(signedJournal,
      key, primary, audit, "localnet"), /receipt is absent after possible expiry/);
    assert.match(signedJournal.haltReason() ?? "", /ambiguous/);
  } finally { signedJournal.close(); }
  const unsignedJournal = ledger();
  try {
    const { tx, key } = placed(unsignedJournal, false);
    tx.partialSign(sponsor);
    const [primary, audit] = endpoints(fixture(tx));
    await assert.rejects(reconcileV4SponsorPlacement(unsignedJournal,
      key, primary, audit, "localnet"), /unsigned reservation/);
    assert.equal(unsignedJournal.snapshot(1_000_002).pendingIntentCount, 1);
    assert.match(unsignedJournal.haltReason() ?? "", /unsigned/);
  } finally { unsignedJournal.close(); }
});

test("processed unbound placement remains signed until matching finalized receipts arrive", async () => {
  const journal = ledger();
  try {
    const { tx, key } = placed(journal);
    const left = fixture(tx), right = fixture(tx);
    left.receipt = right.receipt = null;
    left.status!.confirmationStatus = right.status!.confirmationStatus = "processed";
    const [primary, audit] = endpoints(left, right);
    const snapshot = journal.snapshot(1_000_002);
    for (const status of ["processed", "confirmed"] as const) {
      left.status!.confirmationStatus = right.status!.confirmationStatus = status;
      const result = await reconcileV4SponsorPlacement(journal, key,
        primary, audit, "localnet");
      assert.equal(result.kind, "pending");
      assert.equal(journal.haltReason(), null);
      assert.deepEqual(journal.snapshot(1_000_002), snapshot);
      const saved = journal.db.prepare(`SELECT status,signed_transaction
        FROM v4_sponsor_intents WHERE intent_key=?`).get(key) as {
        status: string; signed_transaction: Uint8Array };
      assert.equal(saved.status, "signed");
      assert.deepEqual(Buffer.from(saved.signed_transaction), tx.serialize());
    }
    Object.assign(left, fixture(tx));
    Object.assign(right, fixture(tx));
    const finalized = await reconcileV4SponsorPlacement(journal, key,
      primary, audit, "localnet");
    assert.equal(finalized.kind, "finalized_success");
  } finally { journal.close(); }
});

test("referral exact-byte retry cannot broadcast an unbound placement", async () => {
  const journal = ledger();
  try {
    const { key } = placed(journal);
    await assert.rejects(reviewExactV4SponsorRetryV1(journal, key,
      [] as unknown as V4SponsorLifecycleRpcs), /cannot broadcast a different placement route/);
    assert.equal(journal.snapshot(1_000_002).pendingIntentCount, 1);
  } finally { journal.close(); }
});
