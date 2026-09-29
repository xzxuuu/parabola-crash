import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Keypair, PublicKey, SystemProgram, Transaction,
  type ParsedBlockResponse } from "@solana/web3.js";
import { DEVNET_GENESIS_HASH, DEVNET_PROGRAM_ID } from "../src/cluster.ts";
import { backupV4SponsorJournal } from "../src/referral-v4-sponsor-backup.ts";
import { V4SponsorLedger, V4_UNBOUND_CAMPAIGN, type V4SponsorIntent,
  type V4SponsorLedgerLimits } from "../src/referral-v4-sponsor-ledger.ts";
import { assertVerifiedV4SponsorAbsence, auditDurableV4SponsorAbsenceTranscript,
  clearV4SponsorHaltAfterAbsenceAudit,
  proveV4SponsorPlacementAbsent,
  proveV4UnboundPlacementAbsent,
  resolveProvenAbsentV4SponsorPlacement,
  resolveProvenAbsentV4UnboundPlacement,
  type V4SponsorAbsenceRpc } from "../src/referral-v4-sponsor-absence.ts";
import { V4SponsorWorkerLock }
  from "../src/referral-v4-sponsor-worker-lock.ts";

const sponsor = Keypair.generate();
const program = new PublicKey(DEVNET_PROGRAM_ID);
const loader = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
const [dataAddress] = PublicKey.findProgramAddressSync([program.toBuffer()], loader);
const programAccount = Buffer.alloc(36);
programAccount.writeUInt32LE(2, 0);
dataAddress.toBuffer().copy(programAccount, 4);
const programData = Buffer.alloc(48);
programData.writeUInt32LE(3, 0);
programData.writeBigUInt64LE(98n, 4);
const pin = createHash("sha256").update(programData).digest("hex");
const address = () => Keypair.generate().publicKey.toBase58();
const limits: V4SponsorLedgerLimits = {
  rollingDayPermanentLamports: 100_000n,
  outstandingPlayBetRentLamports: 100_000n,
  minimumWalletReserveLamports: 100n,
  uniqueOwnersPerEpoch: 10, uniqueOwnersPerReferrerEpoch: 10,
  ownerActionsPerWindow: 10, referrerActionsPerWindow: 10,
  globalActionsPerWindow: 10, actionWindowMs: 60_000,
  campaigns: { A: { permanentLamports: 100_000n },
    [V4_UNBOUND_CAMPAIGN]: { permanentLamports: 100_000n } },
};
const base58 = (bytes: Uint8Array): string => {
  const alphabet = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  let number = BigInt("0x" + Buffer.from(bytes).toString("hex"));
  let value = "";
  while (number > 0n) { value = alphabet[Number(number % 58n)] + value; number /= 58n; }
  let zeroes = 0;
  while (zeroes < bytes.length && bytes[zeroes] === 0) zeroes++;
  return "1".repeat(zeroes) + value;
};
type FixtureBlock = ParsedBlockResponse;
type State = {
  genesis: string; head: number; first: number;
  blocks: Map<number, FixtureBlock>;
  data: Buffer; program: Buffer; endpoint: string;
};
function block(slot: number, parentSlot: number, height: number,
  transactions: FixtureBlock["transactions"] = []): FixtureBlock {
  return { blockhash: new PublicKey(Buffer.alloc(32, slot)).toBase58(),
    previousBlockhash: new PublicKey(Buffer.alloc(32, parentSlot)).toBase58(),
    parentSlot, blockHeight: height, blockTime: null, transactions };
}
function rpc(state: State): V4SponsorAbsenceRpc {
  return {
    rpcEndpoint: state.endpoint,
    async getGenesisHash() { return state.genesis; },
    async getSlot() { return state.head; },
    async getFirstAvailableBlock() { return state.first; },
    async getBlocks(start: number, end: number) {
      return [...state.blocks.keys()].filter((slot) => slot >= start && slot <= end)
        .sort((a, b) => a - b);
    },
    async getParsedBlock(slot: number) { return state.blocks.get(slot) ?? null; },
    async getAccountInfoAndContext(key: PublicKey) {
      const bytes = key.equals(program) ? state.program :
        key.equals(dataAddress) ? state.data : null;
      return { context: { slot: state.head }, value: bytes === null ? null : {
        data: Buffer.from(bytes), executable: key.equals(program), owner: loader,
        lamports: 10_000, rentEpoch: 0,
      } };
    },
  } as unknown as V4SponsorAbsenceRpc;
}
function fixture(options: { late?: boolean; floor?: boolean;
  journalPath?: string; unbound?: boolean } = {}) {
  const late = options.late ?? false;
  const floorSlot = 2_000;
  const floorHeight = 2_098;
  const floorBlockhash = new PublicKey(Buffer.alloc(32, floorSlot)).toBase58();
  const tx = new Transaction({ feePayer: sponsor.publicKey,
    recentBlockhash: address() });
  tx.add(SystemProgram.transfer({ fromPubkey: sponsor.publicKey,
    toPubkey: Keypair.generate().publicKey, lamports: 1 }));
  const ledger = new V4SponsorLedger(options.journalPath ?? ":memory:", {
    genesisHash: DEVNET_GENESIS_HASH, programId: DEVNET_PROGRAM_ID,
    programDataSha256: pin, sponsor: sponsor.publicKey.toBase58(),
  }, limits);
  const owner = address();
  const playBetAddress = address();
  const input: V4SponsorIntent = {
    ...(options.unbound ? { routeKind: "unbound" as const } : {}),
    campaign: options.unbound ? V4_UNBOUND_CAMPAIGN : "A",
    round: address(), owner, referrer: options.unbound ? owner : address(),
    epochIndex: options.unbound ? 0n : 1n,
    playBetAddress,
    ownerVolumeAddress: options.unbound ? playBetAddress : address(),
    message: tx.serializeMessage(), lastValidBlockHeight: late ? 2_101n : 201n,
    firstOwnerInEpoch: !options.unbound,
    ownerRentLamports: options.unbound ? 0n : 100n,
    playBetRentLamports: 200n, maximumFeeLamports: 10n,
    observedSponsorBalanceLamports: 100_000n,
    observedSlot: late ? 2_002n : 100n,
    observedBlockHeight: late ? 2_100n : 199n,
    ...(options.floor ? {
      finalizedFloorSlot: BigInt(floorSlot),
      finalizedFloorBlockHeight: BigInt(floorHeight),
      finalizedFloorBlockhash: floorBlockhash,
    } : {}),
  };
  const admission = ledger.reserve(input, 1_000_000);
  const blocks = new Map<number, FixtureBlock>();
  for (let slot = late ? floorSlot : 98; slot <= (late ? 2_004 : 103); slot++) {
    blocks.set(slot, block(slot, slot - 1,
      late ? floorHeight + slot - floorSlot : slot + 99));
  }
  const one: State = { genesis: DEVNET_GENESIS_HASH,
    head: late ? 2_004 : 103, first: late ? 1_900 : 0,
    blocks: new Map(blocks), data: Buffer.from(programData),
    program: Buffer.from(programAccount), endpoint: "https://primary.example/rpc" };
  const two: State = { ...one, blocks: new Map(blocks),
    data: Buffer.from(programData), program: Buffer.from(programAccount),
    endpoint: "https://audit.example/rpc" };
  return { ledger, input, admission, tx, one, two,
    prove: () => (options.unbound ? proveV4UnboundPlacementAbsent
      : proveV4SponsorPlacementAbsent)(ledger, admission.key,
      rpc(one), rpc(two)) };
}

