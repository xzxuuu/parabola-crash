import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Keypair, PublicKey, SystemProgram, Transaction } from "@solana/web3.js";
import { DEVNET_GENESIS_HASH, DEVNET_PROGRAM_ID } from "../src/cluster.ts";
import { SourceOnlyV4PlacementIngress,
  type V4PlacementRequest } from "../src/referral-v4-placement-ingress.ts";
import { V4SponsorLedger, type V4SponsorLedgerLimits }
  from "../src/referral-v4-sponsor-ledger.ts";
import { v4SponsorIntentKey }
  from "../src/referral-v4-sponsor-ledger.ts";
import type { V4SponsorSerialWorker }
  from "../src/referral-v4-sponsor-serial-worker.ts";

const hash = (value: string | Uint8Array) =>
  createHash("sha256").update(value).digest();
const sponsor = Keypair.generate();
const delegate = Keypair.generate();
const owner = Keypair.generate().publicKey;
const referrer = Keypair.generate().publicKey;
const programId = new PublicKey(DEVNET_PROGRAM_ID);
const campaignIdHash = hash("server campaign");
const policyHash = hash("server policy");
const seedCommitment = hash("sealed seed");
const escrow = PublicKey.findProgramAddressSync([
  Buffer.from("referral_escrow_v4"), campaignIdHash,
], programId)[0].toBase58();
const idlBytes = Buffer.from("candidate idl");
const pins = { genesisHash: DEVNET_GENESIS_HASH, programId,
  programDataSha256: hash("program data").toString("hex"),
  idlSha256: hash(idlBytes).toString("hex"), idlBytes };
const limits: V4SponsorLedgerLimits = {
  rollingDayPermanentLamports: 100_000n,
  outstandingPlayBetRentLamports: 100_000n,
  minimumWalletReserveLamports: 100n,
  uniqueOwnersPerEpoch: 10, uniqueOwnersPerReferrerEpoch: 10,
  ownerActionsPerWindow: 10, referrerActionsPerWindow: 10,
  globalActionsPerWindow: 10, actionWindowMs: 60_000,
  campaigns: { [escrow]: { permanentLamports: 100_000n } },
};
const witness = { referrer, epochIndex: 3n, roundStartSlot: 100n,
  roundEndSlot: 220n, seedCommitment };

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "v4-placement-ingress-"));
  const ledger = new V4SponsorLedger(join(directory, "sponsor.sqlite"), {
    genesisHash: DEVNET_GENESIS_HASH, programId: DEVNET_PROGRAM_ID,
    programDataSha256: pins.programDataSha256,
    sponsor: sponsor.publicKey.toBase58(),
  }, limits);
  const tx = new Transaction({ feePayer: sponsor.publicKey,
    recentBlockhash: Keypair.generate().publicKey.toBase58() });
  tx.add({ programId, data: Buffer.from([1]), keys: [
    { pubkey: delegate.publicKey, isSigner: true, isWritable: false },
    { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
  ] });
  tx.partialSign(delegate);
  const delegateSignedTransaction = tx.serialize({ requireAllSignatures: false,
    verifySignatures: false });
  const request: V4PlacementRequest = { owner: owner.toBase58(), roundId: "8",
    stake: "10000000", maxCashoutBps: 20_000,
    delegateSignedTransaction };
  return { ledger, request, cleanup: () => {
    ledger.close(); rmSync(directory, { recursive: true, force: true });
  } };
}

