import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { Keypair, PublicKey, SystemProgram,
  type AccountInfo, type ParsedTransactionWithMeta } from "@solana/web3.js";
import { SolanaReferralCampaignVerifier, type CampaignChainReader } from "../src/referral-campaign-chain.ts";
import { DurableReferralPlacementIndex, ReferralPlacementIndexError } from "../src/referral-placement-index.ts";
import type { CampaignPolicy } from "../src/referral-campaign.ts";

const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const PLACE = "2".repeat(88);
const SETTLE = "3".repeat(88);
const PIN = "a".repeat(64);

function base58(bytes: Buffer): string {
  let number = BigInt("0x" + bytes.toString("hex"));
  let encoded = "";
  while (number > 0n) { encoded = ALPHABET[Number(number % 58n)] + encoded; number /= 58n; }
  const zeros = bytes.findIndex((byte) => byte !== 0);
  return "1".repeat(zeros < 0 ? bytes.length : zeros) + encoded;
}

function disc(name: string): Buffer {
  return createHash("sha256").update(name).digest().subarray(0, 8);
}

type Block = {
  blockhash: string; previousBlockhash: string; parentSlot: number;
  transactions: Array<{ transaction: ParsedTransactionWithMeta["transaction"];
    meta: ParsedTransactionWithMeta["meta"] }>;
};

function fixture() {
  const program = Keypair.generate().publicKey;
  const owner = Keypair.generate().publicKey;
  const payer = Keypair.generate().publicKey;
  const [vault] = PublicKey.findProgramAddressSync([Buffer.from("vault")], program);
  const [round, roundBump] = PublicKey.findProgramAddressSync([
    Buffer.from("round"), Buffer.from([7, 0, 0, 0, 0, 0, 0, 0]),
  ], program);
  const nonce = Buffer.alloc(8);
  nonce.writeBigUInt64LE(3n);
  const [bet] = PublicKey.findProgramAddressSync([
    Buffer.from("bet"), round.toBuffer(), owner.toBuffer(), nonce,
  ], program);
  const [exitGuard] = PublicKey.findProgramAddressSync([
    Buffer.from("exit_guard"), vault.toBuffer(),
  ], program);
  const stake = 10_000_000n;
  const placeData = Buffer.alloc(28);
  disc("global:place_bet").copy(placeData);
  placeData.writeBigUInt64LE(3n, 8);
  placeData.writeBigUInt64LE(stake, 16);
  placeData.writeUInt32LE(10_103, 24);
  const settleData = Buffer.alloc(16);
  disc("global:settle_bet").copy(settleData);
  const place = {
    slot: 102, transaction: { signatures: [PLACE], message: {
      accountKeys: [{ pubkey: owner, signer: true, writable: true }],
      instructions: [{ programId: program,
        accounts: [vault, round, bet, owner, SystemProgram.programId], data: base58(placeData) }],
    } }, meta: { err: null, logMessages: null, innerInstructions: null },
  } as unknown as ParsedTransactionWithMeta;
  const settle = {
    slot: 110, transaction: { signatures: [SETTLE], message: {
      accountKeys: [{ pubkey: payer, signer: true, writable: true }],
      instructions: [{ programId: program,
        accounts: [vault, exitGuard, round, bet, owner], data: base58(settleData) }],
    } }, meta: { err: null, logMessages: null, innerInstructions: null },
  } as unknown as ParsedTransactionWithMeta;
  const roundData = Buffer.alloc(191);
  disc("account:Round").copy(roundData);
  vault.toBuffer().copy(roundData, 8);
  roundData.writeBigUInt64LE(7n, 40);
  roundData.writeBigUInt64LE(105n, 48);
  roundData.writeBigUInt64LE(109n, 56);
  roundData.writeUInt32LE(18_000, 160);
  roundData[189] = 1;
  roundData[190] = roundBump;
  const roundAccount: AccountInfo<Buffer> = {
    executable: false, lamports: 10_000_000, owner: program, rentEpoch: 0, data: roundData,
  };
  const parentHash = Keypair.generate().publicKey.toBase58();
  const placeHash = Keypair.generate().publicKey.toBase58();
  const settleHash = Keypair.generate().publicKey.toBase58();
  const nextHash = Keypair.generate().publicKey.toBase58();
  const blocks = new Map<number, Block>([
    [102, { blockhash: placeHash, previousBlockhash: parentHash, parentSlot: 100,
      transactions: [{ transaction: place.transaction, meta: place.meta }] }],
    [110, { blockhash: settleHash, previousBlockhash: placeHash, parentSlot: 102,
      transactions: [{ transaction: settle.transaction, meta: settle.meta }] }],
    [121, { blockhash: nextHash, previousBlockhash: settleHash, parentSlot: 110,
      transactions: [] }],
  ]);
  const policy: CampaignPolicy = {
    id: "index-test", network: "localnet", playerProgramId: program.toBase58(),
    houseVaultAddress: vault.toBase58(), promotionTreasuryAddress: Keypair.generate().publicKey.toBase58(),
    promotionFunderAddress: Keypair.generate().publicKey.toBase58(),
    startsAtSlot: 101n, epochLengthSlots: 20n, volumeCommissionBps: 1,
    feeAllocationBps: 2000, perPlayerCapLamports: 1_000_000n,
    minAwardLamports: 10n, maxEpochAwardLamports: 2_000_000n,
    budgetCapLamports: 3_000_000n,
  };
  const makeReader = (): CampaignChainReader => ({
    async getSlot() { return 130; },
    async getFirstAvailableBlock() { return 100; },
    async getBlocks(start, end) { return [...blocks.keys()].filter((slot) => slot >= start && slot <= end); },
    async getParsedBlock(slot) { return blocks.get(slot) ?? null; },
    async getParsedTransaction(signature) { return signature === PLACE ? place : signature === SETTLE ? settle : null; },
    async getAccountInfoAndContext(address) {
      return { context: { slot: 130 }, value: address.equals(round) ? roundAccount : null };
    },
    async getSignaturesForAddress() { throw new Error("address pagination must not be used by the durable index"); },
  });
  return { program, owner, vault, round, bet, place, settle, blocks, policy,
    primary: makeReader(), audit: makeReader(), genesisHash: Keypair.generate().publicKey.toBase58() };
}

