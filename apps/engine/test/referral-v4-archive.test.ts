import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { Keypair, PublicKey, SystemProgram, type AccountInfo,
  type ParsedTransactionWithMeta } from "@solana/web3.js";
import { SourceOnlyReferralV4Archive, ReferralV4ArchiveError,
  type V4ArchiveReader } from "../src/referral-v4-archive.ts";
import { OWNER_EPOCH_VOLUME_V4_ACCOUNT_BYTES, REFERRAL_EPOCH_V4_ACCOUNT_BYTES,
  REFERRAL_ESCROW_V4_ACCOUNT_BYTES } from "../src/referral-v4-settlement.ts";

const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const PLACE = "2".repeat(88);
const OPEN = "4".repeat(88);
const PIN = "a".repeat(64);

function base58(bytes: Buffer): string {
  let number = BigInt("0x" + bytes.toString("hex"));
  let encoded = "";
  while (number > 0n) { encoded = ALPHABET[Number(number % 58n)] + encoded; number /= 58n; }
  const zeros = bytes.findIndex((byte) => byte !== 0);
  return "1".repeat(zeros < 0 ? bytes.length : zeros) + encoded;
}

const disc = (name: string) => createHash("sha256").update(name).digest().subarray(0, 8);
const u64 = (value: bigint) => { const bytes = Buffer.alloc(8); bytes.writeBigUInt64LE(value); return bytes; };
const account = (program: PublicKey, data: Buffer): AccountInfo<Buffer> => ({
  data, executable: false, lamports: 1_000_000, owner: program, rentEpoch: 0,
});

type Block = { blockhash: string; previousBlockhash: string; parentSlot: number;
  transactions: Array<{ transaction: ParsedTransactionWithMeta["transaction"];
    meta: ParsedTransactionWithMeta["meta"] }> };

function fixture() {
  const program = Keypair.generate().publicKey;
  const player = Keypair.generate().publicKey;
  const operator = Keypair.generate().publicKey;
  const referrer = Keypair.generate().publicKey;
  const genesisHash = Keypair.generate().publicKey.toBase58();
  const [vault] = PublicKey.findProgramAddressSync([Buffer.from("vault")], program);
  const [round, roundBump] = PublicKey.findProgramAddressSync([
    Buffer.from("round"), u64(7n),
  ], program);
  const [exitGuard] = PublicKey.findProgramAddressSync([
    Buffer.from("exit_guard"), vault.toBuffer(),
  ], program);
  const [router] = PublicKey.findProgramAddressSync([
    Buffer.from("referral_router_v4"), vault.toBuffer(),
  ], program);
  const campaignHash = Buffer.alloc(32, 27);
  const [escrow, escrowBump] = PublicKey.findProgramAddressSync([
    Buffer.from("referral_escrow_v4"), campaignHash,
  ], program);
  const [epoch, epochBump] = PublicKey.findProgramAddressSync([
    Buffer.from("referral_epoch_v4"), escrow.toBuffer(), u64(0n),
  ], program);
  const [binding, bindingBump] = PublicKey.findProgramAddressSync([
    Buffer.from("referral_binding"), player.toBuffer(),
  ], program);
  const [ownerVolume, ownerBump] = PublicKey.findProgramAddressSync([
    Buffer.from("referral_owner_epoch_v4"), escrow.toBuffer(), u64(0n), player.toBuffer(),
  ], program);
  const [bet] = PublicKey.findProgramAddressSync([
    Buffer.from("bet_v4"), round.toBuffer(), player.toBuffer(), u64(3n),
  ], program);

  const roundData = Buffer.alloc(191);
  disc("account:Round").copy(roundData);
  vault.toBuffer().copy(roundData, 8);
  u64(7n).copy(roundData, 40);
  u64(115n).copy(roundData, 48);
  u64(125n).copy(roundData, 56);
  roundData[190] = roundBump;
  const escrowData = Buffer.alloc(REFERRAL_ESCROW_V4_ACCOUNT_BYTES);
  disc("account:ReferralEscrowV4").copy(escrowData);
  vault.toBuffer().copy(escrowData, 8);
  campaignHash.copy(escrowData, 104);
  u64(101n).copy(escrowData, 168);
  u64(20n).copy(escrowData, 176);
  escrowData.writeUInt16LE(100, 184);
  escrowData[317] = escrowBump;
  const epochData = Buffer.alloc(REFERRAL_EPOCH_V4_ACCOUNT_BYTES);
  disc("account:ReferralEpochV4").copy(epochData);
  escrow.toBuffer().copy(epochData, 8);
  u64(0n).copy(epochData, 40);
  u64(120n).copy(epochData, 48);
  epochData[203] = epochBump;
  const bindingData = Buffer.alloc(81);
  disc("account:ReferralBinding").copy(bindingData);
  player.toBuffer().copy(bindingData, 8);
  referrer.toBuffer().copy(bindingData, 40);
  u64(102n).copy(bindingData, 72);
  bindingData[80] = bindingBump;
  const ownerData = Buffer.alloc(OWNER_EPOCH_VOLUME_V4_ACCOUNT_BYTES);
  disc("account:OwnerEpochVolumeV4").copy(ownerData);
  escrow.toBuffer().copy(ownerData, 8);
  epoch.toBuffer().copy(ownerData, 40);
  player.toBuffer().copy(ownerData, 72);
  referrer.toBuffer().copy(ownerData, 104);
  ownerData[201] = ownerBump;

  const data = Buffer.alloc(28);
  disc("global:place_referral_bet_v4").copy(data);
  u64(3n).copy(data, 8);
  u64(10_000_000n).copy(data, 16);
  data.writeUInt32LE(20_000, 24);
  const instruction = { programId: program,
    accounts: [vault, round, router, escrow, epoch, binding, referrer, ownerVolume, bet, player,
      SystemProgram.programId], data: base58(data) };
  const transaction = { signatures: [PLACE], message: {
    accountKeys: [{ pubkey: player, signer: true, writable: true }],
    recentBlockhash: Keypair.generate().publicKey.toBase58(),
    instructions: [instruction],
  } } as unknown as ParsedTransactionWithMeta["transaction"];
  const openData = Buffer.concat([disc("global:open_round"), u64(7n), u64(115n), u64(10n)]);
  const openTransaction = { signatures: [OPEN], message: {
    accountKeys: [{ pubkey: operator, signer: true, writable: true }],
    recentBlockhash: Keypair.generate().publicKey.toBase58(),
    instructions: [{ programId: program, accounts: [vault, exitGuard, round, operator,
      SystemProgram.programId], data: base58(openData) }],
  } } as unknown as ParsedTransactionWithMeta["transaction"];
  const parentHash = Keypair.generate().publicKey.toBase58();
  const preDeploymentHash = Keypair.generate().publicKey.toBase58();
  const openHash = Keypair.generate().publicKey.toBase58();
  const placementHash = Keypair.generate().publicKey.toBase58();
  const nextHash = Keypair.generate().publicKey.toBase58();
  const blocks = new Map<number, Block>([
    [100, { blockhash: parentHash, previousBlockhash: preDeploymentHash, parentSlot: 99,
      transactions: [] }],
    [103, { blockhash: openHash, previousBlockhash: parentHash, parentSlot: 100,
      transactions: [{ transaction: openTransaction, meta: { err: null,
        innerInstructions: null, logMessages: null } as ParsedTransactionWithMeta["meta"] }] }],
    [105, { blockhash: placementHash, previousBlockhash: openHash, parentSlot: 103,
      transactions: [{ transaction, meta: { err: null, innerInstructions: null, logMessages: null } as
        ParsedTransactionWithMeta["meta"] }] }],
    [121, { blockhash: nextHash, previousBlockhash: placementHash, parentSlot: 105,
      transactions: [] }],
  ]);
  const accounts = new Map([
    [escrow.toBase58(), account(program, escrowData)],
    [epoch.toBase58(), account(program, epochData)],
    [binding.toBase58(), account(program, bindingData)],
    [ownerVolume.toBase58(), account(program, ownerData)],
  ]);
  // Neither Round nor BetV4 is live: both were closed. Their successful
  // signed open/placement receipts and the persistent owner record remain.
  const makeReader = (): V4ArchiveReader => ({
    async getGenesisHash() { return genesisHash; },
    async getSlot() { return 130; },
    async getFirstAvailableBlock() { return 100; },
    async getBlocks(start, end) { return [...blocks.keys()].filter((slot) => slot >= start && slot <= end); },
    async getParsedBlock(slot) { return blocks.get(slot) ?? null; },
    async getAccountInfoAndContext(address) {
      return { context: { slot: 130 }, value: accounts.get(address.toBase58()) ?? null };
    },
  });
  return { program, vault, round, escrow, epoch, binding, ownerVolume, bet, player, referrer,
    genesisHash, blocks, accounts, transaction, openTransaction, roundData, escrowData, epochData,
    bindingData, ownerData, primary: makeReader(), audit: makeReader() };
}