test("opt-in absence diagnostics never inspect provider names or stacks and retain the reservation", async (t) => {
  const diagnosticSetting = process.env.V4_ABSENCE_DIAGNOSTIC;
  process.env.V4_ABSENCE_DIAGNOSTIC = "1";
  try {
    for (const hostileGetter of [false, true]) {
      const f = fixture();
      const primary = rpc(f.one);
      const audit = rpc(f.two);
      let output = "";
      const write = t.mock.method(process.stderr, "write", (chunk: string) => {
        output += String(chunk); return true;
      });
      try {
        t.mock.method(primary, "getGenesisHash", async () => {
          const error = new Error("https://private.example/rpc-token");
          if (hostileGetter) {
            for (const field of ["name", "stack"]) Object.defineProperty(error, field, {
              get() { throw new Error("private getter was inspected"); },
            });
          } else {
            error.name = "https://private.example/rpc-token";
            error.stack = "at referral-v4-sponsor-absence.ts https://private.example/rpc-token";
          }
          throw error;
        });
        await assert.rejects(proveV4SponsorPlacementAbsent(f.ledger,
          f.admission.key, primary, audit), (error: Error) =>
          error.message === "V4 sponsor absence: archival RPC or journal proof unavailable at identity");
        assert.equal(output.trim(), "V4 absence diagnostic: unavailable at identity");
        assert.equal(f.ledger.snapshot(1_000_001).pendingIntentCount, 1);
        assert.ok(f.ledger.haltReason()?.startsWith("V4 sponsor absence proof in progress"));
      } finally { write.mock.restore(); f.ledger.close(); }
    }
  } finally {
    if (diagnosticSetting === undefined) delete process.env.V4_ABSENCE_DIAGNOSTIC;
    else process.env.V4_ABSENCE_DIAGNOSTIC = diagnosticSetting;
  }
});

