import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { BN, BorshAccountsCoder, type Idl } from "@coral-xyz/anchor";
import { multiplierAtSlot } from "@crash/fairness";
import { Keypair, PublicKey, type AccountInfo, type Connection }
  from "@solana/web3.js";
import { InMemoryPlaySession, playSessionPda,
  type V4PreparedSponsoredPlacement } from "./play-session.ts";
import { SourceOnlyV4PlayFlow } from "./v4-play-flow.ts";
import type { V4PlacementApi } from "./v4-placement-client.ts";
import type { V4CashoutTicketApi } from "./v4-cashout-ticket-client.ts";

const programId = new PublicKey("9gVRGtjJ6kcP7d86Xy9ZdfCNqnKyz79PEANBmbqZogcB");
const genesisHash = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
const idlBytes = readFileSync(new URL(
  "../../../../review-candidates/v4-devnet-2026-09-27/crash_bankroll.devnet.json",
  import.meta.url));
const idl = JSON.parse(idlBytes.toString("utf8")) as Idl;
const idlSha256 = createHash("sha256").update(idlBytes).digest("hex");

async function fixture() {
  const owner = Keypair.generate().publicKey;
  const sponsor = Keypair.generate().publicKey;
  const referrer = Keypair.generate().publicKey;
  const escrow = Keypair.generate().publicKey;
  const epoch = Keypair.generate().publicKey;
  const roundId = 0n;
  const roundSeed = Buffer.alloc(8);
  roundSeed.writeBigUInt64LE(roundId);
  const [round, roundBump] = PublicKey.findProgramAddressSync([
    Buffer.from("round"), roundSeed,
  ], programId);
  const [playBet, betBump] = PublicKey.findProgramAddressSync([
    Buffer.from("play_bet_v4"), round.toBuffer(), owner.toBuffer(),
  ], programId);
  const session = new InMemoryPlaySession({ programId, owner, genesisHash,
    expiresAtSlot: 300n, maxStake: 20_000_000n,
    maxCumulativeStake: 100_000_000n }, 80n);
  const grant = { owner, delegate: session.delegate, expiresAtSlot: 300n,
    maxStake: 20_000_000n, maxCumulativeStake: 100_000_000n,
    usedStake: 10_000_000n, active: true };
  session.activate(grant, 100n);
  const signed = Uint8Array.from([1, 2, 3]);
  const prepared: V4PreparedSponsoredPlacement = {
    kind: "source-only-v4-placement-candidate",
    serializedTransaction: signed, transactionBase64: "AQID",
    owner, delegate: session.delegate, sponsor, round, roundId, playBet,
    escrow, stake: 10_000_000n, maxCashoutBps: 20_000,
    programDataSha256: "ab".repeat(32), idlSha256,
    lastValidBlockHeight: 1_000,
  };
  const account = (data: Buffer): AccountInfo<Buffer> => ({
    data, owner: programId, executable: false,
    lamports: 1_000_000, rentEpoch: 0,
  });
  const r = Buffer.alloc(191);
  createHash("sha256").update("account:Round").digest().copy(r, 0, 0, 8);
  PublicKey.findProgramAddressSync([Buffer.from("vault")], programId)[0]
    .toBuffer().copy(r, 8);
  r.writeBigUInt64LE(roundId, 40);
  r.writeBigUInt64LE(100n, 48);
  r.writeBigUInt64LE(260n, 56);
  r[190] = roundBump;
  const b = Buffer.alloc(298);
  createHash("sha256").update("account:PlayBetV4").digest().copy(b, 0, 0, 8);
  for (const [offset, address] of [
    [8, round], [40, owner], [72, session.delegate], [104, sponsor],
    [136, referrer], [168, escrow], [200, epoch],
  ] as const) address.toBuffer().copy(b, offset);
  b.writeBigUInt64LE(10_000_000n, 232);
  b.writeUInt32LE(20_000, 240);
  b.writeBigUInt64LE(20_000_000n, 244);
  b.writeBigUInt64LE(90n, 264);
  b.writeBigUInt64LE(1_000n, 280);
  b[297] = betBump;
  const [, sessionBump] = PublicKey.findProgramAddressSync([
    Buffer.from("play_session"), owner.toBuffer(),
  ], programId);
  const sessionData = await new BorshAccountsCoder(idl).encode("PlaySession", {
    owner, delegate: session.delegate, expires_at_slot: new BN(300),
    max_stake: new BN(20_000_000), max_cumulative_stake: new BN(100_000_000),
    used_stake: new BN(10_000_000), active: true, bump: sessionBump,
  });
  const blockhash = Keypair.generate().publicKey.toBase58();
  const connection = {
    getGenesisHash: async () => genesisHash,
    getMultipleAccountsInfoAndContext: async (keys: PublicKey[]) => {
      assert.deepEqual(keys.map((key) => key.toBase58()), keys.length === 2
        ? [round.toBase58(), playBet.toBase58()]
        : [round.toBase58(), playBet.toBase58(),
          playSessionPda(programId, owner).toBase58()]);
      return { context: { slot: 120 }, value: keys.length === 2
        ? [account(r), account(b)]
        : [account(r), account(b), account(sessionData)] };
    },
    getSlot: async () => 121,
    getBlockHeight: async () => 800,
    getLatestBlockhash: async () => ({ blockhash,
      lastValidBlockHeight: 1_000 }),
  } as unknown as Pick<Connection, "getGenesisHash" |
    "getMultipleAccountsInfoAndContext" | "getSlot" |
    "getBlockHeight" | "getLatestBlockhash">;
  const placementKey = JSON.stringify([escrow.toBase58(), round.toBase58(),
    owner.toBase58(), "place_referral_play_bet_v4"]);
  const capability = () => ({ version: 4, enabled: true,
    programId: programId.toBase58(), genesisHash,
    sponsor: sponsor.toBase58(), programDataSha256: prepared.programDataSha256,
    idlSha256 });
  let placementStatus: unknown = { kind: "finalized_success",
    intentKey: placementKey, signature: "2".repeat(87) };
  const placementApi: V4PlacementApi = {
    capabilities: async () => capability(),
    submit: async () => ({ kind: "submitted", intentKey: placementKey,
      signature: "2".repeat(87) }),
    status: async () => {
      if (placementStatus instanceof Error) throw placementStatus;
      return placementStatus;
    },
  };
  let offers = 0;
  let clicks = 0;
  const cashoutApi: V4CashoutTicketApi = {
    capabilities: async () => capability(),
    offer: async ({ placementKey: offered, roundId: offeredRound, transactionBase64 }) => {
      offers++;
      assert.equal(offered, placementKey);
      assert.equal(offeredRound, "0");
      const digest = createHash("sha256").update(Buffer.from(transactionBase64, "base64"))
        .digest("hex");
      const nonce = randomBytes(32).toString("base64url");
      const expiresAtMs = Date.now() + 20_000;
      const message = JSON.stringify(["Parabola V4 cashout click", 1,
        genesisHash, programId.toBase58(), placementKey,
        round.toBase58(), playBet.toBase58(), owner.toBase58(),
        session.delegate.toBase58(), digest, nonce, expiresAtMs]);
      return { nonce, message, expiresAtMs, round: round.toBase58(),
        playBet: playBet.toBase58(), owner: owner.toBase58(),
        delegate: session.delegate.toBase58(),
        signedTransactionSha256: digest };
    },
    click: async () => { clicks++; return { kind: "submitted" }; },
    status: async () => ({ kind: "processing" }),
  };
  const flow = new SourceOnlyV4PlayFlow({ session, prepared, connection,
    idlBytes, placementApi, cashoutApi });
  return { flow, session, prepared, r, b, capability,
    connection, placementApi, cashoutApi,
    setPlacementStatus: (value: unknown) => { placementStatus = value; },
    offers: () => offers, clicks: () => clicks };
}

