import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
import { Keypair } from "@solana/web3.js";
import { InMemoryPlaySession, type V4PreparedSponsoredCashout }
  from "./play-session.ts";
import { SourceOnlyV4CashoutTicketClient,
  V4CashoutClickUncertainError,
  createV4CashoutTicketHttpApi,
  type V4CashoutTicketApi } from "./v4-cashout-ticket-client.ts";

function fixture() {
  const programId = Keypair.generate().publicKey;
  const owner = Keypair.generate().publicKey;
  const sponsor = Keypair.generate().publicKey;
  const round = Keypair.generate().publicKey;
  const playBet = Keypair.generate().publicKey;
  const genesisHash = "ticket-client-test-genesis";
  const session = new InMemoryPlaySession({ programId, owner,
    genesisHash, expiresAtSlot: 1_000n, maxStake: 20_000_000n,
    maxCumulativeStake: 100_000_000n }, 100n);
  session.activate({ owner, delegate: session.delegate,
    expiresAtSlot: 1_000n, maxStake: 20_000_000n,
    maxCumulativeStake: 100_000_000n, usedStake: 0n,
    active: true }, 100n);
  const position = { placementKey: "finalized-placement", roundId: 0n,
    round, playBet, sponsor, programDataSha256: "ef".repeat(32),
    idlSha256: "cd".repeat(32) };
  const capability = () => ({ version: 4, enabled: true,
    programId: programId.toBase58(), genesisHash,
    sponsor: sponsor.toBase58(),
    programDataSha256: position.programDataSha256,
    idlSha256: position.idlSha256 });
  const candidate = (digest = "ab".repeat(32)):
      V4PreparedSponsoredCashout => ({
    kind: "source-only-v4-cashout-candidate",
    serializedTransaction: new Uint8Array([1, 2, 3]),
    transactionBase64: "AQID",
    signedTransactionSha256: digest, round, playBet, sponsor,
    owner, delegate: session.delegate, lastValidBlockHeight: 1_000,
  });
  const challenge = (digest: string) => {
    const nonce = randomBytes(32).toString("base64url");
    const expiresAtMs = Date.now() + 30_000;
    const message = JSON.stringify(["Parabola V4 cashout click", 1,
      genesisHash, programId.toBase58(), position.placementKey,
      round.toBase58(), playBet.toBase58(), owner.toBase58(),
      session.delegate.toBase58(), digest, nonce, expiresAtMs]);
    return { nonce, message, expiresAtMs,
      round: round.toBase58(), playBet: playBet.toBase58(),
      owner: owner.toBase58(), delegate: session.delegate.toBase58(),
      signedTransactionSha256: digest };
  };
  return { session, position, candidate, challenge, capability };
}

test("V4 browser ticket checks capability and exact challenge before becoming ready", async () => {
  const f = fixture();
  let offers = 0;
  const api: V4CashoutTicketApi = {
    capabilities: async () => ({ version: 4, enabled: false }),
    offer: async () => { offers++; return f.challenge("ab".repeat(32)); },
    click: async () => ({ kind: "submitted" }), status: async () => ({ kind: "none" }),
  };
  const closed = new SourceOnlyV4CashoutTicketClient(f.session,
    f.position, async () => f.candidate(), api);
  await assert.rejects(closed.start(), /differs from the reviewed position/);
  assert.equal(offers, 0);
  closed.dispose();

  const mismatched = new SourceOnlyV4CashoutTicketClient(f.session,
    f.position, async () => f.candidate(), {
      ...api, capabilities: async () => ({ ...f.capability(),
        idlSha256: "ff".repeat(32) }),
    });
  await assert.rejects(mismatched.start(), /differs from the reviewed position/);
  assert.equal(offers, 0);
  mismatched.dispose();

  const enabled = { ...api, capabilities: async () => f.capability(),
    offer: async () => f.challenge("cd".repeat(32)) };
  const client = new SourceOnlyV4CashoutTicketClient(f.session,
    f.position, async () => f.candidate(), enabled);
  await assert.rejects(client.start(), /differs from the verified position/);
  assert.notEqual(client.state, "ready");
  client.dispose();
  f.session.dispose();
});

