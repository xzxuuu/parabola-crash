import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction,
  type AccountInfo, type VersionedTransactionResponse } from "@solana/web3.js";
import { V4SponsorLedger, type V4SponsorIntent } from "../src/referral-v4-sponsor-ledger.ts";
import { DEVNET_GENESIS_HASH } from "../src/cluster.ts";
import { reconcileV4SponsorPlacement, type V4SponsorReceiptRpc }
  from "../src/referral-v4-sponsor-receipt.ts";

const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const randomAddress = () => Keypair.generate().publicKey.toBase58();
const program = Keypair.generate().publicKey;
const sponsor = Keypair.generate();
const delegate = Keypair.generate();
const owner = Keypair.generate().publicKey;
const referrer = Keypair.generate().publicKey;
const roundId = 8n, epochIndex = 2n, stake = 10_000_000n, target = 20_000;
const escrowHash = createHash("sha256").update("receipt test escrow").digest();
const loader = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
const programDataAddress = PublicKey.findProgramAddressSync([program.toBuffer()], loader)[0];
const programData = Buffer.alloc(46);
programData.writeUInt32LE(3);
programData.writeBigUInt64LE(500n, 4);
programData[12] = 0;
const identity = { genesisHash: randomAddress(), programId: program.toBase58(),
  programDataSha256: hash(programData), sponsor: sponsor.publicKey.toBase58() };
const BASE58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

function base58(bytes: Uint8Array): string {
  let n = BigInt(`0x${Buffer.from(bytes).toString("hex")}`);
  let result = "";
  while (n > 0n) { result = BASE58[Number(n % 58n)] + result; n /= 58n; }
  let zeroes = 0;
  while (zeroes < bytes.length && bytes[zeroes] === 0) zeroes++;
  return "1".repeat(zeroes) + result;
}
function u64(value: bigint): Buffer {
  const bytes = Buffer.alloc(8); bytes.writeBigUInt64LE(value); return bytes;
}
function pda(seed: string, ...parts: Uint8Array[]): [PublicKey, number] {
  return PublicKey.findProgramAddressSync([Buffer.from(seed), ...parts], program);
}
const vault = pda("vault")[0];
const round = pda("round", u64(roundId))[0];
const escrow = pda("referral_escrow_v4", escrowHash)[0];
const epoch = pda("referral_epoch_v4", escrow.toBuffer(), u64(epochIndex))[0];
const [ownerVolume, ownerBump] = pda("referral_owner_epoch_v4",
  escrow.toBuffer(), u64(epochIndex), owner.toBuffer());
const [playBet, betBump] = pda("play_bet_v4", round.toBuffer(), owner.toBuffer());
const keys = [vault, round, pda("play", owner.toBuffer())[0],
  pda("play_session", owner.toBuffer())[0],
  pda("referral_router_v4", vault.toBuffer())[0], escrow, epoch,
  pda("referral_binding", owner.toBuffer())[0], referrer,
  ownerVolume, playBet, delegate.publicKey, sponsor.publicKey, SystemProgram.programId];
const writable = new Set([0, 1, 2, 3, 5, 6, 9, 10, 12]);
const disc = createHash("sha256").update("global:place_referral_play_bet_v4")
  .digest().subarray(0, 8);

function makeLedger(path = ":memory:", genesisHash = identity.genesisHash) {
  return new V4SponsorLedger(path, { ...identity, genesisHash }, {
    rollingDayPermanentLamports: 20_000_000n,
    outstandingPlayBetRentLamports: 20_000_000n,
    minimumWalletReserveLamports: 1_000_000n,
    uniqueOwnersPerEpoch: 5, uniqueOwnersPerReferrerEpoch: 5,
    ownerActionsPerWindow: 5, referrerActionsPerWindow: 5,
    globalActionsPerWindow: 5, actionWindowMs: 60_000,
    campaigns: { [escrow.toBase58()]: { permanentLamports: 20_000_000n } },
  });
}

function prepared(ledger: V4SponsorLedger, sign = true, firstOwner = true) {
  const data = Buffer.alloc(20); disc.copy(data);
  data.writeBigUInt64LE(stake, 8); data.writeUInt32LE(target, 16);
  const tx = new Transaction({ feePayer: sponsor.publicKey, recentBlockhash: randomAddress() });
  tx.add(new TransactionInstruction({ programId: program,
    keys: keys.map((pubkey, index) => ({ pubkey, isWritable: writable.has(index),
      isSigner: index === 11 || index === 12 })), data }));
  const input: V4SponsorIntent = {
    campaign: escrow.toBase58(), round: round.toBase58(), owner: owner.toBase58(),
    referrer: referrer.toBase58(), epochIndex,
    playBetAddress: playBet.toBase58(), ownerVolumeAddress: ownerVolume.toBase58(),
    message: tx.serializeMessage(), lastValidBlockHeight: 700n,
    firstOwnerInEpoch: firstOwner, ownerRentLamports: firstOwner ? 2_000_000n : 0n,
    playBetRentLamports: 2_500_000n, maximumFeeLamports: 12_000n,
    observedSponsorBalanceLamports: 20_000_000n, observedSlot: 450n,
    observedBlockHeight: 600n,
  };
  const admission = ledger.reserve(input, 1_000_000);
  if (sign) {
    tx.sign(sponsor, delegate);
    ledger.recordSigned(admission.key, tx.serialize(),
      { nowMs: 1_000_001, observedBlockHeight: 601n });
  }
  return { tx, key: admission.key };
}

