import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { BN, BorshAccountsCoder, type Idl } from "@coral-xyz/anchor";
import { Keypair, PublicKey, Transaction,
  type AccountInfo, type Connection } from "@solana/web3.js";
import { inspectV4SponsoredCashout }
  from "../../../engine/src/referral-v4-cashout-inspector.ts";
import { InMemoryPlaySession } from "./play-session.ts";
import { prepareV4UnboundSponsoredCashout }
  from "./v4-unbound-cashout.ts";
import { SourceOnlyV4UnboundPlayFlow }
  from "./v4-unbound-play-flow.ts";
import { prepareV4UnboundOwnerCashout }
  from "./v4-unbound-owner-cashout.ts";
import type { V4PlacementApi } from "./v4-placement-client.ts";
import type { V4CashoutTicketApi }
  from "./v4-cashout-ticket-client.ts";

const digest = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");
function seed(value: bigint): Buffer {
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64LE(value);
  return bytes;
}

async function fixture() {
  const programId = Keypair.generate().publicKey;
  const owner = Keypair.generate().publicKey;
  const sponsor = Keypair.generate().publicKey;
  const session = new InMemoryPlaySession({ owner, programId,
    genesisHash: "unbound-cashout-test-genesis", expiresAtSlot: 300n,
    maxStake: 20_000_000n, maxCumulativeStake: 100_000_000n }, 80n);
  const idl = JSON.parse(readFileSync(new URL(
    "../../../../review-candidates/v4-devnet-2026-09-27/crash_bankroll.devnet.json",
    import.meta.url), "utf8")) as Idl;
  idl.address = programId.toBase58();
  const idlBytes = Buffer.from(JSON.stringify(idl));
  const loader = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
  const programDataAddress = PublicKey.findProgramAddressSync([
    programId.toBytes()], loader)[0];
  const pda = (name: string, ...parts: Uint8Array[]) =>
    PublicKey.findProgramAddressSync([Buffer.from(name), ...parts], programId);
  const [round, roundBump] = pda("round", seed(7n));
  const [bet, betBump] = pda("play_bet", round.toBytes(), owner.toBytes());
  const [sessionAddress, sessionBump] = pda("play_session", owner.toBytes());
  const pointer = Buffer.alloc(36);
  pointer.writeUInt32LE(2, 0);
  programDataAddress.toBuffer().copy(pointer, 4);
  const programData = Buffer.alloc(100, 7);
  programData.writeUInt32LE(3, 0);
  programData.writeBigUInt64LE(40n, 4);
  const account = (bytes: Buffer, accountOwner = programId,
    executable = false): AccountInfo<Buffer> => ({ data: bytes,
      owner: accountOwner, executable, lamports: 1_000_000,
      rentEpoch: 0 });
  const data = (name: string, size: number, bump: number) => {
    const bytes = Buffer.alloc(size);
    createHash("sha256").update(`account:${name}`).digest().copy(bytes, 0, 0, 8);
    bytes[size - 1] = bump;
    return bytes;
  };
  const roundData = data("Round", 191, roundBump);
  pda("vault")[0].toBuffer().copy(roundData, 8);
  roundData.writeBigUInt64LE(7n, 40);
  roundData.writeBigUInt64LE(100n, 48);
  roundData.writeBigUInt64LE(220n, 56);
  const betData = data("PlayBet", 186, betBump);
  for (const [at, key] of [[8, round], [40, owner],
    [72, session.delegate], [104, sponsor]] as const) {
    key.toBuffer().copy(betData, at);
  }
  betData.writeBigUInt64LE(10_000_000n, 136);
  betData.writeUInt32LE(20_000, 144);
  betData.writeBigUInt64LE(20_000_000n, 148);
  const sessionData = await new BorshAccountsCoder(idl).encode(
    "PlaySession", { owner, delegate: session.delegate,
      expires_at_slot: new BN(300), max_stake: new BN(20_000_000),
      max_cumulative_stake: new BN(100_000_000),
      used_stake: new BN(10_000_000), active: true,
      bump: sessionBump });
  const accounts = new Map<string, AccountInfo<Buffer>>([
    [programId.toBase58(), account(pointer, loader, true)],
    [programDataAddress.toBase58(), account(programData, loader)],
    [round.toBase58(), account(roundData)],
    [bet.toBase58(), account(betData)],
    [sessionAddress.toBase58(), account(sessionData)],
  ]);
  let tip = 110;
  let advanceOnCodeRead = 0;
  const connection = {
    getGenesisHash: async () => session.genesisHash,
    getMultipleAccountsInfoAndContext: async (keys: PublicKey[]) => {
      if (keys.length === 2 && keys[0]?.equals(programId) && advanceOnCodeRead) {
        tip = advanceOnCodeRead;
        advanceOnCodeRead = 0;
      }
      return { context: { slot: keys.length === 2 ? 80 : tip - 1 },
        value: keys.map((key) => accounts.get(key.toBase58()) ?? null) };
    },
    getSlot: async () => tip,
    getBlockHeight: async () => 200,
    getLatestBlockhash: async () => ({
      blockhash: Keypair.generate().publicKey.toBase58(),
      lastValidBlockHeight: 400,
    }),
  } as unknown as Pick<Connection, "getGenesisHash" |
    "getMultipleAccountsInfoAndContext" | "getSlot" |
    "getBlockHeight" | "getLatestBlockhash">;
  const review = { programId, genesisHash: session.genesisHash,
    reviewedProgramDataSha256: digest(programData),
    reviewedIdlSha256: digest(idlBytes), idlBytes,
    campaignIdHash: createHash("sha256").update("campaign").digest(),
    policyHash: createHash("sha256").update("policy").digest() };
  const input = { connection, review, session, sponsor, roundId: 7n };
  return { input, session, sponsor, betData, roundData, programData,
    round, bet, accounts,
    setTip: (value: number) => { tip = value; },
    advanceOnCodeRead: (value: number) => { advanceOnCodeRead = value; } };
}