function transaction(programId: PublicKey, signer: PublicKey,
  signature = "2".repeat(87), failed = false,
  topLevelProgram = programId): FixtureBlock["transactions"][number] {
  return {
    transaction: { signatures: [signature], message: {
      recentBlockhash: address(), accountKeys: [
        { pubkey: signer, signer: true, writable: true },
        { pubkey: programId, signer: false, writable: false },
      ], instructions: [{ programId: topLevelProgram, accounts: [signer], data: "1" }],
    } }, meta: { err: failed ? { InstructionError: [0, "Custom"] } : null,
      fee: 5000, preBalances: [100_000, 0], postBalances: [95_000, 0] },
  } as unknown as FixtureBlock["transactions"][number];
}

test("dual finalized block chain proves an unsigned reservation absent only after expiry", async () => {
  const f = fixture();
  try {
    const proof = await f.prove();
    assert.equal(proof.fromSlot, 98);
    assert.equal(proof.throughSlot, 103);
    assert.equal(proof.terminalBlockHeight, 202);
    assert.equal(proof.statusAtProof, "reserved_unsigned");
    assert.match(proof.blockDigest, /^[0-9a-f]{64}$/);
    assertVerifiedV4SponsorAbsence(proof, f.ledger, f.admission.key);
    assert.throws(() => assertVerifiedV4SponsorAbsence({ ...proof }, f.ledger,
      f.admission.key), /not certified/);
    assert.equal(f.ledger.snapshot().pendingIntentCount, 1,
      "a proof does not itself clear the sponsor commitment");
    assert.ok(f.ledger.haltReason());
  } finally { f.ledger.close(); }
});

test("failed sponsor program transaction and exact signed signature prevent absence", async () => {
  const f = fixture();
  try {
    f.one.blocks.set(101, block(101, 100, 200,
      [transaction(program, sponsor.publicKey, "2".repeat(87), true)]));
    f.two.blocks.set(101, f.one.blocks.get(101)!);
    await assert.rejects(f.prove(), /possible sponsor V4 transaction/);
  } finally { f.ledger.close(); }

  const signed = fixture();
  try {
    signed.tx.sign(sponsor);
    signed.ledger.recordSigned(signed.admission.key, signed.tx.serialize(),
      { nowMs: 1_000_001, observedBlockHeight: 200n });
    const signature = base58(signed.tx.signature!);
    signed.one.blocks.set(101, block(101, 100, 200,
      [transaction(SystemProgram.programId, sponsor.publicKey, signature, true)]));
    signed.two.blocks.set(101, signed.one.blocks.get(101)!);
    await assert.rejects(signed.prove(), /possible sponsor V4 transaction/);
  } finally { signed.ledger.close(); }
});