test("placement ingress derives server-owned campaign and chain witness", async () => {
  const { ledger, request, cleanup } = fixture();
  try {
    let calls = 0;
    const worker = { async place(raw: Uint8Array, receivedPins: typeof pins,
      expected: { owner: PublicKey; referrer: PublicKey; delegate: PublicKey;
        sponsor: PublicKey; campaignIdHash: Uint8Array; epochIndex: bigint;
        roundId: bigint; stake: bigint; maxCashoutBps: number },
      review: { policyHash: Uint8Array; seedCommitment: Uint8Array;
        roundStartSlot: bigint; roundEndSlot: bigint }) {
      calls++;
      assert.deepEqual(raw, request.delegateSignedTransaction);
      assert.deepEqual(Buffer.from(receivedPins.idlBytes), idlBytes);
      assert.equal(expected.owner.toBase58(), owner.toBase58());
      assert.equal(expected.referrer.toBase58(), referrer.toBase58());
      assert.equal(expected.delegate.toBase58(), delegate.publicKey.toBase58());
      assert.equal(expected.sponsor.toBase58(), sponsor.publicKey.toBase58());
      assert.deepEqual(Buffer.from(expected.campaignIdHash), campaignIdHash);
      assert.equal(expected.epochIndex, 3n);
      assert.equal(expected.roundId, 8n);
      assert.equal(expected.stake, 10_000_000n);
      assert.equal(expected.maxCashoutBps, 20_000);
      assert.deepEqual(Buffer.from(review.policyHash), policyHash);
      assert.deepEqual(Buffer.from(review.seedCommitment), seedCommitment);
      assert.equal(review.roundStartSlot, 100n);
      assert.equal(review.roundEndSlot, 220n);
      const round = PublicKey.findProgramAddressSync([
        Buffer.from("round"), Buffer.from([8, 0, 0, 0, 0, 0, 0, 0]),
      ], programId)[0].toBase58();
      return { kind: "submitted", intentKey: v4SponsorIntentKey(
        escrow, round, owner.toBase58()), signature: "2".repeat(87) };
    } } as unknown as Pick<V4SponsorSerialWorker, "place">;
    const ingress = new SourceOnlyV4PlacementIngress({ ledger, worker, pins,
      campaignIdHash, policyHash, canAdmit: () => true,
      resolveWitness: async (key, roundId) => {
        assert.equal(key.toBase58(), owner.toBase58());
        assert.equal(roundId, 8n);
        return witness;
      } });
    assert.deepEqual(ingress.capabilities(), {
      version: 4, enabled: true, programId: DEVNET_PROGRAM_ID,
      genesisHash: DEVNET_GENESIS_HASH,
      sponsor: sponsor.publicKey.toBase58(),
      programDataSha256: pins.programDataSha256,
      idlSha256: pins.idlSha256,
    });
    assert.deepEqual(ingress.status(request.owner, request.roundId),
      { kind: "none" });
    assert.equal((await ingress.submit(request)).kind, "submitted");
    assert.equal(calls, 1);
  } finally { cleanup(); }
});

test("placement ingress reports in-flight submission and clears it after failure", async () => {
  const { ledger, request, cleanup } = fixture();
  try {
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    const worker = { async place() {
      await pending;
      throw new Error("RPC submission unknown");
    } } as unknown as Pick<V4SponsorSerialWorker, "place">;
    const ingress = new SourceOnlyV4PlacementIngress({ ledger, worker, pins,
      campaignIdHash, policyHash, canAdmit: () => true,
      resolveWitness: async () => witness });
    const send = ingress.submit(request);
    assert.deepEqual(ingress.status(request.owner, request.roundId),
      { kind: "processing" });
    await assert.rejects(ingress.submit(request), /already processing/);
    release();
    await assert.rejects(send, /submission unknown/);
    assert.deepEqual(ingress.status(request.owner, request.roundId),
      { kind: "none" });
  } finally { cleanup(); }
});

test("placement status uses the exact campaign and round journal key", () => {
  const { ledger, request, cleanup } = fixture();
  try {
    const worker = { place() {} } as unknown as Pick<V4SponsorSerialWorker, "place">;
    const ingress = new SourceOnlyV4PlacementIngress({ ledger, worker, pins,
      campaignIdHash, policyHash, canAdmit: () => true,
      resolveWitness: async () => witness });
    const roundBytes = Buffer.alloc(8);
    roundBytes.writeBigUInt64LE(8n);
    const round = PublicKey.findProgramAddressSync([
      Buffer.from("round"), roundBytes,
    ], programId)[0].toBase58();
    const admitted = ledger.reserve({ campaign: escrow, round,
      owner: owner.toBase58(), referrer: referrer.toBase58(), epochIndex: 3n,
      playBetAddress: Keypair.generate().publicKey.toBase58(),
      ownerVolumeAddress: Keypair.generate().publicKey.toBase58(),
      message: Transaction.from(request.delegateSignedTransaction).serializeMessage(),
      lastValidBlockHeight: 100n, firstOwnerInEpoch: false,
      ownerRentLamports: 0n, playBetRentLamports: 200n,
      maximumFeeLamports: 10n, observedSponsorBalanceLamports: 1_000_000n,
      observedSlot: 50n, observedBlockHeight: 80n,
    });
    assert.deepEqual(ingress.status(request.owner, request.roundId), {
      kind: "reserved_unsigned", intentKey: admitted.key, signature: null,
    });
    assert.deepEqual(ingress.status(request.owner, "9"), { kind: "none" });
  } finally { cleanup(); }
});

test("placement ingress refuses a worker result for another intent", async () => {
  const { ledger, request, cleanup } = fixture();
  try {
    const workerImpl = { async place() { return { kind: "submitted",
      intentKey: "another-owner", signature: "2".repeat(87) }; } };
    const worker = workerImpl as unknown as Pick<V4SponsorSerialWorker, "place">;
    const ingress = new SourceOnlyV4PlacementIngress({ ledger, worker, pins,
      campaignIdHash, policyHash, canAdmit: () => true,
      resolveWitness: async () => witness });
    await assert.rejects(ingress.submit(request), /different intent/);
  } finally { cleanup(); }
});