function archive(db: DatabaseSync, f: ReturnType<typeof fixture> & { programDataSha?: string }) {
  return new SourceOnlyReferralV4Archive({ db, primary: f.primary, audit: f.audit,
    primaryProviderId: "primary", auditProviderId: "audit", programId: f.program.toBase58(),
    vaultAddress: f.vault.toBase58(), genesisHash: f.genesisHash,
    deploymentSlot: 100, activationSlot: 101,
    reviewedProgramDataSha256: f.programDataSha ?? PIN });
}

test("V4 archive resumes and proves closed Round and BetV4 from signed receipts and owner cohort", async () => {
  const dir = mkdtempSync(join(tmpdir(), "parabola-v4-archive-"));
  const path = join(dir, "archive.sqlite");
  const f = fixture();
  let db = new DatabaseSync(path);
  try {
    let index = archive(db, f);
    assert.equal(await index.ensureThrough(110), true);
    assert.equal(index.status().coveredThroughSlot, 110);
    const digestBeforeRestart = index.coverageDigest(101, 110);
    assert.match(digestBeforeRestart ?? "", /^[0-9a-f]{64}$/);
    assert.equal(index.coverageDigest(101, 120), null, "unindexed tail cannot get a digest");
    db.close();
    db = new DatabaseSync(path);
    index = archive(db, f);
    assert.equal(await index.ensureThrough(120), true);
    assert.equal(index.coverageDigest(101, 110), digestBeforeRestart);
    assert.notEqual(index.coverageDigest(101, 120), digestBeforeRestart);
    const receipt = index.lookup(f.bet.toBase58(), 120);
    assert.deepEqual(receipt, { betAddress: f.bet.toBase58(), signature: PLACE,
      instructionIndex: 0, placementSlot: 105, roundAddress: f.round.toBase58(),
      escrowAddress: f.escrow.toBase58(), epochAddress: f.epoch.toBase58(),
      owner: f.player.toBase58(), referrer: f.referrer.toBase58(), nonce: 3n,
      stakeLamports: 10_000_000n, maxCashoutBps: 20_000 });
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM referral_v4_index_placements")
      .get() as { n: number }).n, 1);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM referral_v4_index_blocks")
      .get() as { n: number }).n, 2);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM referral_v4_index_rounds")
      .get() as { n: number }).n, 1);
    assert.equal(index.lookup(f.bet.toBase58(), 104), null);
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("V4 placement requires a successful canonical Round opener after archive activation", async () => {
  const failed = fixture();
  const failedDb = new DatabaseSync(":memory:");
  try {
    failed.blocks.get(103)!.transactions[0].meta = {
      ...failed.blocks.get(103)!.transactions[0].meta,
      err: { InstructionError: [0, "Custom"] },
    } as unknown as ParsedTransactionWithMeta["meta"];
    const index = archive(failedDb, failed);
    await assert.rejects(index.ensureThrough(110), /lacks an earlier archived canonical Round opener/);
    assert.equal(index.status().coveredThroughSlot, 103);
  } finally { failedDb.close(); }

  const old = fixture();
  const oldDb = new DatabaseSync(":memory:");
  try {
    old.blocks.get(100)!.transactions.push(old.blocks.get(103)!.transactions[0]);
    old.blocks.delete(103);
    old.blocks.get(105)!.parentSlot = 100;
    old.blocks.get(105)!.previousBlockhash = old.blocks.get(100)!.blockhash;
    const index = archive(oldDb, old);
    await assert.rejects(index.ensureThrough(110), /lacks an earlier archived canonical Round opener/,
      "an opener in the upgrade block is outside the V4 archival proof domain");
  } finally { oldDb.close(); }

  const malformed = fixture();
  const malformedDb = new DatabaseSync(":memory:");
  try {
    const instruction = malformed.openTransaction.message.instructions[0] as
      { data: string };
    const wrong = Buffer.concat([disc("global:open_round"), u64(8n), u64(115n), u64(10n)]);
    instruction.data = base58(wrong);
    const index = archive(malformedDb, malformed);
    await assert.rejects(index.ensureThrough(110), /Round opener is not canonical/);
    assert.equal(index.status().coveredThroughSlot, 100);
  } finally { malformedDb.close(); }
});

test("V4 Round receipt must precede placement, including within one finalized block", async () => {
  const sameBlock = fixture();
  const db = new DatabaseSync(":memory:");
  try {
    const opener = sameBlock.blocks.get(103)!.transactions[0];
    sameBlock.blocks.delete(103);
    const block = sameBlock.blocks.get(105)!;
    block.parentSlot = 100;
    block.previousBlockhash = sameBlock.blocks.get(100)!.blockhash;
    block.transactions.unshift(opener);
    const index = archive(db, sameBlock);
    assert.equal(await index.ensureThrough(110), true);
    assert.equal(index.lookup(sameBlock.bet.toBase58(), 110)?.roundAddress,
      sameBlock.round.toBase58());
    assert.match(index.coverageDigest(105, 110) ?? "", /^[0-9a-f]{64}$/);
  } finally { db.close(); }

  const backwards = fixture();
  const backwardsDb = new DatabaseSync(":memory:");
  try {
    const opener = backwards.blocks.get(103)!.transactions[0];
    backwards.blocks.delete(103);
    const block = backwards.blocks.get(105)!;
    block.parentSlot = 100;
    block.previousBlockhash = backwards.blocks.get(100)!.blockhash;
    block.transactions.push(opener);
    const index = archive(backwardsDb, backwards);
    await assert.rejects(index.ensureThrough(110), /lacks an earlier archived canonical Round opener/);
  } finally { backwardsDb.close(); }
});