test("unbound cashout candidate is accepted by the engine's exact legacy inspector", async () => {
  const f = await fixture();
  try {
    const candidate = await prepareV4UnboundSponsoredCashout(f.input);
    assert.equal(candidate.kind, "source-only-v4-cashout-candidate");
    assert.equal(Transaction.from(candidate.serializedTransaction)
      .verifySignatures(false), true);
    const inspected = inspectV4SponsoredCashout(candidate.serializedTransaction,
      { genesisHash: f.input.review.genesisHash,
        programId: f.input.review.programId,
        programDataSha256: f.input.review.reviewedProgramDataSha256,
        idlSha256: f.input.review.reviewedIdlSha256,
        idlBytes: f.input.review.idlBytes },
      { owner: f.session.owner, delegate: f.session.delegate,
        sponsor: f.sponsor, roundId: 7n, routeKind: "unbound" });
    assert.equal(inspected.playBet, candidate.playBet.toBase58());
    assert.equal(inspected.routeKind, "unbound");
  } finally { f.session.dispose(); }
});

test("unbound cashout candidate can be prepared before the first flight slot", async () => {
  const f = await fixture();
  try {
    f.setTip(90);
    const candidate = await prepareV4UnboundSponsoredCashout(f.input);
    assert.equal(Transaction.from(candidate.serializedTransaction)
      .verifySignatures(false), true);
    f.setTip(221);
    await assert.rejects(prepareV4UnboundSponsoredCashout(f.input),
      /cap window closed|stale/);
  } finally { f.session.dispose(); }
});

test("unbound cashout refuses changed sponsor, requested bet, and expired cap", async () => {
  const f = await fixture();
  try {
    Keypair.generate().publicKey.toBuffer().copy(f.betData, 104);
    await assert.rejects(prepareV4UnboundSponsoredCashout(f.input),
      /open delegated PlayBet/);
    f.sponsor.toBuffer().copy(f.betData, 104);
    f.betData.writeUInt32LE(10_103, 156);
    f.betData.writeBigUInt64LE(101n, 160);
    await assert.rejects(prepareV4UnboundSponsoredCashout(f.input),
      /open delegated PlayBet/);
    f.betData.writeUInt32LE(0, 156);
    f.betData.writeBigUInt64LE(0n, 160);
    f.setTip(144);
    await assert.rejects(prepareV4UnboundSponsoredCashout(f.input),
      /cap window closed|stale/);
  } finally { f.session.dispose(); }
});