test("V4 flow prepares one ticket from a signed placement and an open chain bet", async () => {
  const f = await fixture();
  try {
    assert.equal(f.flow.placementState, "idle");
    const placed = await f.flow.place() as { kind: string };
    assert.equal(placed.kind, "submitted");
    assert.equal(f.flow.placementState, "attempted");
    await assert.rejects(f.flow.place(), /already attempted/);
    const observed = await f.flow.observe("processed");
    assert.equal(observed.position.kind, "present");
    assert.equal((observed.journal as { kind: string }).kind, "finalized_success");
    f.setPlacementStatus({ kind: "reserved_unsigned", intentKey: (observed.journal as {
      intentKey: string }).intentKey, signature: "2".repeat(87) });
    await assert.rejects(f.flow.prepareCashout(), /signed placement/);
    assert.equal(f.offers(), 0);
    f.setPlacementStatus({ kind: "signed", intentKey: (observed.journal as {
      intentKey: string }).intentKey, signature: "2".repeat(87) });
    await f.flow.prepareCashout();
    assert.equal(f.flow.cashoutState, "ready");
    assert.equal(f.offers(), 1);
    await assert.rejects(f.flow.prepareCashout(), /already active/);
    assert.deepEqual(await f.flow.clickCashout(), { kind: "submitted" });
    assert.equal(f.flow.cashoutState, "clicked");
    await assert.rejects(f.flow.clickCashout(), /no usable prepared ticket/);
    assert.equal(f.clicks(), 1);
    assert.deepEqual(await f.flow.cashoutStatus(), { kind: "processing" });
  } finally { f.flow.dispose(); f.session.dispose(); }
  assert.equal(f.flow.cashoutState, "closed");
  assert.equal(f.flow.placementState, "closed");
  await assert.rejects(f.flow.observe(), /flow is closed/);
});