function account(ownerKey: PublicKey, data: Buffer, lamports: number): AccountInfo<Buffer> {
  return { owner: ownerKey, data, lamports, executable: false, rentEpoch: 0 };
}
function ownerData(): Buffer {
  const data = Buffer.alloc(202);
  createHash("sha256").update("account:OwnerEpochVolumeV4")
    .digest().subarray(0, 8).copy(data);
  [escrow, epoch, owner, referrer].forEach((key, index) => key.toBuffer().copy(data, 8 + index * 32));
  data[201] = ownerBump;
  return data;
}
function betData(): Buffer {
  const data = Buffer.alloc(298);
  createHash("sha256").update("account:PlayBetV4")
    .digest().subarray(0, 8).copy(data);
  [round, owner, delegate.publicKey, sponsor.publicKey, referrer, escrow, epoch]
    .forEach((key, index) => key.toBuffer().copy(data, 8 + index * 32));
  data.writeBigUInt64LE(stake, 232);
  data.writeUInt32LE(target, 240);
  data.writeBigUInt64LE(650n, 264);
  data[297] = betBump;
  return data;
}

type Fixture = {
  receipt: VersionedTransactionResponse | null;
  status: { confirmationStatus: string; slot: number; err: unknown } | null;
  height: number;
  bet: AccountInfo<Buffer> | null;
  owner: AccountInfo<Buffer> | null;
  programData: AccountInfo<Buffer>;
};
function fixture(tx: Transaction, success = true, firstOwner = true): Fixture {
  const message = tx.compileMessage();
  const preBalances = message.accountKeys.map(() => 0);
  const postBalances = message.accountKeys.map(() => 0);
  const at = (key: PublicKey) => message.accountKeys.findIndex((item) => item.equals(key));
  preBalances[at(sponsor.publicKey)] = 20_000_000;
  postBalances[at(sponsor.publicKey)] = 20_000_000 - 10_000 -
    (success ? (firstOwner ? 2_000_000 : 0) + 2_500_000 : 0);
  preBalances[at(ownerVolume)] = firstOwner ? 0 : 2_000_000;
  postBalances[at(ownerVolume)] = firstOwner ? (success ? 2_000_000 : 0) : 2_000_000;
  postBalances[at(playBet)] = success ? 2_500_000 : 0;
  const err = success ? null : { InstructionError: [0, { Custom: 6000 }] };
  return {
    receipt: { slot: 650, transaction: { message,
      signatures: tx.signatures.map((item) => base58(item.signature!)) },
      meta: { err, fee: 10_000, preBalances, postBalances }, version: "legacy" },
    status: { confirmationStatus: "finalized", slot: 650, err },
    height: 650,
    bet: success ? account(program, betData(), 2_500_000) : null,
    owner: success ? account(program, ownerData(), 2_000_000) : null,
    programData: account(loader, Buffer.from(programData), 1_000_000),
  };
}
function rpc(state: Fixture, endpoint: string): V4SponsorReceiptRpc {
  const programAccount = Buffer.alloc(36);
  programAccount.writeUInt32LE(2);
  programDataAddress.toBuffer().copy(programAccount, 4);
  return {
    rpcEndpoint: endpoint,
    async getGenesisHash() { return identity.genesisHash; },
    async getTransaction() { return state.receipt; },
    async getSignatureStatuses() {
      return { context: { slot: 700 }, value: [state.status] };
    },
    async getBlockHeight() { return state.height; },
    async getAccountInfoAndContext(address: PublicKey) {
      const key = address.toBase58();
      const value = key === program.toBase58()
        ? { ...account(loader, programAccount, 1_000_000), executable: true }
        : key === programDataAddress.toBase58() ? state.programData
          : key === playBet.toBase58() ? state.bet
            : key === ownerVolume.toBase58() ? state.owner : null;
      return { context: { slot: 700 }, value };
    },
  } as unknown as V4SponsorReceiptRpc;
}
function endpoints(one: Fixture, two: Fixture = one) {
  return [rpc(one, "http://localhost:8899"), rpc(two, "http://localhost:8898")] as const;
}