test("unbound flow retries a failed offer then uses one popup-free click", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const f = await fixture();
  const { session, sponsor, round, bet, input } = f;
  const placementKey = JSON.stringify(["unbound-play-v4", round.toBase58(),
    session.owner.toBase58(), "place_play_bet"]);
  const prepared = { kind: "source-only-v4-unbound-placement-candidate" as const,
    owner: session.owner, delegate: session.delegate, sponsor,
    round, roundId: 7n, playBet: bet, stake: 10_000_000n,
    maxCashoutBps: 20_000,
    programDataSha256: input.review.reviewedProgramDataSha256,
    idlSha256: input.review.reviewedIdlSha256,
    serializedTransaction: Uint8Array.from([1, 2, 3]),
    transactionBase64: "AQID", lastValidBlockHeight: 400 };
  const capability = () => ({ version: 4, enabled: true,
    programId: input.review.programId.toBase58(),
    genesisHash: input.review.genesisHash,
    sponsor: sponsor.toBase58(),
    programDataSha256: prepared.programDataSha256,
    idlSha256: prepared.idlSha256 });
  let journal: unknown = { kind: "finalized_success", intentKey: placementKey,
    signature: "2".repeat(87) };
  const placementApi: V4PlacementApi = { route: "unbound",
    capabilities: async () => capability(),
    submit: async () => ({ kind: "submitted", intentKey: placementKey,
      signature: "2".repeat(87) }),
    status: async () => journal,
  };
  let offers = 0;
  let clicks = 0;
  const cashoutApi: V4CashoutTicketApi = {
    capabilities: async () => capability(),
    offer: async (offered) => {
      offers++;
      assert.equal(offered.placementKey, placementKey);
      assert.equal(offered.roundId, "7");
      if (offers === 1) throw new Error("temporary offer timeout");
      const digest = createHash("sha256")
        .update(Buffer.from(offered.transactionBase64, "base64"))
        .digest("hex");
      const nonce = randomBytes(32).toString("base64url");
      const expiresAtMs = Date.now() + 20_000;
      const message = JSON.stringify(["Parabola V4 cashout click", 1,
        session.genesisHash, session.programId.toBase58(), placementKey,
        round.toBase58(), bet.toBase58(), session.owner.toBase58(),
        session.delegate.toBase58(), digest, nonce, expiresAtMs]);
      return { nonce, message, expiresAtMs,
        round: round.toBase58(), playBet: bet.toBase58(),
        owner: session.owner.toBase58(),
        delegate: session.delegate.toBase58(),
        signedTransactionSha256: digest };
    },
    click: async () => { clicks++; return { kind: "submitted" }; },
    status: async () => ({ kind: "processing" }),
  };
  const flow = new SourceOnlyV4UnboundPlayFlow({
    session, prepared, connection: input.connection, review: input.review,
    placementApi, cashoutApi,
  });
  try {
    assert.equal(flow.placementState, "idle");
    assert.equal((await flow.place() as { kind: string }).kind, "submitted");
    const observed = await flow.observe("processed");
    assert.equal(observed.position.kind, "present");
    journal = { kind: "reserved_unsigned", intentKey: placementKey,
      signature: null };
    await assert.rejects(flow.prepareCashout(), /signed placement/);
    journal = { kind: "signed", intentKey: placementKey,
      signature: "2".repeat(87) };
    await assert.rejects(flow.prepareCashout(), /temporary offer timeout/);
    assert.equal(flow.cashoutState, "expired");
    t.mock.timers.tick(2_000);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(flow.cashoutState, "ready");
    assert.equal(offers, 2);
    assert.deepEqual(await flow.clickCashout(), { kind: "submitted" });
    assert.equal(clicks, 1);
    await assert.rejects(flow.clickCashout(), /no usable prepared ticket/);
    assert.deepEqual(await flow.cashoutStatus(), { kind: "processing" });
  } finally { flow.dispose(); session.dispose(); t.mock.timers.reset(); }
});

test("unbound owner fallback remains available after session revocation", async () => {
  const f = await fixture();
  try {
    const sessionAddress = PublicKey.findProgramAddressSync([
      Buffer.from("play_session"), f.session.owner.toBuffer()],
      f.input.review.programId)[0];
    const account = f.accounts.get(sessionAddress.toBase58());
    assert.ok(account);
    account.data[104] = 0;
    const result = await prepareV4UnboundOwnerCashout({
      connection: f.input.connection, review: f.input.review,
      owner: f.session.owner, roundId: f.input.roundId,
    });
    assert.equal(result.kind,
      "source-only-v4-unbound-owner-cashout-candidate");
    assert.equal(result.transaction.feePayer?.toBase58(),
      f.session.owner.toBase58());
    assert.equal(result.transaction.instructions.length, 1);
    assert.equal(result.transaction.instructions[0]?.keys[3]?.pubkey.toBase58(),
      f.session.owner.toBase58());
    assert.equal(result.transaction.instructions[0]?.keys[4]?.pubkey.toBase58(),
      f.session.owner.toBase58());
    f.programData[45] ^= 1;
    await assert.rejects(prepareV4UnboundOwnerCashout({
      connection: f.input.connection, review: f.input.review,
      owner: f.session.owner, roundId: f.input.roundId,
    }), /ProgramData changed/);
  } finally { f.session.dispose(); }
});

test("unbound owner fallback samples the flight slot after a slow code pin read", async () => {
  const f = await fixture();
  try {
    f.advanceOnCodeRead(125);
    const result = await prepareV4UnboundOwnerCashout({
      connection: f.input.connection, review: f.input.review,
      owner: f.session.owner, roundId: f.input.roundId,
    });
    assert.equal(result.observedSlot, 125);
  } finally { f.session.dispose(); }
});
