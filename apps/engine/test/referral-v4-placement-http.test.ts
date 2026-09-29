import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { Keypair, PublicKey, Transaction } from "@solana/web3.js";
import { EngineApi, awaitPlacementOrProcessing,
  type ApiState, type V4CashoutGateway }
  from "../src/api.ts";
import { DEVNET_GENESIS_HASH, DEVNET_PROGRAM_ID } from "../src/cluster.ts";
import { SourceOnlyV4PlacementIngress }
  from "../src/referral-v4-placement-ingress.ts";
import { SourceOnlyV4UnboundPlacementIngress }
  from "../src/v4-unbound-placement-ingress.ts";
import { V4SponsorLedger, type V4SponsorLedgerLimits }
  from "../src/referral-v4-sponsor-ledger.ts";
import { V4_UNBOUND_CAMPAIGN, v4SponsorIntentKey }
  from "../src/referral-v4-sponsor-ledger.ts";
import type { V4SponsorSerialWorker }
  from "../src/referral-v4-sponsor-serial-worker.ts";
import { EngineStore } from "../src/store.ts";

const hash = (bytes: string | Uint8Array) =>
  createHash("sha256").update(bytes).digest();

test("slow placement acknowledges processing without losing the original result", async () => {
  let finish!: (value: string) => void;
  const pending = new Promise<string>((resolve) => { finish = resolve; });
  assert.deepEqual(await awaitPlacementOrProcessing(pending, 5),
    { kind: "processing" });
  finish("signed attempt");
  assert.equal(await pending, "signed attempt");
  assert.deepEqual(await awaitPlacementOrProcessing(Promise.resolve("fast"), 5),
    { kind: "result", value: "fast" });
  await assert.rejects(awaitPlacementOrProcessing(
    Promise.reject(new Error("admission failed")), 5), /admission failed/);
});

