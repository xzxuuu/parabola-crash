import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { Keypair, PublicKey, type AccountInfo, type Connection } from "@solana/web3.js";
import { InMemoryPlaySession,
  type V4PreparedSponsoredPlacement } from "./play-session.ts";
import { SourceOnlyV4PlacementClient, createV4PlacementHttpApi,
  createV4UnboundPlacementHttpApi,
  type V4PlacementApi } from "./v4-placement-client.ts";

function fixture() {
  const programId = Keypair.generate().publicKey;
  const owner = Keypair.generate().publicKey;
  const sponsor = Keypair.generate().publicKey;
  const roundSeed = Buffer.alloc(8);
  roundSeed.writeBigUInt64LE(12n);
  const round = PublicKey.findProgramAddressSync([
    Buffer.from("round"), roundSeed,
  ], programId)[0];
  const playBet = PublicKey.findProgramAddressSync([
    Buffer.from("play_bet_v4"), round.toBuffer(), owner.toBuffer(),
  ], programId)[0];
  const escrow = Keypair.generate().publicKey;
  const session = new InMemoryPlaySession({ owner, programId,
    genesisHash: "v4-placement-test-genesis", expiresAtSlot: 1_000n,
    maxStake: 20_000_000n, maxCumulativeStake: 100_000_000n }, 100n);
  const serializedTransaction = new Uint8Array([1, 2, 3]);
  const prepared: V4PreparedSponsoredPlacement = {
    kind: "source-only-v4-placement-candidate", serializedTransaction,
    transactionBase64: "AQID", owner, delegate: session.delegate,
    sponsor, round, roundId: 12n, playBet,
    escrow, stake: 10_000_000n, maxCashoutBps: 20_000,
    programDataSha256: "ab".repeat(32), idlSha256: "cd".repeat(32),
    lastValidBlockHeight: 400,
  };
  const intentKey = JSON.stringify([escrow.toBase58(), round.toBase58(),
    owner.toBase58(), "place_referral_play_bet_v4"]);
  const capability = () => ({ version: 4, enabled: true,
    programId: programId.toBase58(), genesisHash: session.genesisHash,
    sponsor: sponsor.toBase58(), programDataSha256: prepared.programDataSha256,
    idlSha256: prepared.idlSha256 });
  return { session, prepared, intentKey, capability };
}

test("V4 placement client checks capability and never retries an ambiguous send", async () => {
  const f = fixture();
  let submissions = 0;
  const api: V4PlacementApi = { capabilities: async () => f.capability(),
    async submit(body) {
      submissions++;
      assert.deepEqual(body, { owner: f.session.owner.toBase58(),
        roundId: "12", stake: "10000000", maxCashoutBps: 20_000,
        transactionBase64: "AQID" });
      throw new Error("ambiguous transport");
    },
    status: async () => ({ kind: "signed", intentKey: f.intentKey,
      signature: "2".repeat(87) }),
  };
  try {
    const mismatched = new SourceOnlyV4PlacementClient(f.session,
      f.prepared, { ...api, capabilities: async () => ({ ...f.capability(),
        sponsor: Keypair.generate().publicKey.toBase58() }) });
    await assert.rejects(mismatched.start(), /capability differs/);
    assert.equal(mismatched.state, "idle");
    const client = new SourceOnlyV4PlacementClient(f.session, f.prepared, api);
    await client.start();
    assert.equal(client.state, "ready");
    await assert.rejects(client.submit(), /ambiguous transport/);
    assert.equal(client.state, "attempted");
    await assert.rejects(client.submit(), /already attempted/);
    assert.equal(submissions, 1);
    assert.deepEqual(await client.status(), { kind: "signed",
      intentKey: f.intentKey, signature: "2".repeat(87) });
  } finally { f.session.dispose(); }
});