function indexFor(db: DatabaseSync, f: ReturnType<typeof fixture>) {
  return new DurableReferralPlacementIndex({ db, primary: f.primary, audit: f.audit,
    policy: f.policy, genesisHash: f.genesisHash, activationSlot: 101,
    reviewedProgramDataSha256: PIN });
}

test("archival placement receipts survive restart and verify a complete epoch without address history", async () => {
  const dir = mkdtempSync(join(tmpdir(), "parabola-index-"));
  const path = join(dir, "index.sqlite");
  const f = fixture();
  let db = new DatabaseSync(path);
  try {
    let index = indexFor(db, f);
    assert.equal(await index.ensureThrough(106), true);
    assert.deepEqual(index.status(), { activationSlot: 101, coveredThroughSlot: 106,
      lastProducedSlot: 102, lastBlockhash: f.blocks.get(102)!.blockhash, readinessReason: null });
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM referral_index_placements").get() as { n: number }).n, 1);
    db.close();
    db = new DatabaseSync(path);
    index = indexFor(db, f);
    assert.equal(await index.ensureThrough(120), true);
    assert.deepEqual(index.lookup(f.bet.toBase58(), 110), {
      signature: PLACE, instructionIndex: 0, slot: 102,
    });
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM referral_index_blocks").get() as { n: number }).n, 2);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM referral_index_transactions").get() as { n: number }).n, 2);
    const verifier = new SolanaReferralCampaignVerifier(f.primary, f.policy, f.audit, "v3-direct", index);
    const complete = await verifier.verifyEpochComplete(101n, 120n);
    assert.deepEqual(complete?.betAddresses, [f.bet.toBase58()]);
    assert.deepEqual(complete?.settlementProofs, [{ placementSignature: PLACE,
      settlementSignature: SETTLE, betAddress: f.bet.toBase58() }]);
    assert.ok(complete?.evidenceDigest);
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("archival proof rejects changed placement operands and a missing provider block", async () => {
  const f = fixture();
  const db = new DatabaseSync(":memory:");
  try {
    const index = indexFor(db, f);
    const originalAuditBlock = f.audit.getParsedBlock!.bind(f.audit);
    f.audit.getParsedBlock = async (slot, config) => {
      const block = await originalAuditBlock(slot, config) as Block | null;
      if (slot !== 102 || !block) return block;
      const data = Buffer.alloc(28);
      disc("global:place_bet").copy(data);
      data.writeBigUInt64LE(3n, 8);
      data.writeBigUInt64LE(11_000_000n, 16);
      data.writeUInt32LE(10_103, 24);
      const original = block.transactions[0].transaction;
      return { ...block, transactions: [{ ...block.transactions[0], transaction: { ...original,
        message: { ...original.message, instructions: [
          { ...original.message.instructions[0], data: base58(data) },
        ] },
      } }] };
    };
    await assert.rejects(index.ensureThrough(106), ReferralPlacementIndexError);
    assert.equal(index.status().coveredThroughSlot, 100);
    f.audit.getParsedBlock = originalAuditBlock;
    const originalAuditSlots = f.audit.getBlocks!.bind(f.audit);
    f.audit.getBlocks = async (start, end, commitment) =>
      (await originalAuditSlots(start, end, commitment)).filter((slot) => slot !== 102);
    await assert.rejects(index.ensureThrough(106), /produced-slot history differs/);
    assert.equal(index.status().coveredThroughSlot, 100);
  } finally { db.close(); }
});

