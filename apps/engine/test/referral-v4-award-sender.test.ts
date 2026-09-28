import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { Keypair, PublicKey, Transaction, TransactionInstruction,
  type Connection } from "@solana/web3.js";
import { SourceOnlyV4AwardSender, bootstrapV4AwardJournal }
  from "../src/referral-v4-award-sender.ts";
import { base58 } from "../src/referral-v4-sponsor-absence.ts";
import type { SourceOnlyV4AwardKeeper, V4AwardAction }
  from "../src/referral-v4-award-keeper.ts";

const program = new PublicKey("9gVRGtjJ6kcP7d86Xy9ZdfCNqnKyz79PEANBmbqZogcB");
const hash = (name: string) => createHash("sha256").update(name).digest();
const u64 = (value: bigint) => { const bytes = Buffer.alloc(8); bytes.writeBigUInt64LE(value); return bytes; };

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "parabola-award-"));
  const journalPath = join(directory, "keeper.sqlite");
  const payer = Keypair.generate();
  const campaignIdHash = hash("award-campaign");
  const escrow = PublicKey.findProgramAddressSync([
    Buffer.from("referral_escrow_v4"), campaignIdHash,
  ], program)[0];
  const epoch = PublicKey.findProgramAddressSync([
    Buffer.from("referral_epoch_v4"), escrow.toBuffer(), u64(0n),
  ], program)[0];
  const id = { programId: program.toBase58(), genesisHash: "localnet-award-sender-identity",
    programDataSha256: "a".repeat(64), idlSha256: "b".repeat(64),
    escrow: escrow.toBase58(), payer: payer.publicKey.toBase58() };
  bootstrapV4AwardJournal(journalPath, id);
  const instruction = new TransactionInstruction({ programId: program,
    keys: [escrow, epoch].map((pubkey) => ({ pubkey,
      isWritable: true, isSigner: false })),
    data: Buffer.concat([hash("global:publish_referral_epoch_v4").subarray(0, 8),
      u64(0n), u64(1_000_000n)]) });
  const action: V4AwardAction = { kind: "publish", epochIndex: 0n,
    expectedPool: 1_000_000n, instruction };
  let prepareCalls = 0;
  let deploymentCalls = 0;
  let height = 400;
  type Receipt = { confirmationStatus: "finalized"; slot: number;
    err: null | object } | null;
  let receipt: Receipt = null;
  let auditReceipt: Receipt | undefined;
  let sends = 0;
  let throwSend = true;
  let floorMismatch = false;
  const bytes: Buffer[] = [];
  const planner = { program, escrow,
    async prepare(index: bigint, minSlot: number) {
      prepareCalls++;
      assert.equal(index, 0n);
      assert.equal(minSlot, 300);
      return action;
    },
  } as unknown as Pick<SourceOnlyV4AwardKeeper, "program" | "escrow" | "prepare">;
  const blockhash = Keypair.generate().publicKey.toBase58();
  const rpc = (endpoint: string, audit = false) => ({ rpcEndpoint: endpoint,
    getLatestBlockhashAndContext: async () => ({ context: { slot: 300 },
      value: { blockhash, lastValidBlockHeight: 500 } }),
    getBalance: async () => 2_000_000,
    getBlockHeight: async () => height,
    getSlot: async () => 300,
    getBlocks: async () => [300],
    getBlock: async () => ({ blockhash: audit && floorMismatch
      ? Keypair.generate().publicKey.toBase58() : blockhash,
      previousBlockhash: blockhash,
      parentSlot: 299, blockHeight: 399 }),
    getSignatureStatuses: async () => ({ context: { slot: 530 },
      value: [audit ? auditReceipt ?? receipt : receipt] }),
  }) as unknown as Connection;
  const providers = [rpc("http://127.0.0.1:8899"),
    rpc("http://127.0.0.1:8898", true)] as const;
  const transport = { async sendRawTransaction(raw: Uint8Array) {
    sends++;
    bytes.push(Buffer.from(raw));
    if (throwSend) throw new Error("RPC timeout after accepting bytes");
    const signature = Transaction.from(Buffer.from(raw)).signature;
    assert.ok(signature);
    return base58(signature);
  } };
  const open = () => SourceOnlyV4AwardSender.open({ journalPath,
    identity: id, payer, planner, providers, transport,
    assertDeployment: async () => { deploymentCalls++; },
    network: "localnet" });
  const cleanup = () => rmSync(directory, { recursive: true, force: true });
  return { journalPath, open, cleanup, bytes, action,
    setReceipt: (value: typeof receipt) => { receipt = value; },
    setAuditReceipt: (value: typeof receipt) => { auditReceipt = value; },
    setHeight: (value: number) => { height = value; },
    setFloorMismatch: () => { floorMismatch = true; },
    allowSend: () => { throwSend = false; },
    counts: () => ({ prepareCalls, deploymentCalls, sends }),
  };
}