test("processing acknowledgement is valid but never permits a second placement", async () => {
  const f = fixture();
  let sends = 0;
  const api: V4PlacementApi = {
    capabilities: async () => f.capability(),
    submit: async () => { sends++; return { kind: "processing" }; },
    status: async () => ({ kind: "processing" }),
  };
  try {
    const client = new SourceOnlyV4PlacementClient(f.session, f.prepared, api);
    await client.start();
    assert.deepEqual(await client.submit(), { kind: "processing" });
    assert.deepEqual(await client.status(), { kind: "processing" });
    await assert.rejects(client.submit(), /already attempted/);
    assert.equal(sends, 1);
  } finally { f.session.dispose(); }
});

test("V4 placement client rejects a different journal key after submission", async () => {
  const f = fixture();
  const api: V4PlacementApi = {
    capabilities: async () => f.capability(),
    submit: async () => ({ kind: "submitted", intentKey: "other",
      signature: "2".repeat(87) }),
    status: async () => ({ kind: "signed", intentKey: "other",
      signature: "2".repeat(87) }),
  };
  try {
    const client = new SourceOnlyV4PlacementClient(f.session, f.prepared, api);
    await client.start();
    await assert.rejects(client.submit(), /differs from the reviewed position/);
    assert.equal(client.state, "attempted");
    await assert.rejects(client.status(), /differs from the reviewed position/);
  } finally { f.session.dispose(); }
});

test("V4 placement recovery checks the finalized on-chain position against its prepared wager", async () => {
  const f = fixture();
  const roundBump = PublicKey.findProgramAddressSync([
    Buffer.from("round"), Buffer.from([12, 0, 0, 0, 0, 0, 0, 0]),
  ], f.session.programId)[1];
  const betBump = PublicKey.findProgramAddressSync([
    Buffer.from("play_bet_v4"), f.prepared.round.toBuffer(),
    f.session.owner.toBuffer(),
  ], f.session.programId)[1];
  const r = Buffer.alloc(191);
  createHash("sha256").update("account:Round").digest().copy(r, 0, 0, 8);
  PublicKey.findProgramAddressSync([Buffer.from("vault")], f.session.programId)[0]
    .toBuffer().copy(r, 8);
  r.writeBigUInt64LE(12n, 40);
  r.writeBigUInt64LE(140n, 48);
  r.writeBigUInt64LE(260n, 56);
  r.writeUInt32LE(16_000, 160);
  r[189] = 1;
  r[190] = roundBump;
  const b = Buffer.alloc(298);
  createHash("sha256").update("account:PlayBetV4").digest().copy(b, 0, 0, 8);
  for (const [offset, address] of [
    [8, f.prepared.round], [40, f.session.owner],
    [72, f.session.delegate], [104, f.prepared.sponsor],
    [136, Keypair.generate().publicKey], [168, f.prepared.escrow],
    [200, Keypair.generate().publicKey],
  ] as const) address.toBuffer().copy(b, offset);
  b.writeBigUInt64LE(f.prepared.stake, 232);
  b.writeUInt32LE(f.prepared.maxCashoutBps, 240);
  b.writeBigUInt64LE(20_000_000n, 244);
  b.writeBigUInt64LE(110n, 264);
  b.writeBigUInt64LE(1_000n, 280);
  b.writeBigUInt64LE(270n, 288);
  b[296] = 1;
  b[297] = betBump;
  const account = (data: Buffer): AccountInfo<Buffer> => ({
    data, owner: f.session.programId, executable: false,
    lamports: 1_000_000, rentEpoch: 0,
  });
  const connection = {
    getGenesisHash: async () => f.session.genesisHash,
    getMultipleAccountsInfoAndContext: async () => ({
      context: { slot: 300 }, value: [account(r), account(b)],
    }),
  } as unknown as Pick<Connection,
    "getGenesisHash" | "getMultipleAccountsInfoAndContext">;
  const api: V4PlacementApi = { capabilities: async () => f.capability(),
    submit: async () => ({ kind: "none" }), status: async () => ({ kind: "none" }) };
  try {
    const client = new SourceOnlyV4PlacementClient(f.session, f.prepared, api);
    const result = await client.readPosition(connection);
    assert.equal(result.kind, "present");
    if (result.kind === "present") assert.equal(result.outcome, "lost");
    b.writeBigUInt64LE(f.prepared.stake + 1n, 232);
    b.writeBigUInt64LE(20_000_002n, 244);
    await assert.rejects(client.readPosition(connection), /differs from the reviewed placement/);
    b.writeBigUInt64LE(f.prepared.stake, 232);
    b.writeBigUInt64LE(20_000_000n, 244);
    Keypair.generate().publicKey.toBuffer().copy(b, 168);
    await assert.rejects(client.readPosition(connection), /differs from the reviewed placement/);
  } finally { f.session.dispose(); }
});