test("V4 ticket retry reuses the delegate-signed candidate after an offer timeout", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const f = fixture();
  let preparations = 0;
  let offers = 0;
  const raw: string[] = [];
  const client = new SourceOnlyV4CashoutTicketClient(f.session,
    f.position, async () => { preparations++; return f.candidate(); }, {
      capabilities: async () => f.capability(),
      offer: async (input) => {
        raw.push(input.transactionBase64);
        if (++offers === 1) throw new Error("temporary offer timeout");
        return f.challenge("ab".repeat(32));
      },
      click: async () => ({ kind: "submitted" }),
      status: async () => ({ kind: "none" }),
    });
  try {
    await assert.rejects(client.start(), /temporary offer timeout/);
    assert.equal(client.state, "expired");
    t.mock.timers.tick(2_000);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(client.state, "ready");
    assert.equal(preparations, 1);
    assert.equal(offers, 2);
    assert.deepEqual(raw, ["AQID", "AQID"]);
  } finally {
    client.dispose();
    f.session.dispose();
    t.mock.timers.reset();
  }
});

test("a rejected fresh session grant cannot click an older ready ticket or consume its one-shot state", async () => {
  const f = fixture();
  let clicks = 0;
  const client = new SourceOnlyV4CashoutTicketClient(f.session, f.position,
    async () => f.candidate(), {
      capabilities: async () => f.capability(),
      offer: async () => f.challenge("ab".repeat(32)),
      click: async () => { clicks += 1; return { kind: "submitted" }; },
      status: async () => ({ kind: "none" }),
    });
  const grant = { owner: f.session.owner, delegate: f.session.delegate,
    expiresAtSlot: f.session.expiresAtSlot, maxStake: f.session.maxStake,
    maxCumulativeStake: f.session.maxCumulativeStake,
    usedStake: f.session.maxCumulativeStake, active: true };
  try {
    await client.start();
    assert.equal(client.state, "ready");
    assert.equal(f.session.canSign, true);
    assert.throws(() => f.session.activate({ ...grant, active: false }, 110n), /inactive/);
    assert.equal(f.session.canSign, false);
    await assert.rejects(client.click(), /Authorize and verify/);
    assert.equal(clicks, 0);
    assert.notEqual(client.state, "clicked");
    // Recovery needs a fresh verified grant; zero wager allowance does not
    // prevent requesting cashout for this existing bet.
    f.session.activate(grant, 111n);
    assert.equal(f.session.canSign, true);
    await client.click();
    assert.equal(clicks, 1);
    assert.equal(client.state, "clicked");
    await assert.rejects(client.click(), /no usable prepared ticket/);
    assert.equal(clicks, 1);
  } finally { client.dispose(); f.session.dispose(); }
});

test("V4 browser click uses the delivered ticket during an in-flight refresh once", async () => {
  const f = fixture();
  let releaseRefresh!: (value: unknown) => void;
  const delayed = new Promise<unknown>((resolve) => { releaseRefresh = resolve; });
  let markRefreshStarted!: () => void;
  const refreshStarted = new Promise<void>((resolve) => {
    markRefreshStarted = resolve;
  });
  let offers = 0;
  let clicks = 0;
  const api: V4CashoutTicketApi = {
    capabilities: async () => f.capability(),
    async offer(input) {
      assert.equal(input.placementKey, f.position.placementKey);
      assert.equal(input.roundId, "0");
      assert.equal(input.transactionBase64, "AQID");
      if (++offers === 1) return f.challenge("ab".repeat(32));
      markRefreshStarted();
      return delayed;
    },
    async click(input) {
      clicks++;
      assert.equal(input.placementKey, f.position.placementKey);
      assert.match(input.delegateSignatureBase64url, /^[A-Za-z0-9_-]{86}$/);
      throw new Error("ambiguous transport");
    },
    status: async () => ({ kind: "processing" }),
  };
  const client = new SourceOnlyV4CashoutTicketClient(f.session,
    f.position, async () => f.candidate(), api);
  try {
    await client.start();
    assert.equal(client.state, "ready");
    const refreshing = client.refresh();
    await refreshStarted;
    assert.equal(client.state, "ready");
    await assert.rejects(client.click(), V4CashoutClickUncertainError);
    assert.equal(client.state, "clicked");
    releaseRefresh(f.challenge("ab".repeat(32)));
    await refreshing;
    await assert.rejects(client.click(), (error: unknown) =>
      error instanceof Error &&
      !(error instanceof V4CashoutClickUncertainError) &&
      /no usable prepared ticket/.test(error.message));
    assert.equal(clicks, 1);
    assert.deepEqual(await client.status(), { kind: "processing" });
  } finally {
    client.dispose();
    f.session.dispose();
  }
});