test("V4 archive rejects dual-provider operand disagreement, omitted blocks, and pruned history", async () => {
  const f = fixture();
  const db = new DatabaseSync(":memory:");
  try {
    const index = archive(db, f);
    const real = f.audit.getParsedBlock.bind(f.audit);
    f.audit.getParsedBlock = async (slot, config) => {
      const block = await real(slot, config) as Block | null;
      if (slot !== 105 || !block) return block;
      const cloned = structuredClone(block) as Block;
      // Structured cloning does not preserve PublicKey methods; retain the
      // original instruction and only change the signed argument string.
      const original = block.transactions[0].transaction;
      const wrong = Buffer.alloc(28);
      disc("global:place_referral_bet_v4").copy(wrong);
      u64(3n).copy(wrong, 8);
      u64(11_000_000n).copy(wrong, 16);
      wrong.writeUInt32LE(20_000, 24);
      return { ...cloned, transactions: [{ ...block.transactions[0], transaction: {
        ...original, message: { ...original.message,
          instructions: [{ ...original.message.instructions[0], data: base58(wrong) }],
        },
      } }] };
    };
    await assert.rejects(index.ensureThrough(110), /signed V4 transaction differs/);
    assert.equal(index.status().coveredThroughSlot, 103);
    f.audit.getParsedBlock = real;
    const originalBlocks = f.audit.getBlocks.bind(f.audit);
    f.audit.getBlocks = async (start, end, commitment) =>
      (await originalBlocks(start, end, commitment)).filter((slot) => slot !== 105);
    await assert.rejects(index.ensureThrough(110), /produced-slot history differs/);
    f.audit.getBlocks = originalBlocks;
    f.primary.getFirstAvailableBlock = async () => 106;
    await assert.rejects(index.ensureThrough(110), /history has been pruned/);
  } finally { db.close(); }
});

test("V4 archive fails closed on wrong owner attribution, missing account, and unsigned placement", async () => {
  const f = fixture();
  const db = new DatabaseSync(":memory:");
  try {
    const index = archive(db, f);
    f.ownerData[104] ^= 1;
    await assert.rejects(index.ensureThrough(110), /owner-epoch attribution/);
    f.ownerData[104] ^= 1;
    f.accounts.delete(f.binding.toBase58());
    await assert.rejects(index.ensureThrough(110), /ReferralBinding is unavailable/);
    f.accounts.set(f.binding.toBase58(), account(f.program, f.bindingData));
    const key = f.transaction.message.accountKeys[0];
    key.signer = false;
    await assert.rejects(index.ensureThrough(110), /player signer/);
    assert.equal(index.status().coveredThroughSlot, 103);
  } finally { db.close(); }
});

test("V4 archive checkpoint rejects rollback, absent full block, and duplicate Bet PDA", async () => {
  const f = fixture();
  const db = new DatabaseSync(":memory:");
  try {
    const index = archive(db, f);
    assert.equal(await index.ensureThrough(110), true);
    const originalHash = f.blocks.get(105)!.blockhash;
    f.blocks.get(105)!.blockhash = Keypair.generate().publicKey.toBase58();
    await assert.rejects(index.ensureThrough(120), /checkpoint rolled back/);
    f.blocks.get(105)!.blockhash = originalHash;
    f.primary.getParsedBlock = async (slot) => slot === 105 ? null : f.blocks.get(slot) ?? null;
    await assert.rejects(index.ensureThrough(120), /block 105 differs/);
  } finally { db.close(); }

  const duplicate = fixture();
  const duplicateDb = new DatabaseSync(":memory:");
  try {
    const clone = { ...duplicate.transaction, signatures: ["3".repeat(88)] } as
      ParsedTransactionWithMeta["transaction"];
    duplicate.blocks.get(105)!.transactions.push({ transaction: clone,
      meta: { err: null } as ParsedTransactionWithMeta["meta"] });
    const index = archive(duplicateDb, duplicate);
    await assert.rejects(index.ensureThrough(110), ReferralV4ArchiveError);
    assert.equal(index.status().coveredThroughSlot, 103);
  } finally { duplicateDb.close(); }
});

test("V4 checkpoint compares a retained provider with dual-observed SQLite after one RPC prunes", async () => {
  const f = fixture();
  const db = new DatabaseSync(":memory:");
  try {
    const index = archive(db, f);
    assert.equal(await index.ensureThrough(110), true);
    const originalPrimary = f.primary.getParsedBlock.bind(f.primary);
    const originalAudit = f.audit.getParsedBlock.bind(f.audit);
    let prunedReads = 0;
    f.primary.getFirstAvailableBlock = async () => 106;
    f.primary.getParsedBlock = async (slot, config) => {
      if (slot === 105) { prunedReads += 1; return null; }
      return originalPrimary(slot, config);
    };
    assert.equal(await index.ensureThrough(110), true,
      "the survivor matches the checkpoint originally compared by two RPCs");
    assert.equal(prunedReads, 0, "a pruned provider is not queried for old full block data");

    const originalHash = f.blocks.get(105)!.blockhash;
    f.blocks.get(105)!.blockhash = Keypair.generate().publicKey.toBase58();
    await assert.rejects(index.ensureThrough(110), /checkpoint rolled back or changed/,
      "a retained provider cannot substitute a different finalized blockhash");
    f.blocks.get(105)!.blockhash = originalHash;

    const originalRecentBlockhash = f.transaction.message.recentBlockhash;
    f.transaction.message.recentBlockhash = Keypair.generate().publicKey.toBase58();
    await assert.rejects(index.ensureThrough(110), /checkpoint rolled back or changed/,
      "a retained provider cannot alter signed messages while keeping the blockhash");
    f.transaction.message.recentBlockhash = originalRecentBlockhash;

    f.audit.getParsedBlock = async (slot, config) =>
      slot === 105 ? null : originalAudit(slot, config);
    await assert.rejects(index.ensureThrough(110), /retained V4 archival provider lacks/,
      "an advertised surviving block must actually be retrievable");
    f.audit.getParsedBlock = originalAudit;

    f.primary.getFirstAvailableBlock = async () => 100;
    f.primary.getParsedBlock = originalPrimary;
    f.audit.getFirstAvailableBlock = async () => 106;
    f.audit.getParsedBlock = async (slot, config) =>
      slot === 105 ? null : originalAudit(slot, config);
    assert.equal(await index.ensureThrough(110), true,
      "the same checkpoint check works when the audit provider is pruned");
    f.blocks.get(105)!.blockhash = Keypair.generate().publicKey.toBase58();
    await assert.rejects(index.ensureThrough(110), /checkpoint rolled back or changed/);
  } finally { db.close(); }
});

test("V4 archive resumes after an empty window when its deployment anchor is pruned", async () => {
  const f = fixture();
  const db = new DatabaseSync(":memory:");
  try {
    const index = archive(db, f);
    assert.equal(await index.ensureThrough(102), true);
    assert.equal(index.status().lastProducedSlot, null);
    for (const reader of [f.primary, f.audit]) {
      reader.getFirstAvailableBlock = async () => 103;
      const original = reader.getParsedBlock.bind(reader);
      reader.getParsedBlock = async (slot, config) =>
        slot === 100 ? null : original(slot, config);
    }
    assert.equal(await index.ensureThrough(110), true);
    assert.equal(index.lookup(f.bet.toBase58(), 110)?.owner, f.player.toBase58());
  } finally { db.close(); }
});