test("archival checkpoint detects rollback, pruned history, and duplicate Bet placement", async () => {
  const f = fixture();
  const db = new DatabaseSync(":memory:");
  try {
    const index = indexFor(db, f);
    assert.equal(await index.ensureThrough(106), true);
    const previousHash = f.blocks.get(102)!.blockhash;
    f.blocks.get(102)!.blockhash = Keypair.generate().publicKey.toBase58();
    await assert.rejects(index.ensureThrough(120), /checkpoint rolled back/);
    f.blocks.get(102)!.blockhash = previousHash;
    const previousLink = f.blocks.get(110)!.previousBlockhash;
    f.blocks.get(110)!.previousBlockhash = Keypair.generate().publicKey.toBase58();
    await assert.rejects(index.ensureThrough(120), /block gap before slot 110/);
    f.blocks.get(110)!.previousBlockhash = previousLink;
    f.primary.getFirstAvailableBlock = async () => 111;
    await assert.rejects(index.ensureThrough(120), /history has been pruned/);
  } finally { db.close(); }

  const duplicate = fixture();
  const duplicateDb = new DatabaseSync(":memory:");
  try {
    const clone = { ...duplicate.place.transaction,
      signatures: ["4".repeat(88)] } as ParsedTransactionWithMeta["transaction"];
    duplicate.blocks.get(102)!.transactions.push({ transaction: clone, meta: duplicate.place.meta });
    const index = indexFor(duplicateDb, duplicate);
    await assert.rejects(index.ensureThrough(106), /duplicate or corrupt durable referral placement receipt/);
    assert.equal(index.status().coveredThroughSlot, 100);
    assert.equal((duplicateDb.prepare("SELECT COUNT(*) AS n FROM referral_index_placements").get() as { n: number }).n, 0);
  } finally { duplicateDb.close(); }
});

test("archival cursor advances one bounded range at a time and resumes after restart", async () => {
  const f = fixture();
  const hash2101 = Keypair.generate().publicKey.toBase58();
  const hash2201 = Keypair.generate().publicKey.toBase58();
  f.blocks.set(2101, { blockhash: hash2101, previousBlockhash: f.blocks.get(121)!.blockhash,
    parentSlot: 121, transactions: [] });
  f.blocks.set(2201, { blockhash: hash2201, previousBlockhash: hash2101,
    parentSlot: 2101, transactions: [] });
  f.primary.getSlot = async () => 2300;
  f.audit.getSlot = async () => 2300;
  const db = new DatabaseSync(":memory:");
  try {
    let index = indexFor(db, f);
    assert.equal(await index.ensureThrough(2200), false);
    assert.equal(index.status().coveredThroughSlot, 2100);
    assert.match(index.status().readinessReason ?? "", /target slot 2200 remains/);
    index = indexFor(db, f);
    assert.equal(await index.ensureThrough(2200), true);
    assert.equal(index.status().coveredThroughSlot, 2200);
    assert.equal(index.status().readinessReason, null);
  } finally { db.close(); }
});

test("an independently linked lookahead proves a range with no produced blocks", async () => {
  const f = fixture();
  const priorHash = f.blocks.get(102)!.previousBlockhash;
  f.blocks.delete(102);
  f.blocks.delete(110);
  f.blocks.get(121)!.parentSlot = 100;
  f.blocks.get(121)!.previousBlockhash = priorHash;
  const db = new DatabaseSync(":memory:");
  try {
    const index = indexFor(db, f);
    assert.equal(await index.ensureThrough(120), true);
    assert.deepEqual(index.status(), { activationSlot: 101, coveredThroughSlot: 120,
      lastProducedSlot: null, lastBlockhash: null, readinessReason: null });
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM referral_index_placements").get() as { n: number }).n, 0);
  } finally { db.close(); }
});

test("indexed epoch proof fails closed if a persisted placement is missing", async () => {
  const f = fixture();
  const db = new DatabaseSync(":memory:");
  try {
    const index = indexFor(db, f);
    assert.equal(await index.ensureThrough(120), true);
    db.prepare("DELETE FROM referral_index_placements WHERE bet_address = ?").run(f.bet.toBase58());
    const verifier = new SolanaReferralCampaignVerifier(f.primary, f.policy, f.audit, "v3-direct", index);
    assert.equal(await verifier.verifyEpochComplete(101n, 120n), null);
  } finally { db.close(); }
});