test("V4 ready ticket disables at its local expiry while renewal is stalled", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const f = fixture();
  let releaseRefresh!: (value: unknown) => void;
  const delayed = new Promise<unknown>((resolve) => { releaseRefresh = resolve; });
  let markRefreshStarted!: () => void;
  const refreshStarted = new Promise<void>((resolve) => {
    markRefreshStarted = resolve;
  });
  let offers = 0;
  let clicks = 0;
  const states: string[] = [];
  let client!: SourceOnlyV4CashoutTicketClient;
  client = new SourceOnlyV4CashoutTicketClient(f.session, f.position,
    async () => f.candidate(), {
      capabilities: async () => f.capability(),
      offer: async () => {
        if (++offers === 1) return f.challenge("ab".repeat(32));
        markRefreshStarted();
        return delayed;
      },
      click: async () => { clicks++; return { kind: "submitted" }; },
      status: async () => ({ kind: "none" }),
    }, () => { states.push(client.state); });
  try {
    await client.start();
    assert.equal(client.state, "ready");
    const renewal = client.refresh();
    await refreshStarted;
    t.mock.timers.tick(17_999);
    assert.equal(client.state, "ready");
    const notices = states.length;
    t.mock.timers.tick(1);
    assert.equal(client.state, "refreshing");
    assert.equal(states.length, notices + 1);
    assert.equal(states.at(-1), "refreshing");
    await assert.rejects(client.click(), (error: unknown) =>
      error instanceof Error &&
      !(error instanceof V4CashoutClickUncertainError) &&
      /no usable prepared ticket/.test(error.message));
    assert.equal(clicks, 0);
    client.dispose();
    releaseRefresh(f.challenge("ab".repeat(32)));
    await renewal;
  } finally {
    client.dispose();
    f.session.dispose();
    t.mock.timers.reset();
  }
});

test("slow ticket preparation starts the usable window at issuance and rejects an old issue", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const f = fixture();
  const digest = "ab".repeat(32);
  let release!: (value: unknown) => void;
  let offered!: () => void;
  const offerStarted = new Promise<void>((resolve) => { offered = resolve; });
  const delayed = new Promise<unknown>((resolve) => { release = resolve; });
  const api: V4CashoutTicketApi = {
    capabilities: async () => f.capability(),
    offer: async () => { offered(); return delayed; },
    click: async () => ({ kind: "submitted" }),
    status: async () => ({ kind: "none" }),
  };
  const client = new SourceOnlyV4CashoutTicketClient(f.session,
    f.position, async () => f.candidate(), api);
  try {
    const starting = client.start();
    await offerStarted;
    t.mock.timers.tick(19_000);
    release(f.challenge(digest));
    await starting;
    assert.equal(client.state, "ready");
    assert.deepEqual(await client.click(), { kind: "submitted" });

    let staleRelease!: (value: unknown) => void;
    let staleOffered!: () => void;
    const staleStarted = new Promise<void>((resolve) => { staleOffered = resolve; });
    const staleResponse = new Promise<unknown>((resolve) => { staleRelease = resolve; });
    const oldChallenge = f.challenge(digest);
    const stale = new SourceOnlyV4CashoutTicketClient(f.session,
      f.position, async () => f.candidate(), {
        ...api, offer: async () => { staleOffered(); return staleResponse; },
      });
    try {
      const startingStale = stale.start();
      await staleStarted;
      t.mock.timers.tick(19_000);
      staleRelease(oldChallenge);
      await assert.rejects(startingStale, /arrived too late to use/);
      assert.notEqual(stale.state, "ready");
    } finally { stale.dispose(); }
  } finally {
    client.dispose();
    f.session.dispose();
    t.mock.timers.reset();
  }
});