test("V4 archive requires an exact reviewed deployment activation and independent providers", () => {
  const f = fixture();
  const db = new DatabaseSync(":memory:");
  try {
    assert.throws(() => new SourceOnlyReferralV4Archive({ db, primary: f.primary, audit: f.audit,
      primaryProviderId: "one", auditProviderId: "two", programId: f.program.toBase58(),
      vaultAddress: f.vault.toBase58(), genesisHash: f.genesisHash,
      deploymentSlot: 100, activationSlot: 100, reviewedProgramDataSha256: PIN }),
    /post-deployment activation pin/);
    assert.throws(() => new SourceOnlyReferralV4Archive({ db, primary: f.primary, audit: f.audit,
      primaryProviderId: "same", auditProviderId: "same", programId: f.program.toBase58(),
      vaultAddress: f.vault.toBase58(), genesisHash: f.genesisHash,
      deploymentSlot: 100, activationSlot: 101, reviewedProgramDataSha256: PIN }),
    /independent providers/);
  } finally { db.close(); }
});

test("V4 archive covers skipped slots and unrelated transaction spam without address-history pagination", async () => {
  const f = fixture();
  const block = f.blocks.get(105)!;
  const unrelated = Array.from({ length: 1000 }, (_, index) => {
    const signatureBytes = Buffer.alloc(64);
    signatureBytes.writeUInt32LE(index + 1);
    return { transaction: { signatures: [base58(signatureBytes)], message: {
      accountKeys: [{ pubkey: f.player, signer: true, writable: true }],
      recentBlockhash: f.genesisHash,
      instructions: [{ programId: SystemProgram.programId,
        accounts: [f.player], data: "1" }],
    } }, meta: { err: null } } as unknown as Block["transactions"][number];
  });
  block.transactions.unshift(...unrelated);
  const db = new DatabaseSync(":memory:");
  try {
    const index = archive(db, f);
    assert.equal(await index.ensureThrough(104), true);
    assert.equal(index.status().coveredThroughSlot, 104);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM referral_v4_index_blocks")
      .get() as { n: number }).n, 1);
    assert.equal(await index.ensureThrough(120), true);
    assert.equal((db.prepare("SELECT transaction_count FROM referral_v4_index_blocks WHERE slot = 105")
      .get() as { transaction_count: number }).transaction_count, 1001);
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM referral_v4_index_transactions")
      .get() as { n: number }).n, 2, "only program-touching signed messages need rows");
    assert.equal(index.lookup(f.bet.toBase58(), 120)?.owner, f.player.toBase58());
  } finally { db.close(); }
});

function terminalFixture(action: "settle" | "refund" = "settle") {
  const f = fixture();
  const roundTerminalSlot = action === "settle" ? 126 : 740;
  const betTerminalSlot = roundTerminalSlot + 1;
  const publicationSlot = action === "settle" ? 160 : 750;
  const exitGuard = PublicKey.findProgramAddressSync([
    Buffer.from("exit_guard"), f.vault.toBuffer(),
  ], f.program)[0];
  const vaultData = Buffer.alloc(198);
  disc("account:Vault").copy(vaultData);
  vaultData.writeUInt16LE(50, 192);
  f.accounts.set(f.vault.toBase58(), account(f.program, vaultData));
  const loader = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
  const [programDataAddress] = PublicKey.findProgramAddressSync([f.program.toBuffer()], loader);
  const programAccount = Buffer.alloc(36);
  programAccount.writeUInt32LE(2);
  programDataAddress.toBuffer().copy(programAccount, 4);
  const programData = Buffer.alloc(46);
  programData.writeUInt32LE(3);
  u64(100n).copy(programData, 4);
  const programDataSha = createHash("sha256").update(programData).digest("hex");
  f.accounts.set(f.program.toBase58(), { ...account(loader, programAccount), executable: true });
  f.accounts.set(programDataAddress.toBase58(), account(loader, programData));
  f.escrowData.writeUInt16LE(10_000, 186);
  u64(1_000_000n).copy(f.escrowData, 188);
  const settledStake = action === "settle" ? 10_000_000n : 0n;
  const fee = action === "settle" ? 50_000n : 0n;
  const gross = action === "settle" ? 100_000n : 0n;
  const pool = fee;
  const u128 = (value: bigint) => Buffer.concat([u64(value & ((1n << 64n) - 1n)),
    u64(value >> 64n)]);
  u128(settledStake).copy(f.epochData, 80);
  u64(1n).copy(f.epochData, 96);
  u128(fee).copy(f.epochData, 113);
  u128(gross).copy(f.epochData, 129);
  u64(gross).copy(f.epochData, 145);
  u64(pool).copy(f.epochData, 153);
  u64(pool).copy(f.epochData, 161);
  const summary = createHash("sha256").update("PARABOLA_REFERRAL_V4_SUMMARY_V1")
    .update(f.escrow.toBuffer()).update(u64(0n)).update(u64(120n))
    .update(f.escrowData.subarray(136, 168)).update(u128(settledStake))
    .update(u128(fee)).update(u64(gross)).update(u64(pool)).update(u64(1n)).digest();
  summary.copy(f.epochData, 169);
  f.epochData[201] = 1;
  f.epochData[202] = 1;
  u128(settledStake).copy(f.ownerData, 152);
  u128(fee).copy(f.ownerData, 168);

  const roundData = action === "settle"
    ? Buffer.concat([disc("global:reveal_round"), Buffer.alloc(32, 9)])
    : disc("global:cancel_round");
  const betData = action === "settle"
    ? Buffer.concat([disc("global:settle_referral_bet_v4"), u64(0n)])
    : disc("global:refund_referral_bet_v4");
  const publishData = Buffer.concat([disc("global:publish_referral_epoch_v4"),
    u64(0n), u64(pool)]);
  const tx = (signature: string, data: Buffer, accounts: PublicKey[]) => ({
    transaction: { signatures: [signature], message: {
      accountKeys: [{ pubkey: f.player, signer: true, writable: true }],
      recentBlockhash: f.genesisHash,
      instructions: [{ programId: f.program, accounts, data: base58(data) }],
    } } as unknown as ParsedTransactionWithMeta["transaction"],
    meta: { err: null } as ParsedTransactionWithMeta["meta"],
  });
  const next = (slot: number, parentSlot: number, previousBlockhash: string,
    transactions: Block["transactions"]): Block => ({
    blockhash: Keypair.generate().publicKey.toBase58(), previousBlockhash, parentSlot, transactions,
  });
  const terminalRound = next(roundTerminalSlot, 121, f.blocks.get(121)!.blockhash,
    [tx("5".repeat(88), roundData, [f.vault, f.round])]);
  const terminalBet = next(betTerminalSlot, roundTerminalSlot, terminalRound.blockhash,
    [tx("6".repeat(88), betData, [f.vault, exitGuard, f.round, f.bet, f.escrow,
      f.epoch, f.ownerVolume, f.player])]);
  const publication = next(publicationSlot, betTerminalSlot, terminalBet.blockhash,
    [tx("7".repeat(88), publishData, [f.escrow, f.epoch])]);
  const lookahead = next(publicationSlot + 5, publicationSlot, publication.blockhash, []);
  f.blocks.set(roundTerminalSlot, terminalRound);
  f.blocks.set(betTerminalSlot, terminalBet);
  f.blocks.set(publicationSlot, publication);
  f.blocks.set(publicationSlot + 5, lookahead);
  f.primary.getSlot = async () => publicationSlot + 10;
  f.audit.getSlot = async () => publicationSlot + 10;
  for (const reader of [f.primary, f.audit]) {
    const accountRead = reader.getAccountInfoAndContext.bind(reader);
    reader.getAccountInfoAndContext = async (address, commitment) => {
      const result = await accountRead(address, commitment);
      return { ...result, context: { ...result.context, slot: publicationSlot + 10 } };
    };
  }
  return { ...f, roundTerminalSlot, betTerminalSlot, publicationSlot, terminalBet,
    publication, tx, programDataSha, programData };
}