test("deployment anchor scan catches inclusion before the processed quote slot", async () => {
  const f = fixture();
  try {
    // Slot 99 is below the quote's processed slot 100. A dropped processed
    // fork cannot make this finalized placement invisible to the proof.
    f.one.blocks.set(99, block(99, 98, 198,
      [transaction(program, sponsor.publicKey, "4".repeat(87), true)]));
    f.two.blocks.set(99, f.one.blocks.get(99)!);
    await assert.rejects(f.prove(), /possible sponsor V4 transaction/);
  } finally { f.ledger.close(); }
});

test("the deployment block itself cannot conceal a same-slot sponsor placement", async () => {
  const f = fixture();
  try {
    f.one.blocks.set(98, block(98, 97, 197,
      [transaction(program, sponsor.publicKey, "6".repeat(87), true)]));
    f.two.blocks.set(98, f.one.blocks.get(98)!);
    await assert.rejects(f.prove(), /possible sponsor V4 transaction.*slot 98/);
  } finally { f.ledger.close(); }
});

test("program key reachable only by CPI still blocks an unsigned absence proof", async () => {
  const f = fixture();
  try {
    f.one.blocks.set(101, block(101, 100, 200,
      [transaction(program, sponsor.publicKey, "5".repeat(87), true,
        SystemProgram.programId)]));
    f.two.blocks.set(101, f.one.blocks.get(101)!);
    await assert.rejects(f.prove(), /possible sponsor V4 transaction/);
  } finally { f.ledger.close(); }
});

test("unrelated sponsor transaction is allowed but any sponsor V4 interaction is unresolved", async () => {
  const f = fixture();
  try {
    f.one.blocks.set(101, block(101, 100, 200,
      [transaction(SystemProgram.programId, sponsor.publicKey)]));
    f.two.blocks.set(101, f.one.blocks.get(101)!);
    assert.equal((await f.prove()).throughSlot, 103);
  } finally { f.ledger.close(); }
  const another = fixture();
  try {
    another.one.blocks.set(101, block(101, 100, 200,
      [transaction(program, sponsor.publicKey, "3".repeat(87), true)]));
    another.two.blocks.set(101, another.one.blocks.get(101)!);
    await assert.rejects(another.prove(), /possible sponsor V4 transaction/);
  } finally { another.ledger.close(); }
});

test("equivalent parsed metadata field order agrees, but changed values do not", async () => {
  const f = fixture();
  try {
    const first = transaction(SystemProgram.programId, sponsor.publicKey);
    const second = transaction(SystemProgram.programId, sponsor.publicKey);
    const firstMessage = first.transaction.message as unknown as Record<string, unknown>;
    const secondMessage = second.transaction.message as unknown as Record<string, unknown>;
    secondMessage.recentBlockhash = firstMessage.recentBlockhash;
    firstMessage.transactionConfig = { priorityFee: 1_000, computeUnitLimit: 785_000,
      nested: { a: 1, b: 2 } };
    secondMessage.transactionConfig = { nested: { b: 2, a: 1 },
      computeUnitLimit: 785_000, priorityFee: 1_000 };
    f.one.blocks.set(101, block(101, 100, 200, [first]));
    f.two.blocks.set(101, block(101, 100, 200, [second]));
    assert.equal((await f.prove()).throughSlot, 103);
    secondMessage.transactionConfig = { nested: { b: 3, a: 1 },
      computeUnitLimit: 785_000, priorityFee: 1_000 };
    await assert.rejects(f.prove(), /differs between providers/);
  } finally { f.ledger.close(); }
});