test("HTTP placement reaches the server-owned V4 ingress and signed-byte worker", async () => {
  const directory = mkdtempSync(join(tmpdir(), "v4-placement-http-"));
  const sponsor = Keypair.generate();
  const delegate = Keypair.generate();
  const owner = Keypair.generate().publicKey;
  const referrer = Keypair.generate().publicKey;
  const programId = new PublicKey(DEVNET_PROGRAM_ID);
  const campaignIdHash = hash("http-placement-campaign");
  const policyHash = hash("http-placement-policy");
  const escrow = PublicKey.findProgramAddressSync([
    Buffer.from("referral_escrow_v4"), campaignIdHash,
  ], programId)[0].toBase58();
  const idlBytes = Buffer.from("http placement candidate");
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
    campaigns: { [escrow]: { permanentLamports: 100_000n },
      [V4_UNBOUND_CAMPAIGN]: { permanentLamports: 50_000n } },
  };
  const ledger = new V4SponsorLedger(join(directory, "sponsor.sqlite"), {
    genesisHash: DEVNET_GENESIS_HASH, programId: DEVNET_PROGRAM_ID,
    programDataSha256: pins.programDataSha256,
    sponsor: sponsor.publicKey.toBase58(),
  }, limits);
  const tx = new Transaction({ feePayer: sponsor.publicKey,
    recentBlockhash: Keypair.generate().publicKey.toBase58() });
  tx.add({ programId, data: Buffer.from([1]), keys: [
    { pubkey: delegate.publicKey, isSigner: true, isWritable: false },
  ] });
  tx.partialSign(delegate);
  const raw = tx.serialize({ requireAllSignatures: false,
    verifySignatures: false });
  const round = PublicKey.findProgramAddressSync([
    Buffer.from("round"), Buffer.alloc(8),
  ], programId)[0].toBase58();
  const intentKey = v4SponsorIntentKey(escrow, round, owner.toBase58());
  const unboundKey = v4SponsorIntentKey(V4_UNBOUND_CAMPAIGN, round,
    owner.toBase58(), "unbound");
  let calls = 0;
  let unboundCalls = 0;
  const worker = { async place(bytes: Uint8Array,
    _pins: unknown, expected: { owner: PublicKey; referrer: PublicKey;
      sponsor: PublicKey; campaignIdHash: Uint8Array; stake: bigint;
      maxCashoutBps: number }) {
    calls++;
    assert.deepEqual(Buffer.from(bytes), raw);
    assert.equal(expected.owner.toBase58(), owner.toBase58());
    assert.equal(expected.referrer.toBase58(), referrer.toBase58());
    assert.equal(expected.sponsor.toBase58(), sponsor.publicKey.toBase58());
    assert.deepEqual(Buffer.from(expected.campaignIdHash), campaignIdHash);
    assert.equal(expected.stake, 10_000_000n);
    assert.equal(expected.maxCashoutBps, 20_000);
    return { kind: "submission_unknown", intentKey,
      signature: "2".repeat(87) };
  }, async placeUnbound(bytes: Uint8Array,
    _pins: unknown, expected: { owner: PublicKey; sponsor: PublicKey;
      stake: bigint; roundId: bigint }, review: { minimumRemainingSlots: bigint }) {
    unboundCalls++;
    assert.deepEqual(Buffer.from(bytes), raw);
    assert.equal(expected.owner.toBase58(), owner.toBase58());
    assert.equal(expected.sponsor.toBase58(), sponsor.publicKey.toBase58());
    assert.equal(expected.stake, 10_000_000n);
    assert.equal(expected.roundId, 0n);
    assert.equal(review.minimumRemainingSlots, 50n);
    return { kind: "submission_unknown", intentKey: unboundKey,
      signature: "3".repeat(87) };
  } } as unknown as Pick<V4SponsorSerialWorker, "place" | "placeUnbound">;
  const placement = new SourceOnlyV4PlacementIngress({ ledger, worker, pins,
    campaignIdHash, policyHash, canAdmit: () => true,
    resolveWitness: async (key, roundId) => {
      assert.equal(key.toBase58(), owner.toBase58());
      assert.equal(roundId, 0n);
      return { referrer, epochIndex: 0n,
        roundStartSlot: 130n, roundEndSlot: 250n,
        seedCommitment: hash("sealed round") };
    } });
  const unboundPlacement = new SourceOnlyV4UnboundPlacementIngress({
    ledger, worker, pins, canAdmit: () => true,
    resolveWitness: async () => ({ roundStartSlot: 130n,
      roundEndSlot: 250n, seedCommitment: hash("sealed round") }),
  });
  let ticketOffers = 0;
  const cashout: V4CashoutGateway = {
    capabilities: () => placement.capabilities(),
    offer: async () => { ticketOffers++; throw new Error("unavailable"); },
    click: async () => { throw new Error("unused"); },
    status: () => ({ kind: "none" }),
  };
  const store = new EngineStore(":memory:", randomBytes(32));
  const state: ApiState = {
    snapshot: () => ({ status: "ok", serverTime: new Date().toISOString(),
      currentSlot: "100", round: null, multiplierBps: null }),
    vault: async () => ({ address: "vault", nextSeedCommitment: "0".repeat(64),
      activeRoundId: null, vaultLamports: "0", shareSupply: "0", slot: "100" }),
  };
  const api = new EngineApi(store, state, ["http://localhost:3000"],
    null, null, null, { programId: DEVNET_PROGRAM_ID,
      genesisHash: DEVNET_GENESIS_HASH }, null, false, cashout, placement,
    unboundPlacement);
  try {
    await api.listen("127.0.0.1", 0);
    const base = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
    const body = { owner: owner.toBase58(), roundId: "0",
      stake: "10000000", maxCashoutBps: 20_000,
      transactionBase64: raw.toString("base64") };
    const post = (payload: unknown) => fetch(`${base}/api/play-v4/placement`, {
      method: "POST", headers: { Origin: "http://localhost:3000",
        "Content-Type": "application/json" }, body: JSON.stringify(payload),
    });
    assert.equal((await post({ ...body,
      referrer: Keypair.generate().publicKey.toBase58() })).status, 400);
    const response = await post(body);
    assert.equal(response.status, 202);
    assert.deepEqual(await response.json(), { kind: "submission_unknown",
      intentKey, signature: "2".repeat(87) });
    assert.equal(calls, 1);
    const unboundPost = (payload: unknown, origin = "http://localhost:3000") =>
      fetch(`${base}/api/play-v4/unbound-placement`, {
        method: "POST", headers: { Origin: origin,
          "Content-Type": "application/json" }, body: JSON.stringify(payload),
      });
    assert.equal((await unboundPost({ ...body,
      campaign: "browser-controlled" })).status, 400);
    assert.equal((await unboundPost(body, "http://evil.example")).status, 403);
    const unboundResponse = await unboundPost(body);
    assert.equal(unboundResponse.status, 202);
    assert.deepEqual(await unboundResponse.json(), {
      kind: "submission_unknown", intentKey: unboundKey,
      signature: "3".repeat(87),
    });
    assert.equal(unboundCalls, 1);
    assert.equal(calls, 1, "unbound request must not reach referral worker");
    assert.equal((await fetch(`${base}/api/play-v4/unbound-placement-status?owner=${owner.toBase58()}&roundId=0`)).status, 200);
    assert.equal((await fetch(`${base}/api/play-v4/unbound-placement-capabilities`)).status, 200);
    assert.equal((await post({ ...body, roundId: "00" })).status, 400);
    const status = await fetch(`${base}/api/play-v4/placement-status?owner=${owner.toBase58()}&roundId=0`);
    assert.equal(status.status, 200);
    const ticket = (roundId: string) => fetch(`${base}/api/play-v4/cashout-ticket`, {
      method: "POST", headers: { Origin: "http://localhost:3000",
        "Content-Type": "application/json" },
      body: JSON.stringify({ placementKey: intentKey, roundId,
        transactionBase64: "AQID" }),
    });
    assert.equal((await ticket("-1")).status, 400);
    assert.equal((await ticket("0")).status, 503);
    assert.equal(ticketOffers, 1, "round zero reached the cashout gateway");
  } finally {
    await api.close(); store.close(); ledger.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