test("V4 flow keeps a failed offer alive for its automatic ticket retry", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const f = await fixture();
  let offers = 0;
  const states: string[] = [];
  const flow = new SourceOnlyV4PlayFlow({ session: f.session,
    prepared: f.prepared, connection: f.connection,
    idlBytes, placementApi: f.placementApi,
    cashoutApi: { ...f.cashoutApi, offer: async (input) => {
      if (++offers === 1) throw new Error("temporary offer timeout");
      return f.cashoutApi.offer(input);
    } } });
  try {
    await assert.rejects(flow.prepareCashout(() => {
      states.push(flow.cashoutState);
    }), /temporary offer timeout/);
    assert.equal(flow.cashoutState, "expired");
    t.mock.timers.tick(2_000);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(flow.cashoutState, "ready");
    assert.equal(offers, 2);
    assert.ok(states.includes("ready"));
  } finally {
    flow.dispose();
    f.flow.dispose();
    f.session.dispose();
    t.mock.timers.reset();
  }
});

test("V4 referral cashout samples its tip after the processed account response", async () => {
  const f = await fixture();
  const read = f.connection.getMultipleAccountsInfoAndContext;
  let snapshotFinished = false;
  f.connection.getMultipleAccountsInfoAndContext = async (keys, config) => {
    const snapshot = await read(keys, config);
    if (keys.length === 3) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      snapshotFinished = true;
      return { ...snapshot, context: { slot: 123 } };
    }
    return snapshot;
  };
  f.connection.getSlot = async () => {
    assert.ok(snapshotFinished, "parallel tip may predate the account response");
    return 124;
  };
  try {
    await f.flow.prepareCashout();
    assert.equal(f.flow.cashoutState, "ready");
    assert.equal(f.offers(), 1);
  } finally { f.flow.dispose(); f.session.dispose(); }
});

test("V4 referral cashout keeps the three-slot freshness bound with limited rereads", async () => {
  const f = await fixture();
  const read = f.connection.getMultipleAccountsInfoAndContext;
  const floors: Array<number | undefined> = [];
  f.connection.getMultipleAccountsInfoAndContext = async (keys, config) => {
    if (keys.length === 3) {
      floors.push(typeof config === "object" ? config.minContextSlot : undefined);
    }
    return read(keys, config);
  };
  f.connection.getSlot = async () => 124;
  try {
    await assert.rejects(f.flow.prepareCashout(), /snapshot is stale/);
    assert.deepEqual(floors, [undefined, 124, 124]);
    assert.equal(f.offers(), 0);
    assert.notEqual(f.flow.cashoutState, "ready");
  } finally { f.flow.dispose(); f.session.dispose(); }
});

test("V4 flow refuses a campaign mismatch and an altered candidate IDL", async () => {
  const f = await fixture();
  try {
    Keypair.generate().publicKey.toBuffer().copy(f.b, 168);
    await assert.rejects(f.flow.prepareCashout(), /differs from the reviewed placement/);
    assert.equal(f.offers(), 0);
  } finally { f.flow.dispose(); f.session.dispose(); }
  const another = await fixture();
  try {
    const wrongIdl = Uint8Array.from(idlBytes);
    wrongIdl[0] ^= 1;
    const flow = new SourceOnlyV4PlayFlow({ session: another.session,
      prepared: another.prepared, connection: another.connection,
      idlBytes: wrongIdl, placementApi: another.placementApi,
      cashoutApi: another.cashoutApi });
    try { await assert.rejects(flow.prepareCashout(), /IDL differs/); }
    finally { flow.dispose(); }
  } finally { another.flow.dispose(); another.session.dispose(); }
});

test("V4 flow still shows on-chain position when the sponsor journal is unavailable", async () => {
  const f = await fixture();
  try {
    f.setPlacementStatus(new Error("journal unavailable"));
    const observed = await f.flow.observe("finalized");
    assert.deepEqual(observed.journal, { kind: "unverified" });
    assert.equal(observed.position.kind, "present");
    assert.equal(observed.position.kind === "present" &&
      observed.position.outcome, "open");
    const quote = multiplierAtSlot(100n, 110n, 260n);
    f.r[189] = 1;
    f.r.writeUInt32LE(quote, 160);
    f.b.writeUInt32LE(quote, 252);
    f.b.writeBigUInt64LE(110n, 256);
    f.b.writeBigUInt64LE(10_000_000n * BigInt(quote) / 10_000n, 272);
    f.b.writeBigUInt64LE(119n, 288);
    f.b[296] = 1;
    const settled = await f.flow.observe("finalized");
    assert.deepEqual(settled.journal, { kind: "unverified" });
    assert.equal(settled.position.kind === "present" &&
      settled.position.outcome, "won");
    await assert.rejects(f.flow.prepareCashout(), /signed placement/);
    assert.equal(f.offers(), 0);
  } finally { f.flow.dispose(); f.session.dispose(); }
});

test("V4 observation cannot return an old wallet position after disposal", async () => {
  const f = await fixture();
  let resolveStatus!: (value: unknown) => void;
  f.setPlacementStatus(new Promise((resolve) => { resolveStatus = resolve; }));
  const pending = f.flow.observe();
  f.flow.dispose();
  resolveStatus({ kind: "processing" });
  await assert.rejects(pending, /flow is closed/);
  f.session.dispose();
});