function mixedPlayFixture(action: "settle" | "refund" = "settle") {
  const f = terminalFixture(action);
  const delegate = Keypair.generate().publicKey;
  const sponsor = Keypair.generate().publicKey;
  const [play, playBump] = PublicKey.findProgramAddressSync([
    Buffer.from("play"), f.player.toBuffer(),
  ], f.program);
  const [session] = PublicKey.findProgramAddressSync([
    Buffer.from("play_session"), f.player.toBuffer(),
  ], f.program);
  const [playBet] = PublicKey.findProgramAddressSync([
    Buffer.from("play_bet_v4"), f.round.toBuffer(), f.player.toBuffer(),
  ], f.program);
  const [router] = PublicKey.findProgramAddressSync([
    Buffer.from("referral_router_v4"), f.vault.toBuffer(),
  ], f.program);
  const playData = Buffer.alloc(81);
  disc("account:PlayAccount").copy(playData);
  f.player.toBuffer().copy(playData, 8);
  playData[80] = playBump;
  f.accounts.set(play.toBase58(), account(f.program, playData));
  const placementData = Buffer.concat([
    disc("global:place_referral_play_bet_v4"), u64(10_000_000n),
    Buffer.from([0x20, 0x4e, 0, 0]),
  ]);
  f.blocks.get(105)!.transactions.push({
    transaction: { signatures: ["8".repeat(88)], message: {
      accountKeys: [
        { pubkey: delegate, signer: true, writable: false },
        { pubkey: sponsor, signer: true, writable: true },
      ],
      recentBlockhash: f.genesisHash,
      instructions: [{ programId: f.program,
        accounts: [f.vault, f.round, play, session, router, f.escrow, f.epoch,
          f.binding, f.referrer, f.ownerVolume, playBet, delegate, sponsor,
          SystemProgram.programId], data: base58(placementData) }],
    } } as unknown as ParsedTransactionWithMeta["transaction"],
    meta: { err: null } as ParsedTransactionWithMeta["meta"],
  });
  const [guard] = PublicKey.findProgramAddressSync([
    Buffer.from("exit_guard"), f.vault.toBuffer(),
  ], f.program);
  const terminalData = action === "settle"
    ? Buffer.concat([disc("global:settle_referral_play_bet_v4"), u64(0n)])
    : disc("global:refund_referral_play_bet_v4");
  f.terminalBet.transactions.push(f.tx("B".repeat(88), terminalData,
    [f.vault, guard, f.round, playBet, play, f.escrow, f.epoch, f.ownerVolume]));
  const settled = action === "settle" ? 20_000_000n : 0n;
  const fee = action === "settle" ? 100_000n : 0n;
  const gross = action === "settle" ? 200_000n : 0n;
  const u128 = (value: bigint) => Buffer.concat([u64(value & ((1n << 64n) - 1n)),
    u64(value >> 64n)]);
  u128(settled).copy(f.epochData, 80);
  u128(fee).copy(f.epochData, 113);
  u128(gross).copy(f.epochData, 129);
  u64(gross).copy(f.epochData, 145);
  u64(fee).copy(f.epochData, 153);
  u64(fee).copy(f.epochData, 161);
  u128(settled).copy(f.ownerData, 152);
  u128(fee).copy(f.ownerData, 168);
  const summary = createHash("sha256").update("PARABOLA_REFERRAL_V4_SUMMARY_V1")
    .update(f.escrow.toBuffer()).update(u64(0n)).update(u64(120n))
    .update(f.escrowData.subarray(136, 168)).update(u128(settled))
    .update(u128(fee)).update(u64(gross)).update(u64(fee)).update(u64(1n)).digest();
  summary.copy(f.epochData, 169);
  const publishedInstruction = f.publication.transactions[0].transaction.message.instructions[0] as
    { data: string };
  publishedInstruction.data = base58(Buffer.concat([
    disc("global:publish_referral_epoch_v4"), u64(0n), u64(fee),
  ]));
  return { ...f, play, playBet, delegate, sponsor };
}

test("V4 mixed wallet and Play Balance replay shares owner counters after PlayBetV4 rent recovery", async () => {
  const f = mixedPlayFixture("settle");
  const db = new DatabaseSync(":memory:");
  try {
    const index = archive(db, f);
    assert.equal(await index.ensureThrough(f.publicationSlot), true);
    const play = index.lookupPlay(f.playBet.toBase58(), f.publicationSlot);
    assert.equal(play?.owner, f.player.toBase58());
    assert.equal(play?.playAddress, f.play.toBase58());
    assert.equal(play?.delegate, f.delegate.toBase58());
    assert.equal(play?.sponsor, f.sponsor.toBase58());
    const proof = await index.replayPublishedEpoch(f.escrow.toBase58(),
      f.epoch.toBase58(), f.publicationSlot);
    assert.equal(proof.placementCount, 2);
    assert.equal(proof.settlementCount, 2);
    assert.equal(proof.settledStakeLamports, 20_000_000n);
    assert.equal(proof.earnedProtocolFeesLamports, 100_000n);
    assert.equal(proof.owners.length, 1);
    assert.equal(proof.owners[0].owner, f.player.toBase58());
    assert.equal(proof.poolLamports, 100_000n);
  } finally { db.close(); }
});

test("V4 mixed replay excludes Play Balance refunds and rejects a duplicate or wrong terminal kind", async () => {
  const refunded = mixedPlayFixture("refund");
  const db = new DatabaseSync(":memory:");
  try {
    const index = archive(db, refunded);
    await index.ensureThrough(refunded.publicationSlot);
    const proof = await index.replayPublishedEpoch(refunded.escrow.toBase58(),
      refunded.epoch.toBase58(), refunded.publicationSlot);
    assert.equal(proof.refundCount, 2);
    assert.equal(proof.refundedStakeLamports, 20_000_000n);
    assert.equal(proof.settledStakeLamports, 0n);
    assert.equal(proof.poolLamports, 0n);
  } finally { db.close(); }

  const duplicate = mixedPlayFixture("settle");
  duplicate.terminalBet.transactions.push(duplicate.tx("C".repeat(88),
    Buffer.concat([disc("global:settle_referral_play_bet_v4"), u64(0n)]),
    [duplicate.vault, PublicKey.findProgramAddressSync([
      Buffer.from("exit_guard"), duplicate.vault.toBuffer(),
    ], duplicate.program)[0], duplicate.round, duplicate.playBet, duplicate.play,
      duplicate.escrow, duplicate.epoch, duplicate.ownerVolume]));
  const duplicateDb = new DatabaseSync(":memory:");
  try {
    const index = archive(duplicateDb, duplicate);
    await index.ensureThrough(duplicate.publicationSlot);
    await assert.rejects(index.replayPublishedEpoch(duplicate.escrow.toBase58(),
      duplicate.epoch.toBase58(), duplicate.publicationSlot), /duplicate/);
  } finally { duplicateDb.close(); }

  const wrong = mixedPlayFixture("settle");
  (wrong.terminalBet.transactions[1].transaction.message.instructions[0] as { data: string }).data =
    base58(Buffer.concat([disc("global:settle_referral_bet_v4"), u64(0n)]));
  const wrongDb = new DatabaseSync(":memory:");
  try {
    const index = archive(wrongDb, wrong);
    await index.ensureThrough(wrong.publicationSlot);
    await assert.rejects(index.replayPublishedEpoch(wrong.escrow.toBase58(),
      wrong.epoch.toBase58(), wrong.publicationSlot), /kind contradicts placement/);
  } finally { wrongDb.close(); }
});