test("placement ingress rejects malformed requests and witnesses before sponsorship", async () => {
  const { ledger, request, cleanup } = fixture();
  try {
    let calls = 0;
    const workerImpl = { async place() { calls++; throw new Error("unexpected sponsor call"); } };
    const worker = workerImpl as unknown as Pick<V4SponsorSerialWorker, "place">;
    const make = (resolved = witness) => new SourceOnlyV4PlacementIngress({
      ledger, worker, pins, campaignIdHash, policyHash,
      canAdmit: () => true,
      resolveWitness: async () => resolved,
    });
    const ingress = make();
    const invalid: V4PlacementRequest[] = [
      { ...request, owner: "wrong" },
      { ...request, roundId: "-1" },
      { ...request, roundId: "08" },
      { ...request, stake: "9999999" },
      { ...request, maxCashoutBps: 10_102 },
      { ...request, delegateSignedTransaction: Buffer.alloc(0) },
      { ...request, delegateSignedTransaction: Buffer.alloc(1_233) },
      { ...request, referrer: referrer.toBase58() } as V4PlacementRequest,
      { ...request, delegateSignedTransaction: Buffer.from(request.delegateSignedTransaction)
        .fill(0, 66, 130) },
    ];
    for (const item of invalid) await assert.rejects(ingress.submit(item));
    await assert.rejects(make({ ...witness,
      seedCommitment: Buffer.alloc(32) }).submit(request), /witness/);
    await assert.rejects(make({ ...witness,
      roundEndSlot: 100n }).submit(request), /witness/);
    assert.equal(calls, 0);
  } finally { cleanup(); }
});

test("placement ingress admits canonical round zero before sponsorship", async () => {
  const { ledger, request, cleanup } = fixture();
  try {
    const firstRound = { ...request, roundId: "0" };
    const round = PublicKey.findProgramAddressSync([
      Buffer.from("round"), Buffer.alloc(8),
    ], programId)[0].toBase58();
    const intentKey = v4SponsorIntentKey(escrow, round, owner.toBase58());
    let observedRound: bigint | undefined;
    const worker = { async place(_raw: Uint8Array, _pins: typeof pins,
      expected: { roundId: bigint }) {
      observedRound = expected.roundId;
      return { kind: "submitted", intentKey,
        signature: "2".repeat(87) };
    } } as unknown as Pick<V4SponsorSerialWorker, "place">;
    const ingress = new SourceOnlyV4PlacementIngress({ ledger, worker, pins,
      campaignIdHash, policyHash, canAdmit: () => true,
      resolveWitness: async (_key, roundId) => {
        assert.equal(roundId, 0n);
        return witness;
      } });
    assert.deepEqual(ingress.status(firstRound.owner, firstRound.roundId),
      { kind: "none" });
    assert.equal((await ingress.submit(firstRound)).kind, "submitted");
    assert.equal(observedRound, 0n);
  } finally { cleanup(); }
});

test("placement ingress requires a matching persistent sponsor journal and IDL pin", () => {
  const { ledger, cleanup } = fixture();
  try {
    const worker = { place() {} } as unknown as Pick<V4SponsorSerialWorker, "place">;
    const base = { ledger, worker, pins, campaignIdHash, policyHash,
      canAdmit: () => true,
      resolveWitness: async () => witness };
    assert.throws(() => new SourceOnlyV4PlacementIngress({ ...base,
      pins: { ...pins, idlSha256: "f".repeat(64) } }), /configuration/);
    assert.throws(() => new SourceOnlyV4PlacementIngress({ ...base,
      campaignIdHash: hash("unfunded campaign") }), /budget/);
  } finally { cleanup(); }
});

test("placement ingress stops before chain witness when archival admission is paused", async () => {
  const { ledger, request, cleanup } = fixture();
  try {
    let calls = 0;
    const worker = { place: async () => { calls++; throw new Error("unexpected send"); } } as Pick<V4SponsorSerialWorker, "place">;
    const ingress = new SourceOnlyV4PlacementIngress({ ledger, worker, pins,
      campaignIdHash, policyHash, canAdmit: () => false,
      resolveWitness: async () => { calls++; return witness; } });
    assert.equal(ingress.capabilities().enabled, false);
    await assert.rejects(ingress.submit(request), /paused by archival retention/);
    assert.equal(calls, 0);
    assert.deepEqual(ingress.status(request.owner, request.roundId),
      { kind: "none" });
  } finally { cleanup(); }
});