test("award sender saves one signature before an ambiguous send and retries exact bytes after restart",
  async () => {
    const f = fixture();
    try {
      const first = f.open();
      const unknown = await first.runOnce(0n);
      assert.equal(unknown.kind, "submission_unknown");
      assert.equal(f.counts().prepareCalls, 1);
      const db = new DatabaseSync(f.journalPath, { readOnly: true });
      try {
        assert.deepEqual({ ...db.prepare(`SELECT finalized_floor_slot,
          finalized_floor_height,finalized_floor_hash FROM award_attempts`)
          .get() }, { finalized_floor_slot: 300,
          finalized_floor_height: 399,
          finalized_floor_hash: Transaction.from(f.bytes[0]).recentBlockhash });
      } finally { db.close(); }
      await first.close();
      f.allowSend();
      const restarted = f.open();
      const retry = await restarted.runOnce(0n);
      assert.equal(retry.kind, "submitted");
      assert.equal(retry.signature, unknown.signature);
      assert.equal(f.counts().prepareCalls, 1,
        "restart must not sign a second award while the first is unresolved");
      assert.deepEqual(f.bytes[1], f.bytes[0]);
      f.setReceipt({ confirmationStatus: "finalized", slot: 450, err: null });
      const settled = await restarted.runOnce(0n);
      assert.equal(settled.kind, "finalized_success");
      assert.equal(settled.signature, unknown.signature);
      assert.equal(f.counts().sends, 2);
      await restarted.close();
    } finally { f.cleanup(); }
  });

test("expired unknown award signature halts instead of paying with a new signature", async () => {
  const f = fixture();
  try {
    const sender = f.open();
    assert.equal((await sender.runOnce(0n)).kind, "submission_unknown");
    f.setHeight(501);
    await assert.rejects(sender.runOnce(0n), /checked archival absence/);
    assert.equal(f.counts().prepareCalls, 1);
    await sender.close();
    const restarted = f.open();
    await assert.rejects(restarted.runOnce(0n), /requires review/);
    assert.equal(f.counts().sends, 1);
    await restarted.close();
  } finally { f.cleanup(); }
});

test("a changed signed journal transaction is rejected before restart can send", async () => {
  const f = fixture();
  try {
    const sender = f.open();
    assert.equal((await sender.runOnce(0n)).kind, "submission_unknown");
    await sender.close();
    const db = new DatabaseSync(f.journalPath);
    try {
      const saved = db.prepare("SELECT signed_transaction FROM award_attempts")
        .get() as { signed_transaction: Uint8Array };
      const damaged = Buffer.from(saved.signed_transaction);
      damaged[damaged.length - 1] ^= 1;
      db.prepare("UPDATE award_attempts SET signed_transaction=?").run(damaged);
    } finally { db.close(); }
    assert.throws(() => f.open(), /persisted signed award/);
    assert.equal(f.counts().sends, 1);
  } finally { f.cleanup(); }
});

test("award sender refuses a changed planner instruction before signing", async () => {
  const f = fixture();
  try {
    f.action.instruction.keys[0].pubkey = Keypair.generate().publicKey;
    const sender = f.open();
    await assert.rejects(sender.runOnce(0n), /planner instruction differs/);
    assert.equal(f.counts().sends, 0);
    const db = new DatabaseSync(f.journalPath, { readOnly: true });
    try {
      assert.equal((db.prepare("SELECT COUNT(*) AS n FROM award_attempts")
        .get() as { n: number }).n, 0);
    } finally { db.close(); }
    await sender.close();
  } finally { f.cleanup(); }
});

test("finalized award failure records a halt and never signs the next action", async () => {
  const f = fixture();
  try {
    const sender = f.open();
    assert.equal((await sender.runOnce(0n)).kind, "submission_unknown");
    f.setReceipt({ confirmationStatus: "finalized", slot: 450,
      err: { InstructionError: [0, "Custom"] } });
    assert.equal((await sender.runOnce(0n)).kind, "finalized_failure");
    await assert.rejects(sender.runOnce(0n), /requires review/);
    assert.equal(f.counts().sends, 1);
    await sender.close();
  } finally { f.cleanup(); }
});

test("disagreeing finalized award receipts halt without another broadcast", async () => {
  const f = fixture();
  try {
    const sender = f.open();
    assert.equal((await sender.runOnce(0n)).kind, "submission_unknown");
    f.setReceipt({ confirmationStatus: "finalized", slot: 450, err: null });
    f.setAuditReceipt({ confirmationStatus: "finalized", slot: 451, err: null });
    await assert.rejects(sender.runOnce(0n), /receipts disagree/);
    assert.equal(f.counts().sends, 1);
    await sender.close();
  } finally { f.cleanup(); }
});

test("disagreeing finalized pre-signing floor cannot create a signed award", async () => {
  const f = fixture();
  try {
    f.setFloorMismatch();
    const sender = f.open();
    await assert.rejects(sender.runOnce(0n), /finalized block header/);
    assert.equal(f.counts().sends, 0);
    const db = new DatabaseSync(f.journalPath, { readOnly: true });
    try {
      assert.equal((db.prepare("SELECT COUNT(*) AS n FROM award_attempts")
        .get() as { n: number }).n, 0);
    } finally { db.close(); }
    await sender.close();
  } finally { f.cleanup(); }
});

test("legacy pending award without a pre-signing floor cannot restart", async () => {
  const f = fixture();
  try {
    const sender = f.open();
    assert.equal((await sender.runOnce(0n)).kind, "submission_unknown");
    await sender.close();
    const db = new DatabaseSync(f.journalPath);
    try {
      db.prepare("UPDATE award_attempts SET finalized_floor_slot=NULL")
        .run();
    } finally { db.close(); }
    assert.throws(() => f.open(), /persisted signed award/);
    assert.equal(f.counts().sends, 1);
  } finally { f.cleanup(); }
});