test("two finalized receipts prove success, rent payer and exact sponsor costs after restart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "v4-receipt-"));
  const path = join(dir, "sponsor.sqlite");
  try {
    let ledger = makeLedger(path);
    const { tx, key } = prepared(ledger);
    ledger.close();
    ledger = makeLedger(path);
    assert.match(ledger.haltReason() ?? "", /restart/);
    const state = fixture(tx);
    const [one, two] = endpoints(state);
    const result = await reconcileV4SponsorPlacement(ledger, key, one, two, "localnet");
    assert.equal(result.kind, "finalized_success");
    if (result.kind !== "finalized_success") throw new Error("unexpected receipt status");
    assert.equal(result.proof.feeLamports, 10_000n);
    assert.equal(result.proof.ownerRentLamports, 2_000_000n);
    assert.equal(result.proof.playBetRentLamports, 2_500_000n);
    assert.equal(ledger.snapshot(1_000_002).outstandingPlayBetRentLamports, 2_500_000n);
    ledger.clearHaltAfterReconciliation();
    ledger.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("finalized failure releases unspent rent and books only the fee", async () => {
  const ledger = makeLedger();
  try {
    const { tx, key } = prepared(ledger);
    const [one, two] = endpoints(fixture(tx, false));
    const result = await reconcileV4SponsorPlacement(ledger, key, one, two, "localnet");
    assert.equal(result.kind, "finalized_failure");
    assert.equal(ledger.snapshot(1_000_002).outstandingPlayBetRentLamports, 0n);
    assert.equal(ledger.snapshot(1_000_002).dailyPermanentLamports, 10_000n);
  } finally { ledger.close(); }
});

test("existing owner volume accounts do not book owner rent again", async () => {
  const ledger = makeLedger();
  try {
    const { tx, key } = prepared(ledger, true, false);
    const [one, two] = endpoints(fixture(tx, true, false));
    const result = await reconcileV4SponsorPlacement(ledger, key, one, two, "localnet");
    assert.equal(result.kind, "finalized_success");
    if (result.kind !== "finalized_success") throw new Error("unexpected receipt status");
    assert.equal(result.proof.ownerRentLamports, 0n);
    assert.equal(ledger.snapshot(1_000_002).dailyPermanentLamports, 10_000n);
  } finally { ledger.close(); }
});

test("pending, expired or pruned, and unsigned restart states retain the reservation", async () => {
  const ledger = makeLedger();
  try {
    const { tx, key } = prepared(ledger);
    const state = fixture(tx);
    state.receipt = null;
    state.status = null;
    state.height = 699;
    const [one, two] = endpoints(state);
    const pending = await reconcileV4SponsorPlacement(ledger, key, one, two, "localnet");
    assert.equal(pending.kind, "pending");
    assert.equal(ledger.snapshot(1_000_002).pendingIntentCount, 1);
    state.height = 701;
    await assert.rejects(reconcileV4SponsorPlacement(ledger, key, one, two, "localnet"),
      /receipt is absent after possible expiry/);
    assert.equal(ledger.snapshot(1_000_002).pendingIntentCount, 1);
    assert.match(ledger.haltReason() ?? "", /ambiguous/);
  } finally { ledger.close(); }
  const unsigned = makeLedger();
  try {
    const { key } = prepared(unsigned, false);
    const [one, two] = endpoints({ receipt: null, status: null, height: 800,
      bet: null, owner: null,
      programData: account(loader, Buffer.from(programData), 1_000_000) });
    await assert.rejects(reconcileV4SponsorPlacement(unsigned, key, one, two, "localnet"),
      /unsigned reservation has no persisted signature/);
    assert.equal(unsigned.snapshot(1_000_002).pendingIntentCount, 1);
    assert.match(unsigned.haltReason() ?? "", /unsigned/);
  } finally { unsigned.close(); }
});

test("matching nonfinal placement statuses wait for receipts without halting or releasing exact bytes", async () => {
  for (const confirmationStatus of ["processed", "confirmed"] as const) {
    const ledger = makeLedger();
    try {
      const { tx, key } = prepared(ledger);
      const left = fixture(tx), right = fixture(tx);
      left.receipt = right.receipt = null;
      left.status!.confirmationStatus = right.status!.confirmationStatus = confirmationStatus;
      const before = ledger.snapshot(1_000_002);
      const saved = ledger.db.prepare(`SELECT status,signed_transaction,signature_hex
        FROM v4_sponsor_intents WHERE intent_key=?`).get(key);
      const [primary, audit] = endpoints(left, right);
      const pending = await reconcileV4SponsorPlacement(ledger, key,
        primary, audit, "localnet");
      assert.equal(pending.kind, "pending", confirmationStatus);
      assert.equal(ledger.haltReason(), null, confirmationStatus);
      assert.deepEqual(ledger.snapshot(1_000_002), before, confirmationStatus);
      assert.deepEqual(ledger.db.prepare(`SELECT status,signed_transaction,signature_hex
        FROM v4_sponsor_intents WHERE intent_key=?`).get(key), saved,
      "waiting must retain the journaled transaction and full reservation");
      Object.assign(left, fixture(tx));
      Object.assign(right, fixture(tx));
      assert.equal((await reconcileV4SponsorPlacement(ledger, key,
        primary, audit, "localnet")).kind, "finalized_success");
    } finally { ledger.close(); }
  }
});

test("nonfinal status conflicts and missing finalized receipts still halt with all fees held", async () => {
  for (const mutation of ["missing", "slot", "old-slot", "finality", "error",
    "finalized", "expired"] as const) {
    const ledger = makeLedger();
    try {
      const { tx, key } = prepared(ledger);
      const left = fixture(tx), right = fixture(tx);
      left.receipt = right.receipt = null;
      left.status!.confirmationStatus = right.status!.confirmationStatus = "confirmed";
      if (mutation === "missing") right.status = null;
      if (mutation === "slot") right.status!.slot = 649;
      if (mutation === "old-slot") left.status!.slot = right.status!.slot = 449;
      if (mutation === "finality") right.status!.confirmationStatus = "processed";
      if (mutation === "error") right.status!.err = { InstructionError: [0, "InvalidArgument"] };
      if (mutation === "finalized") left.status!.confirmationStatus =
        right.status!.confirmationStatus = "finalized";
      if (mutation === "expired") left.height = right.height = 701;
      const [primary, audit] = endpoints(left, right);
      await assert.rejects(reconcileV4SponsorPlacement(ledger, key,
        primary, audit, "localnet"), /V4 sponsor receipt:/, mutation);
      assert.equal(ledger.snapshot(1_000_002).pendingIntentCount, 1, mutation);
      assert.match(ledger.haltReason() ?? "", /ambiguous/, mutation);
    } finally { ledger.close(); }
  }
});

test("provider conflict, wrong rent payer, closed bet, and changed ProgramData halt", async () => {
  for (const mutation of ["fee", "status", "payer", "closed", "program"] as const) {
    const ledger = makeLedger();
    try {
      const { tx, key } = prepared(ledger);
      const left = fixture(tx), right = fixture(tx);
      if (mutation === "fee") right.receipt!.meta!.fee = 9_999;
      if (mutation === "status") right.status!.slot = 649;
      if (mutation === "payer") referrer.toBuffer().copy(right.bet!.data, 104);
      if (mutation === "closed") right.bet = null;
      if (mutation === "program") right.programData.data[45] = 1;
      const [one, two] = endpoints(left, right);
      await assert.rejects(reconcileV4SponsorPlacement(ledger, key, one, two, "localnet"),
        /V4 sponsor receipt:/, mutation);
      assert.equal(ledger.snapshot(1_000_002).pendingIntentCount, 1, mutation);
      assert.match(ledger.haltReason() ?? "", /ambiguous/, mutation);
    } finally { ledger.close(); }
  }
});

test("Devnet journal cannot select localnet's weaker independent-RPC policy", async () => {
  const ledger = makeLedger(":memory:", DEVNET_GENESIS_HASH);
  try {
    const { tx, key } = prepared(ledger);
    const state = fixture(tx);
    const one = rpc(state, "http://localhost:8899");
    const two = rpc(state, "http://localhost:8898");
    await assert.rejects(reconcileV4SponsorPlacement(ledger, key, one, two, "localnet"),
      /selected network differs from journal genesis/);
    assert.equal(ledger.snapshot(1_000_002).pendingIntentCount, 1);
    assert.match(ledger.haltReason() ?? "", /ambiguous/);
  } finally { ledger.close(); }
});

test("Devnet receipt requires HTTPS on the primary as well as audit RPC", async () => {
  const ledger = makeLedger(":memory:", DEVNET_GENESIS_HASH);
  try {
    const { tx, key } = prepared(ledger);
    const state = fixture(tx);
    await assert.rejects(reconcileV4SponsorPlacement(ledger, key,
      rpc(state, "http://primary.example/rpc"), rpc(state, "https://audit.example/rpc"), "devnet"),
    /both Devnet RPC providers must use HTTPS/);
    assert.equal(ledger.snapshot(1_000_002).pendingIntentCount, 1);
    assert.match(ledger.haltReason() ?? "", /ambiguous/);
  } finally { ledger.close(); }
});