test("V4 placement client keeps the reviewed bytes and wager after caller mutation", async () => {
  const f = fixture();
  let sent: unknown;
  const api: V4PlacementApi = {
    capabilities: async () => f.capability(),
    submit: async (body) => { sent = body; return {
      kind: "submission_unknown", intentKey: f.intentKey,
      signature: "2".repeat(87),
    }; },
    status: async () => ({ kind: "none" }),
  };
  try {
    const client = new SourceOnlyV4PlacementClient(f.session, f.prepared, api);
    f.prepared.serializedTransaction[0] = 9;
    Object.assign(f.prepared, { stake: 99_000_000n });
    await client.start();
    assert.equal((await client.submit() as { kind: string }).kind,
      "submission_unknown");
    assert.deepEqual(sent, { owner: f.session.owner.toBase58(), roundId: "12",
      stake: "10000000", maxCashoutBps: 20_000,
      transactionBase64: "AQID" });
  } finally { f.session.dispose(); }
});

test("V4 placement HTTP transport is scoped to the three bounded routes", async () => {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetcher = async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init: init! });
    return new Response(JSON.stringify({ kind: "none" }),
      { status: String(input).endsWith("/placement") ? 202 : 200 });
  };
  assert.throws(() => createV4PlacementHttpApi("http://public.example/",
    fetcher as typeof fetch), /secure origin/);
  const api = createV4PlacementHttpApi("http://localhost:8787",
    fetcher as typeof fetch);
  await api.capabilities();
  await api.submit({ owner: "owner", roundId: "12", stake: "10000000",
    maxCashoutBps: 20_000, transactionBase64: "AQID" });
  await api.status("owner/key", "12");
  assert.deepEqual(calls.map((call) => call.url), [
    "http://localhost:8787/api/play-v4/placement-capabilities",
    "http://localhost:8787/api/play-v4/placement",
    "http://localhost:8787/api/play-v4/placement-status?owner=owner%2Fkey&roundId=12",
  ]);
  assert.deepEqual(JSON.parse(String(calls[1]!.init.body)), {
    owner: "owner", roundId: "12", stake: "10000000",
    maxCashoutBps: 20_000, transactionBase64: "AQID",
  });
  for (const call of calls) {
    assert.equal(call.init.cache, "no-store");
    assert.equal(call.init.credentials, "omit");
    assert.ok(call.init.signal instanceof AbortSignal);
  }
});

test("V4 placement treats only the sponsor's completed no-journal rejection as terminal", async () => {
  const f = fixture();
  const rejection = { error:
    "V4 placement unresolved; check on-chain position before retrying",
    attempt: { kind: "none" } };
  let sends = 0;
  const fetcher = async (input: RequestInfo | URL) => {
    if (String(input).endsWith("/placement-capabilities")) {
      return new Response(JSON.stringify(f.capability()), { status: 200 });
    }
    sends++;
    return new Response(JSON.stringify(rejection), { status: 409 });
  };
  try {
    const client = new SourceOnlyV4PlacementClient(f.session, f.prepared,
      createV4PlacementHttpApi("http://localhost:8787", fetcher as typeof fetch));
    await client.start();
    assert.deepEqual(await client.submit(), { kind: "rejected" });
    assert.equal(client.state, "attempted");
    await assert.rejects(client.submit(), /already attempted/);
    assert.equal(sends, 1);

    for (const attempt of [{ kind: "processing" }, { kind: "signed" }, null]) {
      const uncertain = createV4PlacementHttpApi("http://localhost:8787",
        (async () => new Response(JSON.stringify({ ...rejection, attempt }),
          { status: 409 })) as typeof fetch);
      await assert.rejects(uncertain.submit({ owner: "owner", roundId: "12",
        stake: "10000000", maxCashoutBps: 20_000,
        transactionBase64: "AQID" }), /unresolved/);
    }
  } finally { f.session.dispose(); }
});