test("V4 Play archive fails closed on unsigned delegate and missing refunded placement receipt", async () => {
  const unsigned = mixedPlayFixture("refund");
  const accountKeys = unsigned.blocks.get(105)!.transactions[1].transaction.message.accountKeys as
    Array<{ pubkey: PublicKey; signer: boolean; writable: boolean }>;
  accountKeys[0].signer = false;
  const unsignedDb = new DatabaseSync(":memory:");
  try {
    const index = archive(unsignedDb, unsigned);
    await assert.rejects(index.ensureThrough(unsigned.publicationSlot),
      /delegate\/sponsor signers are invalid/);
  } finally { unsignedDb.close(); }

  const removed = mixedPlayFixture("refund");
  const removedDb = new DatabaseSync(":memory:");
  try {
    const index = archive(removedDb, removed);
    await index.ensureThrough(removed.publicationSlot);
    removedDb.prepare("DELETE FROM referral_v4_index_play_placements WHERE bet_address = ?")
      .run(removed.playBet.toBase58());
    await assert.rejects(index.replayPublishedEpoch(removed.escrow.toBase58(),
      removed.epoch.toBase58(), removed.publicationSlot),
    /placement|receipt/);
  } finally { removedDb.close(); }
});

test("V4 terminal replay reconciles a settled cohort after closed BetV4", async () => {
  const f = terminalFixture("settle");
  const db = new DatabaseSync(":memory:");
  try {
    const index = archive(db, f);
    assert.equal(await index.ensureThrough(f.publicationSlot), true);
    const proof = await index.replayPublishedEpoch(f.escrow.toBase58(), f.epoch.toBase58(),
      f.publicationSlot);
    assert.equal(proof.placementCount, 1);
    assert.equal(proof.settlementCount, 1);
    assert.equal(proof.refundCount, 0);
    assert.equal(proof.settledStakeLamports, 10_000_000n);
    assert.equal(proof.earnedProtocolFeesLamports, 50_000n);
    assert.equal(proof.poolLamports, 50_000n);
    assert.equal(proof.openPendingBets, 0);
    assert.equal(proof.owners[0].settledStakeLamports, 10_000_000n);
    assert.match(proof.replayDigest, /^[0-9a-f]{64}$/);
    assert.notEqual(proof.replayDigest, proof.coverageDigest,
      "terminal proof uses a distinct digest domain");
  } finally { db.close(); }
});

test("V4 terminal replay excludes cancelled/refunded stake and earned fees", async () => {
  const f = terminalFixture("refund");
  const db = new DatabaseSync(":memory:");
  try {
    const index = archive(db, f);
    assert.equal(await index.ensureThrough(f.publicationSlot), true);
    const proof = await index.replayPublishedEpoch(f.escrow.toBase58(), f.epoch.toBase58(),
      f.publicationSlot);
    assert.equal(proof.settlementCount, 0);
    assert.equal(proof.refundCount, 1);
    assert.equal(proof.settledStakeLamports, 0n);
    assert.equal(proof.refundedStakeLamports, 10_000_000n);
    assert.equal(proof.earnedProtocolFeesLamports, 0n);
    assert.equal(proof.poolLamports, 0n);
    assert.equal(proof.owners[0].refundedStakeLamports, 10_000_000n);
  } finally { db.close(); }
});

test("V4 terminal replay reconciles two owners with separate winning and losing fee shares", async () => {
  const f = terminalFixture("settle");
  const other = Keypair.generate().publicKey;
  const otherReferrer = Keypair.generate().publicKey;
  const [binding, bindingBump] = PublicKey.findProgramAddressSync([
    Buffer.from("referral_binding"), other.toBuffer(),
  ], f.program);
  const [ownerVolume, ownerBump] = PublicKey.findProgramAddressSync([
    Buffer.from("referral_owner_epoch_v4"), f.escrow.toBuffer(), u64(0n), other.toBuffer(),
  ], f.program);
  const [otherBet] = PublicKey.findProgramAddressSync([
    Buffer.from("bet_v4"), f.round.toBuffer(), other.toBuffer(), u64(4n),
  ], f.program);
  const [router] = PublicKey.findProgramAddressSync([
    Buffer.from("referral_router_v4"), f.vault.toBuffer(),
  ], f.program);
  const bindingData = Buffer.alloc(81);
  disc("account:ReferralBinding").copy(bindingData);
  other.toBuffer().copy(bindingData, 8);
  otherReferrer.toBuffer().copy(bindingData, 40);
  u64(102n).copy(bindingData, 72);
  bindingData[80] = bindingBump;
  f.accounts.set(binding.toBase58(), account(f.program, bindingData));
  const ownerData = Buffer.alloc(OWNER_EPOCH_VOLUME_V4_ACCOUNT_BYTES);
  disc("account:OwnerEpochVolumeV4").copy(ownerData);
  f.escrow.toBuffer().copy(ownerData, 8);
  f.epoch.toBuffer().copy(ownerData, 40);
  other.toBuffer().copy(ownerData, 72);
  otherReferrer.toBuffer().copy(ownerData, 104);
  u64(20_000_000n).copy(ownerData, 152);
  ownerData[201] = ownerBump;
  f.accounts.set(ownerVolume.toBase58(), account(f.program, ownerData));
  const placementData = Buffer.concat([disc("global:place_referral_bet_v4"),
    u64(4n), u64(20_000_000n), Buffer.from([0x20, 0x4e, 0, 0])]);
  const placeInstruction = { programId: f.program,
    accounts: [f.vault, f.round, router, f.escrow, f.epoch, binding, otherReferrer,
      ownerVolume, otherBet, other, SystemProgram.programId], data: base58(placementData) };
  f.blocks.get(105)!.transactions.push({
    transaction: { signatures: ["9".repeat(88)], message: {
      accountKeys: [{ pubkey: other, signer: true, writable: true }],
      recentBlockhash: f.genesisHash,
      instructions: [placeInstruction],
    } } as unknown as ParsedTransactionWithMeta["transaction"],
    meta: { err: null } as ParsedTransactionWithMeta["meta"],
  });
  const [exitGuard] = PublicKey.findProgramAddressSync([
    Buffer.from("exit_guard"), f.vault.toBuffer(),
  ], f.program);
  f.terminalBet.transactions.push(f.tx("A".repeat(88),
    Buffer.concat([disc("global:settle_referral_bet_v4"), u64(40_000_000n)]),
    [f.vault, exitGuard, f.round, otherBet, f.escrow, f.epoch, ownerVolume, other]));
  const u128 = (value: bigint) => Buffer.concat([u64(value & ((1n << 64n) - 1n)),
    u64(value >> 64n)]);
  u128(30_000_000n).copy(f.epochData, 80);
  u64(2n).copy(f.epochData, 96);
  u128(300_000n).copy(f.epochData, 129);
  u64(300_000n).copy(f.epochData, 145);
  const summary = createHash("sha256").update("PARABOLA_REFERRAL_V4_SUMMARY_V1")
    .update(f.escrow.toBuffer()).update(u64(0n)).update(u64(120n))
    .update(f.escrowData.subarray(136, 168)).update(u128(30_000_000n))
    .update(u128(50_000n)).update(u64(300_000n)).update(u64(50_000n))
    .update(u64(2n)).digest();
  summary.copy(f.epochData, 169);
  const db = new DatabaseSync(":memory:");
  try {
    const index = archive(db, f);
    await index.ensureThrough(f.publicationSlot);
    const proof = await index.replayPublishedEpoch(f.escrow.toBase58(), f.epoch.toBase58(),
      f.publicationSlot);
    assert.equal(proof.placementCount, 2);
    assert.equal(proof.settlementCount, 2);
    assert.equal(proof.settledStakeLamports, 30_000_000n);
    assert.equal(proof.earnedProtocolFeesLamports, 50_000n);
    assert.equal(proof.owners.length, 2);
    assert.equal(proof.owners.find((entry) => entry.owner === other.toBase58())
      ?.earnedProtocolFeesLamports, 0n);
    assert.equal(proof.owners.find((entry) => entry.owner === f.player.toBase58())
      ?.earnedProtocolFeesLamports, 50_000n);
  } finally { db.close(); }
});