test("incomplete, pruned, or disagreeing coverage never proves absence", async () => {
  for (const mutate of [
    (f: ReturnType<typeof fixture>) => { f.one.head = f.two.head = 102; },
    (f: ReturnType<typeof fixture>) => { f.one.first = f.two.first = 100; },
    (f: ReturnType<typeof fixture>) => { f.two.blocks.delete(101); },
    (f: ReturnType<typeof fixture>) => {
      f.one.blocks.set(102, block(102, 99, 201));
      f.two.blocks.set(102, f.one.blocks.get(102)!);
    },
    (f: ReturnType<typeof fixture>) => {
      f.two.blocks.set(101, block(101, 100, 200,
        [transaction(SystemProgram.programId, sponsor.publicKey)]));
    },
    (f: ReturnType<typeof fixture>) => { f.two.data[20] = 7; },
    (f: ReturnType<typeof fixture>) => { f.two.genesis = address(); },
    (f: ReturnType<typeof fixture>) => { f.two.endpoint = f.one.endpoint; },
    (f: ReturnType<typeof fixture>) => { f.one.endpoint = "http://primary.example/rpc"; },
  ]) {
    const f = fixture();
    try {
      mutate(f);
      await assert.rejects(f.prove());
      assert.equal(f.ledger.snapshot().pendingIntentCount, 1);
      assert.ok(f.ledger.haltReason());
    } finally { f.ledger.close(); }
  }
});

test("journaled finalized floor resolves a late reservation after old deployment history is pruned", async () => {
  const f = fixture({ late: true, floor: true });
  try {
    const proof = await f.prove();
    assert.equal(proof.floorSource, "journal_finalized");
    assert.equal(proof.fromSlot, 2_000);
    assert.equal(proof.fromBlockHeight, 2_098);
    assert.equal(proof.throughSlot, 2_004);
    assert.equal(proof.terminalBlockHeight, 2_102);
    const resolved = resolveProvenAbsentV4SponsorPlacement(f.ledger, proof);
    assert.equal(resolved.blockDigest, proof.blockDigest);
    const snapshot = f.ledger.snapshot(1_000_001);
    assert.equal(snapshot.pendingIntentCount, 0);
    assert.equal(snapshot.outstandingPlayBetRentLamports, 0n);
    assert.equal(snapshot.dailyPermanentLamports, 0n);
    assert.ok(snapshot.haltReason, "resolution leaves the journal halted for an explicit restart review");
    const row = f.ledger.db.prepare(`SELECT status,actual_owner_rent,actual_bet_rent,
      actual_fee,absence_digest,absence_terminal_slot,absence_terminal_block_height
      FROM v4_sponsor_intents WHERE intent_key=?`).get(f.admission.key) as Record<string, string>;
    assert.equal(row.status, "proven_absent");
    assert.equal(row.actual_owner_rent, "0");
    assert.equal(row.actual_bet_rent, "0");
    assert.equal(row.actual_fee, "0");
    assert.equal(row.absence_digest, proof.blockDigest);
    assert.equal(row.absence_terminal_slot, "2004");
    assert.equal(row.absence_terminal_block_height, "2102");
    assert.deepEqual(auditDurableV4SponsorAbsenceTranscript(f.ledger,
      f.admission.key), {
      blockDigest: proof.blockDigest, transcriptSha256: proof.transcriptSha256,
      blockCount: 5, terminalSlot: 2004,
    });
    assert.throws(() => resolveProvenAbsentV4SponsorPlacement(f.ledger, proof), /not certified/);
    assert.equal(clearV4SponsorHaltAfterAbsenceAudit(f.ledger), 1);
    assert.equal(f.ledger.haltReason(), null);
  } finally { f.ledger.close(); }
});