test("V4 browser HTTP transport uses only the scoped JSON endpoints", async (t) => {
  const originalTimeout = AbortSignal.timeout.bind(AbortSignal);
  const deadlines: number[] = [];
  t.mock.method(AbortSignal, "timeout", (ms: number) => {
    deadlines.push(ms);
    return originalTimeout(ms);
  });
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetcher = async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init: init! });
    return new Response(JSON.stringify(String(input).endsWith("cashout-click")
      ? { kind: "submitted", cashoutKey: "cashout/1",
        signature: "2".repeat(87) }
      : { version: 4, enabled: true }),
      { status: String(input).endsWith("cashout-click") ? 202 : 200 });
  };
  assert.throws(() => createV4CashoutTicketHttpApi(
    "http://public.example:8787", fetcher as typeof fetch), /secure origin/);
  const api = createV4CashoutTicketHttpApi("http://localhost:8787",
    fetcher as typeof fetch);
  assert.deepEqual(await api.capabilities(), { version: 4, enabled: true });
  await api.offer({ placementKey: "placement", roundId: "0",
    transactionBase64: "AQID" });
  assert.deepEqual(await api.click({ placementKey: "placement", nonce: "n",
    delegateSignatureBase64url: "signature" }), {
    kind: "submitted", cashoutKey: "cashout/1", signature: "2".repeat(87),
  });
  await api.status("placement/key");
  assert.deepEqual(calls.map((call) => call.url), [
    "http://localhost:8787/api/play-v4/capabilities",
    "http://localhost:8787/api/play-v4/cashout-ticket",
    "http://localhost:8787/api/play-v4/cashout-click",
    "http://localhost:8787/api/play-v4/cashout-status?placementKey=placement%2Fkey",
  ]);
  assert.deepEqual(JSON.parse(String(calls[1]!.init.body)), {
    placementKey: "placement", roundId: "0", transactionBase64: "AQID",
  });
  for (const call of calls) {
    assert.equal(call.init.cache, "no-store");
    assert.equal(call.init.credentials, "omit");
    assert.ok(call.init.signal instanceof AbortSignal);
  }
  assert.deepEqual(deadlines, [5_000, 24_000, 4_000, 5_000]);
});

test("a stalled V4 cashout click times out once and remains uncertain", async (t) => {
  const originalTimeout = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, "timeout", (ms: number) => {
    assert.ok(ms > 0 && ms <= 24_000);
    return originalTimeout(20);
  });
  const f = fixture();
  let clicks = 0;
  const fetcher = async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).endsWith("/capabilities")) {
      return new Response(JSON.stringify(f.capability()), { status: 200 });
    }
    if (String(input).endsWith("/cashout-ticket")) {
      return new Response(JSON.stringify(f.challenge("ab".repeat(32))),
        { status: 200 });
    }
    clicks++;
    return new Promise<Response>((_resolve, reject) => {
      init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason),
        { once: true });
    });
  };
  const client = new SourceOnlyV4CashoutTicketClient(f.session,
    f.position, async () => f.candidate(),
    createV4CashoutTicketHttpApi("http://localhost:8787",
      fetcher as typeof fetch));
  try {
    await client.start();
    await assert.rejects(client.click(), V4CashoutClickUncertainError);
    assert.equal(client.state, "clicked");
    assert.equal(clicks, 1);
    await assert.rejects(client.click(), /no usable prepared ticket/);
  } finally { client.dispose(); f.session.dispose(); }
});

test("V4 click transport does not call an unresolved HTTP 202 a sent request", async () => {
  for (const body of [
    { error: "click unresolved", attempt: { kind: "processing" } },
    { kind: "submission_unknown", cashoutKey: "cashout/1",
      signature: "2".repeat(87) },
    { kind: "submitted", cashoutKey: "cashout/1", signature: "bad" },
  ]) {
    let clicks = 0;
    const api = createV4CashoutTicketHttpApi("http://localhost:8787",
      (async (input: RequestInfo | URL) => {
        assert.match(String(input), /cashout-click$/);
        clicks++;
        return new Response(JSON.stringify(body), { status: 202 });
      }) as typeof fetch);
    await assert.rejects(api.click({ placementKey: "placement", nonce: "n",
      delegateSignatureBase64url: "signature" }), /acknowledgement is uncertain/);
    assert.equal(clicks, 1);
  }
});