test("a stalled V4 placement submission times out without permitting another send", async (t) => {
  const originalTimeout = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, "timeout", (ms: number) => {
    assert.ok(ms > 0 && ms <= 12_000);
    return originalTimeout(20);
  });
  const f = fixture();
  let sends = 0;
  const fetcher = async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).endsWith("/placement-capabilities")) {
      return new Response(JSON.stringify(f.capability()), { status: 200 });
    }
    sends++;
    return new Promise<Response>((_resolve, reject) => {
      init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason),
        { once: true });
    });
  };
  const client = new SourceOnlyV4PlacementClient(f.session, f.prepared,
    createV4PlacementHttpApi("http://localhost:8787", fetcher as typeof fetch));
  try {
    await client.start();
    await assert.rejects(client.submit(), /timeout|aborted/i);
    assert.equal(client.state, "attempted");
    await assert.rejects(client.submit(), /already attempted/);
    assert.equal(sends, 1);
  } finally { f.session.dispose(); }
});

test("unbound placement transport uses only the separately enabled route", async () => {
  const calls: string[] = [];
  const fetcher = async (input: RequestInfo | URL) => {
    calls.push(String(input));
    return new Response(JSON.stringify({ kind: "none" }), {
      status: String(input).endsWith("/unbound-placement") ? 202 : 200,
    });
  };
  const api = createV4UnboundPlacementHttpApi("http://localhost:8787",
    fetcher as typeof fetch);
  await api.capabilities();
  await api.submit({ owner: "owner", roundId: "0", stake: "10000000",
    maxCashoutBps: 20_000, transactionBase64: "AQID" });
  await api.status("owner", "0");
  assert.deepEqual(calls, [
    "http://localhost:8787/api/play-v4/unbound-placement-capabilities",
    "http://localhost:8787/api/play-v4/unbound-placement",
    "http://localhost:8787/api/play-v4/unbound-placement-status?owner=owner&roundId=0",
  ]);
});

test("unbound placement client pins the route and independent journal key", async () => {
  const f = fixture();
  const prepared = { kind: "source-only-v4-unbound-placement-candidate" as const,
    serializedTransaction: f.prepared.serializedTransaction,
    transactionBase64: f.prepared.transactionBase64,
    owner: f.prepared.owner, delegate: f.prepared.delegate,
    sponsor: f.prepared.sponsor, round: f.prepared.round,
    roundId: f.prepared.roundId,
    playBet: PublicKey.findProgramAddressSync([
      Buffer.from("play_bet"), f.prepared.round.toBuffer(),
      f.session.owner.toBuffer()], f.session.programId)[0],
    stake: f.prepared.stake, maxCashoutBps: f.prepared.maxCashoutBps,
    programDataSha256: f.prepared.programDataSha256,
    idlSha256: f.prepared.idlSha256,
    lastValidBlockHeight: f.prepared.lastValidBlockHeight };
  const key = JSON.stringify(["unbound-play-v4", f.prepared.round.toBase58(),
    f.session.owner.toBase58(), "place_play_bet"]);
  const api: V4PlacementApi = { route: "unbound",
    capabilities: async () => f.capability(),
    submit: async () => ({ kind: "submitted", intentKey: key,
      signature: "2".repeat(87) }),
    status: async () => ({ kind: "signed", intentKey: key,
      signature: "2".repeat(87) }),
  };
  try {
    assert.throws(() => new SourceOnlyV4PlacementClient(f.session,
      prepared, { ...api, route: "referral" }), /candidate is invalid/);
    const client = new SourceOnlyV4PlacementClient(f.session, prepared, api);
    await client.start();
    assert.equal((await client.submit() as { intentKey: string }).intentKey,
      key);
    assert.equal((await client.status() as { intentKey: string }).intentKey,
      key);
  } finally { f.session.dispose(); }
});