test("V4 terminal replay rejects cancellation mismatch, duplicate action, and missing publication", async () => {
  const mismatch = terminalFixture("refund");
  const mismatchDb = new DatabaseSync(":memory:");
  try {
    const betInstruction = mismatch.blocks.get(mismatch.betTerminalSlot)!
      .transactions[0].transaction.message.instructions[0] as { data: string };
    betInstruction.data = base58(Buffer.concat([
      disc("global:settle_referral_bet_v4"), u64(0n),
    ]));
    const index = archive(mismatchDb, mismatch);
    await index.ensureThrough(mismatch.publicationSlot);
    await assert.rejects(index.replayPublishedEpoch(mismatch.escrow.toBase58(),
      mismatch.epoch.toBase58(), mismatch.publicationSlot), /contradicts cancellation/);
  } finally { mismatchDb.close(); }

  const duplicate = terminalFixture("settle");
  const duplicateDb = new DatabaseSync(":memory:");
  try {
    duplicate.terminalBet.transactions.push(duplicate.tx("8".repeat(88),
      Buffer.concat([disc("global:settle_referral_bet_v4"), u64(0n)]),
      [duplicate.vault, PublicKey.findProgramAddressSync([
        Buffer.from("exit_guard"), duplicate.vault.toBuffer(),
      ], duplicate.program)[0], duplicate.round, duplicate.bet, duplicate.escrow,
      duplicate.epoch, duplicate.ownerVolume, duplicate.player]));
    const index = archive(duplicateDb, duplicate);
    await index.ensureThrough(duplicate.publicationSlot);
    await assert.rejects(index.replayPublishedEpoch(duplicate.escrow.toBase58(),
      duplicate.epoch.toBase58(), duplicate.publicationSlot), /duplicate, misattributed/);
  } finally { duplicateDb.close(); }

  const missing = terminalFixture("settle");
  const missingDb = new DatabaseSync(":memory:");
  try {
    missing.publication.transactions.length = 0;
    const index = archive(missingDb, missing);
    await index.ensureThrough(missing.publicationSlot);
    await assert.rejects(index.replayPublishedEpoch(missing.escrow.toBase58(),
      missing.epoch.toBase58(), missing.publicationSlot), /lacks a placement, terminal action, or exact publication/);
  } finally { missingDb.close(); }
});

test("V4 terminal replay rejects missing terminal and a publisher-supplied wrong pool", async () => {
  const missing = terminalFixture("settle");
  const missingDb = new DatabaseSync(":memory:");
  try {
    missing.terminalBet.transactions.length = 0;
    const index = archive(missingDb, missing);
    await index.ensureThrough(missing.publicationSlot);
    await assert.rejects(index.replayPublishedEpoch(missing.escrow.toBase58(),
      missing.epoch.toBase58(), missing.publicationSlot), /lacks a placement, terminal action/);
  } finally { missingDb.close(); }

  const wrongPool = terminalFixture("settle");
  const wrongPoolDb = new DatabaseSync(":memory:");
  try {
    const instruction = wrongPool.publication.transactions[0].transaction.message
      .instructions[0] as { data: string };
    instruction.data = base58(Buffer.concat([disc("global:publish_referral_epoch_v4"),
      u64(0n), u64(49_999n)]));
    const index = archive(wrongPoolDb, wrongPool);
    await index.ensureThrough(wrongPool.publicationSlot);
    await assert.rejects(index.replayPublishedEpoch(wrongPool.escrow.toBase58(),
      wrongPool.epoch.toBase58(), wrongPool.publicationSlot), /totals, pool, or summary/);
  } finally { wrongPoolDb.close(); }
});

test("V4 replay rejects counter and live checkpoint changes but survives pruned old history", async () => {
  const f = terminalFixture("settle");
  const db = new DatabaseSync(":memory:");
  try {
    const index = archive(db, f);
    await index.ensureThrough(f.publicationSlot);
    f.ownerData[168] ^= 1;
    await assert.rejects(index.replayPublishedEpoch(f.escrow.toBase58(), f.epoch.toBase58(),
      f.publicationSlot), /owner counters differ/);
    f.ownerData[168] ^= 1;
    const realAudit = f.audit.getParsedBlock.bind(f.audit);
    f.audit.getParsedBlock = async (slot, config) => {
      if (slot !== f.publicationSlot) return realAudit(slot, config);
      const block = await realAudit(slot, config) as Block;
      const original = block.transactions[0].transaction;
      return { ...block, transactions: [{ ...block.transactions[0], transaction: {
        ...original, message: { ...original.message,
          instructions: [{ ...original.message.instructions[0], data: base58(
            Buffer.concat([disc("global:publish_referral_epoch_v4"), u64(0n), u64(49_999n)])) }],
        },
      } }] };
    };
    await assert.rejects(index.replayPublishedEpoch(f.escrow.toBase58(), f.epoch.toBase58(),
      f.publicationSlot), /signed V4 transaction differs/);
    f.audit.getParsedBlock = realAudit;
    for (const reader of [f.primary, f.audit]) {
      reader.getFirstAvailableBlock = async () => f.publicationSlot + 1;
      reader.getParsedBlock = async () => null;
    }
    const proof = await index.replayPublishedEpoch(f.escrow.toBase58(),
      f.epoch.toBase58(), f.publicationSlot);
    assert.equal(proof.poolLamports, 50_000n);
  } finally { db.close(); }
});