test("a resolved absence survives journal restart without reviving its liability", async () => {
  const directory = mkdtempSync(join(tmpdir(), "v4-absence-floor-"));
  const journalPath = join(directory, "sponsor.sqlite");
  const f = fixture({ late: true, floor: true, journalPath });
  try {
    const worker = V4SponsorWorkerLock.acquire(journalPath);
    try {
      const stale = await worker.runExclusive(journalPath, () =>
        proveV4SponsorPlacementAbsent(f.ledger, f.admission.key,
          rpc(f.one), rpc(f.two), worker));
      await worker.runExclusive(journalPath, () => {
        assert.throws(() => resolveProvenAbsentV4SponsorPlacement(
          f.ledger, stale, worker), /same exclusive operation/);
      });
      assert.equal(f.ledger.pendingWalletCommitmentLamports(), 310n);
      await worker.runExclusive(journalPath, async () => {
        const proof = await proveV4SponsorPlacementAbsent(f.ledger,
          f.admission.key, rpc(f.one), rpc(f.two), worker);
        resolveProvenAbsentV4SponsorPlacement(f.ledger, proof, worker);
      });
    } finally { worker.close(); }
    const backup = await backupV4SponsorJournal(journalPath,
      join(directory, "snapshot.sqlite"));
    assert.equal(backup.provenAbsences, 1);
    assert.equal(backup.transcriptBlocks, 5);
    f.ledger.close();
    const restarted = new V4SponsorLedger(journalPath, {
      genesisHash: DEVNET_GENESIS_HASH, programId: DEVNET_PROGRAM_ID,
      programDataSha256: pin, sponsor: sponsor.publicKey.toBase58(),
    }, limits);
    try {
      const snapshot = restarted.snapshot(1_000_002);
      assert.equal(snapshot.pendingIntentCount, 0);
      assert.equal(snapshot.outstandingPlayBetRentLamports, 0n);
      assert.equal(snapshot.campaignPermanentLamports.A, 0n);
      assert.ok(snapshot.haltReason);
      assert.equal(auditDurableV4SponsorAbsenceTranscript(restarted,
        f.admission.key).blockCount, 5);
      restarted.clearHaltAfterReconciliation();
      assert.equal(restarted.haltReason(), null);
      restarted.db.prepare(`UPDATE v4_sponsor_absence_transcript_blocks
        SET block_json='{}' WHERE intent_key=? AND sequence=1`).run(f.admission.key);
      await assert.rejects(backupV4SponsorJournal(journalPath,
        join(directory, "corrupt-snapshot.sqlite")), /durable absence block bytes/);
    } finally { restarted.close(); }
    assert.throws(() => new V4SponsorLedger(journalPath, {
      genesisHash: DEVNET_GENESIS_HASH, programId: DEVNET_PROGRAM_ID,
      programDataSha256: pin, sponsor: sponsor.publicKey.toBase58(),
    }, limits), /durable absence block bytes/);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("durable transcript replay detects altered checked block bytes after restart", async () => {
  const f = fixture({ late: true, floor: true });
  try {
    resolveProvenAbsentV4SponsorPlacement(f.ledger, await f.prove());
    const before = auditDurableV4SponsorAbsenceTranscript(f.ledger, f.admission.key);
    assert.equal(before.terminalSlot, 2_004);
    f.ledger.db.prepare(`UPDATE v4_sponsor_absence_transcript_blocks
      SET block_json='{}' WHERE intent_key=? AND sequence=1`).run(f.admission.key);
    assert.throws(() => auditDurableV4SponsorAbsenceTranscript(f.ledger,
      f.admission.key), /block bytes or sequence differ/);
    assert.throws(() => clearV4SponsorHaltAfterAbsenceAudit(f.ledger),
      /block bytes or sequence differ/);
    assert.throws(() => f.ledger.clearHaltAfterReconciliation(),
      /block bytes or sequence differ/);
    assert.ok(f.ledger.haltReason(), "corrupt archive must keep recovery halted");
    assert.equal(f.ledger.snapshot().pendingIntentCount, 0,
      "tampering is reported, never reinterpreted as a pending charge");
  } finally { f.ledger.close(); }
});

test("late reservation without a pre-signing floor remains unresolved after deployment pruning", async () => {
  const f = fixture({ late: true });
  try {
    await assert.rejects(f.prove(), /anchor|coverage|unavailable/);
    assert.equal(f.ledger.snapshot().pendingIntentCount, 1);
  } finally { f.ledger.close(); }
});

test("false floor block, copied proof, cross-ledger proof, and stale row never release budget", async () => {
  const wrongFloor = fixture({ late: true, floor: true });
  try {
    wrongFloor.one.blocks.set(2_000, block(2_000, 1_999, 2_097));
    wrongFloor.two.blocks.set(2_000, wrongFloor.one.blocks.get(2_000)!);
    await assert.rejects(wrongFloor.prove(), /floor differs/);
  } finally { wrongFloor.ledger.close(); }

  const f = fixture({ late: true, floor: true });
  const other = fixture({ late: true, floor: true });
  try {
    const proof = await f.prove();
    assert.throws(() => resolveProvenAbsentV4SponsorPlacement(f.ledger,
      { ...proof }), /not certified/);
    assert.throws(() => resolveProvenAbsentV4SponsorPlacement(other.ledger,
      proof), /not certified/);
    f.ledger.db.prepare(`UPDATE v4_sponsor_intents SET observed_balance='99999'
      WHERE intent_key=?`).run(f.admission.key);
    assert.throws(() => resolveProvenAbsentV4SponsorPlacement(f.ledger,
      proof), /no longer matches/);
    assert.equal(f.ledger.snapshot().pendingIntentCount, 1);
  } finally { f.ledger.close(); other.ledger.close(); }
});

test("unbound absence uses a route-bound proof and survives backup and restart", async () => {
  const directory = mkdtempSync(join(tmpdir(), "v4-unbound-absence-"));
  const journalPath = join(directory, "sponsor.sqlite");
  const f = fixture({ late: true, floor: true, unbound: true, journalPath });
  try {
    const worker = V4SponsorWorkerLock.acquire(journalPath);
    try {
      await worker.runExclusive(journalPath, async () => {
        await assert.rejects(proveV4SponsorPlacementAbsent(f.ledger,
          f.admission.key, rpc(f.one), rpc(f.two), worker),
        /referral absence path/);
        assert.equal(f.ledger.haltReason(), null);
        const proof = await proveV4UnboundPlacementAbsent(f.ledger,
          f.admission.key, rpc(f.one), rpc(f.two), worker);
        assert.equal(proof.routeKind, "unbound");
        assert.throws(() => resolveProvenAbsentV4SponsorPlacement(f.ledger,
          proof, worker), /route differs/);
        assert.throws(() => resolveProvenAbsentV4UnboundPlacement(f.ledger,
          { ...proof }, worker), /not certified/);
        assert.equal(f.ledger.snapshot().pendingIntentCount, 1);
        resolveProvenAbsentV4UnboundPlacement(f.ledger, proof, worker);
      });
    } finally { worker.close(); }
    assert.equal(f.ledger.snapshot().pendingIntentCount, 0);
    assert.equal(f.ledger.snapshot().outstandingPlayBetRentLamports, 0n);
    assert.equal(auditDurableV4SponsorAbsenceTranscript(f.ledger,
      f.admission.key).blockCount, 5);
    const backup = await backupV4SponsorJournal(journalPath,
      join(directory, "snapshot.sqlite"));
    assert.equal(backup.provenAbsences, 1);
    f.ledger.close();
    const reopened = new V4SponsorLedger(journalPath, {
      genesisHash: DEVNET_GENESIS_HASH, programId: DEVNET_PROGRAM_ID,
      programDataSha256: pin, sponsor: sponsor.publicKey.toBase58(),
    }, limits);
    try {
      assert.equal(reopened.snapshot().pendingIntentCount, 0);
      reopened.clearHaltAfterReconciliation();
      assert.equal(reopened.haltReason(), null);
      const row = reopened.db.prepare(`SELECT proof_json FROM
        v4_sponsor_absence_transcripts WHERE intent_key=?`)
        .get(f.admission.key) as { proof_json: string };
      const altered = JSON.parse(row.proof_json) as Record<string, unknown>;
      delete altered.routeKind;
      reopened.db.prepare(`UPDATE v4_sponsor_absence_transcripts SET proof_json=?
        WHERE intent_key=?`).run(JSON.stringify(altered), f.admission.key);
      assert.throws(() => auditDurableV4SponsorAbsenceTranscript(reopened,
        f.admission.key), /durable absence transcript differs/);
    } finally { reopened.close(); }
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test("unbound archive holds signed and unsigned placements when inclusion is possible", async () => {
  const unsigned = fixture({ unbound: true });
  try {
    unsigned.one.blocks.set(101, block(101, 100, 200,
      [transaction(program, sponsor.publicKey, "7".repeat(87), true)]));
    unsigned.two.blocks.set(101, unsigned.one.blocks.get(101)!);
    await assert.rejects(unsigned.prove(), /possible sponsor V4 transaction/);
    assert.equal(unsigned.ledger.snapshot().pendingIntentCount, 1);
  } finally { unsigned.ledger.close(); }
  const signed = fixture({ unbound: true });
  try {
    signed.tx.sign(sponsor);
    signed.ledger.recordSigned(signed.admission.key, signed.tx.serialize(),
      { nowMs: 1_000_001, observedBlockHeight: 200n });
    signed.one.blocks.set(101, block(101, 100, 200,
      [transaction(SystemProgram.programId, sponsor.publicKey,
        base58(signed.tx.signature!), true)]));
    signed.two.blocks.set(101, signed.one.blocks.get(101)!);
    await assert.rejects(signed.prove(), /possible sponsor V4 transaction/);
    assert.equal(signed.ledger.snapshot().pendingIntentCount, 1);
  } finally { signed.ledger.close(); }
  const pruned = fixture({ unbound: true });
  try {
    pruned.two.blocks.delete(101);
    await assert.rejects(pruned.prove());
    assert.equal(pruned.ledger.snapshot().pendingIntentCount, 1);
  } finally { pruned.ledger.close(); }
});

test("signed unbound placement releases only after checked expiry with no inclusion", async () => {
  const f = fixture({ unbound: true });
  try {
    f.tx.sign(sponsor);
    f.ledger.recordSigned(f.admission.key, f.tx.serialize(),
      { nowMs: 1_000_001, observedBlockHeight: 200n });
    const proof = await f.prove();
    assert.equal(proof.routeKind, "unbound");
    assert.equal(proof.statusAtProof, "signed");
    assert.equal(proof.signedSignature, base58(f.tx.signature!));
    assert.equal(f.ledger.snapshot().pendingIntentCount, 1);
    resolveProvenAbsentV4UnboundPlacement(f.ledger, proof);
    const row = f.ledger.db.prepare(`SELECT status,actual_owner_rent,
      actual_bet_rent,actual_fee FROM v4_sponsor_intents WHERE intent_key=?`)
      .get(f.admission.key) as Record<string, string>;
    assert.equal(row.status, "proven_absent");
    assert.equal(row.actual_owner_rent, "0");
    assert.equal(row.actual_bet_rent, "0");
    assert.equal(row.actual_fee, "0");
    assert.equal(f.ledger.snapshot().pendingIntentCount, 0);
    assert.equal(auditDurableV4SponsorAbsenceTranscript(f.ledger,
      f.admission.key).blockCount, 6);
  } finally { f.ledger.close(); }
});