test("V4 terminal replay rejects a changed ProgramData pin or genesis", async () => {
  const f = terminalFixture("settle");
  const db = new DatabaseSync(":memory:");
  try {
    const index = archive(db, f);
    await index.ensureThrough(f.publicationSlot);
    f.programData[45] = 1;
    await assert.rejects(index.replayPublishedEpoch(f.escrow.toBase58(), f.epoch.toBase58(),
      f.publicationSlot), /ProgramData hash/);
    f.programData[45] = 0;
    f.audit.getGenesisHash = async () => Keypair.generate().publicKey.toBase58();
    await assert.rejects(index.replayPublishedEpoch(f.escrow.toBase58(), f.epoch.toBase58(),
      f.publicationSlot), /pinned genesis/);
  } finally { db.close(); }
});

function longGapFixture() {
  const f = terminalFixture("settle");
  const oldPublicationSlot = f.publicationSlot;
  const publicationSlot = 60_160;
  const lookahead = f.blocks.get(oldPublicationSlot + 5)!;
  f.blocks.delete(oldPublicationSlot);
  f.blocks.delete(oldPublicationSlot + 5);
  f.blocks.set(publicationSlot, f.publication);
  f.blocks.set(publicationSlot + 5, { ...lookahead, parentSlot: publicationSlot });
  for (const reader of [f.primary, f.audit]) {
    reader.getSlot = async () => publicationSlot + 10;
    const accountRead = reader.getAccountInfoAndContext.bind(reader);
    reader.getAccountInfoAndContext = async (address, commitment) => {
      const value = await accountRead(address, commitment);
      return { ...value, context: { ...value.context, slot: publicationSlot + 10 } };
    };
  }
  return { ...f, publicationSlot };
}

async function indexLongGap(index: SourceOnlyReferralV4Archive, target: number) {
  let covered = index.status().coveredThroughSlot;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (await index.ensureThrough(target)) return;
    const next = index.status().coveredThroughSlot;
    assert.ok(next > covered, "each complete dual-provider window must advance coverage");
    covered = next;
  }
  assert.fail("long-gap fixture did not finish indexing");
}

test("V4 journal replays a 60,000-slot sparse gap after both providers prune it", async () => {
  const f = longGapFixture();
  const dir = mkdtempSync(join(tmpdir(), "parabola-v4-long-journal-"));
  const path = join(dir, "journal.sqlite");
  let db = new DatabaseSync(path);
  try {
    let index = archive(db, f);
    await indexLongGap(index, 59_999);
    const realAuditBlocks = f.audit.getBlocks.bind(f.audit);
    f.audit.getBlocks = async (start, end, commitment) =>
      (await realAuditBlocks(start, end, commitment))
        .filter((slot) => slot !== f.publicationSlot);
    await assert.rejects(index.ensureThrough(f.publicationSlot),
      /produced-slot history differs between providers/);
    assert.equal(index.status().coveredThroughSlot, 59_999);
    f.audit.getBlocks = realAuditBlocks;
    const realAuditBlock = f.audit.getParsedBlock.bind(f.audit);
    f.audit.getParsedBlock = async (slot, config) => {
      if (slot !== f.publicationSlot) return realAuditBlock(slot, config);
      const block = await realAuditBlock(slot, config) as Block;
      const original = block.transactions[0].transaction;
      return { ...block, transactions: [{ ...block.transactions[0], transaction: {
        ...original, message: { ...original.message,
          instructions: [{ ...original.message.instructions[0], data: base58(
            Buffer.concat([disc("global:publish_referral_epoch_v4"), u64(0n), u64(49_999n)])) }],
        },
      } }] };
    };
    await assert.rejects(index.ensureThrough(f.publicationSlot),
      /signed V4 transaction differs/);
    assert.equal(index.status().coveredThroughSlot, 59_999);
    f.audit.getParsedBlock = realAuditBlock;
    await indexLongGap(index, f.publicationSlot);
    const windows = (db.prepare("SELECT COUNT(*) AS n FROM referral_v4_index_coverage_windows")
      .get() as { n: number }).n;
    assert.ok(windows > 30, "the long empty span is covered by durable windows");
    for (const reader of [f.primary, f.audit]) {
      reader.getFirstAvailableBlock = async () => f.publicationSlot + 1;
      reader.getParsedBlock = async () => null;
      reader.getBlocks = async () => [];
    }
    db.close();
    db = new DatabaseSync(path);
    index = archive(db, f);
    const proof = await index.replayPublishedEpoch(f.escrow.toBase58(),
      f.epoch.toBase58(), f.publicationSlot);
    assert.equal(proof.coveredFromSlot, 101);
    assert.equal(proof.settlementCount, 1);
    assert.equal(proof.poolLamports, 50_000n);
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("V4 journal fails closed when retention passes an unindexed window", async () => {
  const f = longGapFixture();
  const db = new DatabaseSync(":memory:");
  try {
    const index = archive(db, f);
    await indexLongGap(index, 10_100);
    for (const reader of [f.primary, f.audit]) {
      reader.getFirstAvailableBlock = async () => 20_000;
    }
    await assert.rejects(index.ensureThrough(f.publicationSlot),
      /history has been pruned/);
    assert.equal(index.status().coveredThroughSlot, 10_100);
    await assert.rejects(index.replayPublishedEpoch(f.escrow.toBase58(),
      f.epoch.toBase58(), f.publicationSlot), /completely indexed publication slot/);
  } finally { db.close(); }
});

test("V4 journal detects removed coverage windows and modified signed receipts", async () => {
  const f = longGapFixture();
  const db = new DatabaseSync(":memory:");
  try {
    const index = archive(db, f);
    await indexLongGap(index, f.publicationSlot);
    const window = db.prepare("SELECT namespace,start_slot FROM referral_v4_index_coverage_windows " +
      "WHERE produced_count = 0 ORDER BY start_slot LIMIT 1")
      .get() as { namespace: string; start_slot: number };
    db.exec("BEGIN");
    db.prepare("DELETE FROM referral_v4_index_coverage_windows WHERE namespace = ? " +
      "AND start_slot = ?").run(window.namespace, window.start_slot);
    await assert.rejects(index.replayPublishedEpoch(f.escrow.toBase58(),
      f.epoch.toBase58(), f.publicationSlot), /coverage window/);
    db.exec("ROLLBACK");
    db.exec("BEGIN");
    db.prepare("DELETE FROM referral_v4_index_coverage_windows WHERE start_slot = ?")
      .run(101);
    await assert.rejects(index.replayPublishedEpoch(f.escrow.toBase58(),
      f.epoch.toBase58(), f.publicationSlot), /coverage window/,
      "coverage before the first bet is also required");
    db.exec("ROLLBACK");
    db.exec("BEGIN");
    db.prepare("DELETE FROM referral_v4_index_blocks WHERE slot = ?").run(121);
    await assert.rejects(index.replayPublishedEpoch(f.escrow.toBase58(),
      f.epoch.toBase58(), f.publicationSlot), /produced-slot window differs/);
    db.exec("ROLLBACK");
    db.exec("BEGIN");
    db.prepare("UPDATE referral_v4_index_signed_messages SET signed_shape = '{}' " +
      "WHERE signature = ?").run("6".repeat(88));
    await assert.rejects(index.replayPublishedEpoch(f.escrow.toBase58(),
      f.epoch.toBase58(), f.publicationSlot), /signed message hash differs/);
    db.exec("ROLLBACK");
    const proof = await index.replayPublishedEpoch(f.escrow.toBase58(),
      f.epoch.toBase58(), f.publicationSlot);
    assert.equal(proof.poolLamports, 50_000n);
  } finally { db.close(); }
});
