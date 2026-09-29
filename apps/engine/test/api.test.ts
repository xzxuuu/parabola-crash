import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { WebSocket } from "ws";
import { EngineApi, type ApiState, type V4CashoutGateway,
  type V4PlacementGateway } from "../src/api.ts";
import { BankrollRpcRateLimitedError } from "../src/bankroll.ts";
import { V4PlacementInputError }
  from "../src/referral-v4-placement-ingress.ts";
import { EngineStore } from "../src/store.ts";
import { createV4CashoutTicketHttpApi }
  from "../../web/src/lib/v4-cashout-ticket-client.ts";

test("HTTP and WebSocket publish confirmed round references and reject disallowed browser origins", async () => {
  const store = new EngineStore(":memory:", randomBytes(32));
  const anchor = store.provisionChain(2).anchor;
  store.reserveRound("0", anchor);
  store.recordOpen("0", "100", "200", "round-pda", "open-signature");
  const state: ApiState = {
    snapshot: () => ({
      status: "ok", serverTime: new Date().toISOString(), currentSlot: "99", multiplierBps: null,
      round: {
        id: "0", phase: "betting", commitment: anchor, chainAnchor: anchor, chainIndex: 0,
        roundAddress: "round-pda", startSlot: "100", endSlot: "200", entropySlotHash: null,
        openSignature: "open-signature", entropySignature: null, revealSignature: null,
        serverSeed: null, crashMultiplierBps: null, revealedAt: null, onChain: true, settlementComplete: false,
      },
    }),
    vault: async () => ({
      address: "vault-pda", nextSeedCommitment: anchor, activeRoundId: "0", vaultLamports: "5000000000",
      shareSupply: "5000000000", slot: "99",
    }),
  };
  const api = new EngineApi(store, state, ["http://localhost:3000"], {
    snapshot: async () => ({
      source: "confirmed-solana-accounts", programId: "program-pda", vaultAddress: "vault-pda", asOfSlot: "99",
      share: {
        navLamports: "5000000000", supply: "5000000000", priceNumeratorLamports: "5000000000",
        priceDenominatorShares: "5000000000", pricePpm: "1000000", returnPpm: "0",
        pendingSettlement: false, basis: "initial-one-lamport-per-share",
      },
      house: {
        status: "complete", windowLimit: 100, allHistory: true, latestOpenedRoundId: null, pendingNewestRoundId: null,
        newestIncludedRoundId: null, oldestIncludedRoundId: null, rounds: [], netToSharesLamports: "0",
        playerStakesLamports: "0", playerPayoutsLamports: "0", protocolFeesLamports: "0",
        operatorBondSlashedLamports: "0",
      },
    }),
  });
  await api.listen("127.0.0.1", 0);
  const port = (api.address() as AddressInfo).port;
  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/state`, { headers: { Origin: "http://localhost:3000" } });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("access-control-allow-origin"), "http://localhost:3000");
    const snapshot = await response.json();
    assert.equal(snapshot.round.serverSeed, null);
    assert.equal(snapshot.round.roundAddress, "round-pda");
    assert.equal((await (await fetch(`http://127.0.0.1:${port}/api/rounds`)).json()).rounds.length, 1);
    assert.equal((await (await fetch(`http://127.0.0.1:${port}/api/vault`)).json()).vaultLamports, "5000000000");
    const bankroll = await fetch(`http://127.0.0.1:${port}/api/bankroll`);
    assert.equal(bankroll.status, 200);
    assert.equal((await bankroll.json()).house.netToSharesLamports, "0");
    const play = await fetch(`http://127.0.0.1:${port}/api/play/capabilities`);
    assert.equal(play.status, 200);
    assert.equal((await play.json()).enabled, false);
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/play/blockhash`)).status, 503);
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/play/submit`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: "{}",
    })).status, 503);
    assert.deepEqual(await (await fetch(`http://127.0.0.1:${port}/api/play-v4/capabilities`)).json(), {
      version: 4, enabled: false,
      reason: "V4 cashout has not been enabled on this deployment",
    });
    assert.deepEqual(await (await fetch(`http://127.0.0.1:${port}/api/play-v4/placement-capabilities`)).json(), {
      version: 4, enabled: false,
      reason: "V4 placement has not been enabled on this deployment",
    });
    assert.deepEqual(await (await fetch(`http://127.0.0.1:${port}/api/play-v4/unbound-placement-capabilities`)).json(), {
      version: 4, enabled: false,
      reason: "V4 unbound-placement has not been enabled on this deployment",
    });
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/play-v4/placement`, {
      method: "POST", headers: { Origin: "http://localhost:3000",
        "Content-Type": "application/json" }, body: "{}",
    })).status, 503);
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/play-v4/unbound-placement`, {
      method: "POST", headers: { Origin: "http://localhost:3000",
        "Content-Type": "application/json" }, body: "{}",
    })).status, 503);
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/play-v4/cashout-status?placementKey=test`)).status, 503);
    state.vault = async () => { throw new Error("RPC failure https://rpc.example/?api-key=PRIVATE_TOKEN"); };
    const failedVault = await fetch(`http://127.0.0.1:${port}/api/vault`);
    assert.equal(failedVault.status, 503);
    assert.deepEqual(await failedVault.json(), { error: "service unavailable" });
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/state`, { headers: { Origin: "https://evil.example" } })).status, 403);

    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { Origin: "http://localhost:3000" } });
    try {
      const [initial] = await once(ws, "message");
      assert.equal(JSON.parse(String(initial)).type, "snapshot");
      const next = once(ws, "message");
      api.broadcast("tick", { roundId: "0", multiplierBps: 10_103, slot: "101", authoritativeForCashout: false });
      const [message] = await next;
      assert.deepEqual(JSON.parse(String(message)).data, {
        roundId: "0", multiplierBps: 10_103, slot: "101", authoritativeForCashout: false,
      });
      const closed = once(ws, "close");
      ws.send(JSON.stringify({ type: "place_bet", amount: "1000000000" }));
      const [code] = await closed;
      assert.equal(code, 1008, "the live feed must reject client commands");
    } finally { ws.terminate(); }
  } finally {
    await api.close();
    store.close();
  }
});

test("V4 HTTP gateway accepts only bounded origin-scoped ticket and click bodies", async (t) => {
  const store = new EngineStore(":memory:", randomBytes(32));
  const state: ApiState = {
    snapshot: () => ({ status: "ok", serverTime: new Date().toISOString(),
      currentSlot: "1", round: null, multiplierBps: null }),
    vault: async () => ({ address: "vault", nextSeedCommitment: "0".repeat(64),
      activeRoundId: null, vaultLamports: "0", shareSupply: "0", slot: "1" }),
  };
  const calls: string[] = [];
  const v4: V4CashoutGateway = {
      capabilities: () => ({ version: 4 as const, enabled: true as const,
        programId: "program", genesisHash: "devnet-genesis",
        sponsor: "sponsor", programDataSha256: "ab".repeat(32),
        idlSha256: "cd".repeat(32) }),
      async offer(key, roundId, bytes) {
        calls.push(`offer:${key}:${roundId}:${bytes.toString()}`);
        if (key === "fail") {
          const error = new Error("private RPC credential");
          error.name = "https://secret/private-api-key";
          throw error;
        }
        return { nonce: "A".repeat(43), message: "[]",
          expiresAtMs: Date.now() + 20_000,
          round: "round", playBet: "bet", owner: "owner",
          delegate: "delegate", signedTransactionSha256: "ab".repeat(32) };
      },
      async click(key, nonce, signature) {
        calls.push(`click:${key}:${nonce}:${signature}`);
        if (key === "rejected") throw new Error("private sponsor journal path");
        if (key === "unknown") return { kind: "submission_unknown",
          cashoutKey: key, signature: "2".repeat(87) };
        return { kind: "submitted", cashoutKey: key,
          signature: "2".repeat(87) };
      },
      status(key) { return key === "unknown" ? { kind: "processing" } :
        { kind: "none" }; },
    };
  const placement: V4PlacementGateway = {
    capabilities: () => v4.capabilities(),
    async submit(input) {
      calls.push(`place:${input.owner}:${input.roundId}:${input.stake}:` +
        `${input.maxCashoutBps}:${Buffer.from(input.delegateSignedTransaction).toString()}`);
      if (input.stake === "1") throw new V4PlacementInputError("invalid stake");
      if (input.roundId === "13") throw new Error("private sponsor key path");
      return { kind: "submitted", intentKey: "intent", signature: "signature" };
    },
    status() { return { kind: "none" }; },
  };
  assert.throws(() => new EngineApi(store, state, ["http://localhost:3000"],
    null, null, null, { programId: "other-program", genesisHash: "devnet-genesis" },
    null, false, v4), /differs from the engine deployment/);
  assert.throws(() => new EngineApi(store, state, ["http://localhost:3000"],
    null, null, null, { programId: "program", genesisHash: "devnet-genesis" },
    null, false, v4, { ...placement,
      capabilities: () => ({ ...v4.capabilities(), sponsor: "other" }) }),
  /placement and cashout gateways differ/);
  assert.throws(() => new EngineApi(store, state, ["http://localhost:3000"],
    null, null, null, { programId: "program", genesisHash: "devnet-genesis" },
    null, false, null, placement), /placement and cashout gateways differ/);
  const api = new EngineApi(store, state, ["http://localhost:3000"],
    null, null, null, { programId: "program", genesisHash: "devnet-genesis" },
    null, false, v4, placement);
  await api.listen("127.0.0.1", 0);
  const base = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
  const ticket = { placementKey: "placed", roundId: "12",
    transactionBase64: Buffer.from("signed-by-delegate").toString("base64") };
  const post = (path: string, body: unknown, origin = "http://localhost:3000",
    contentType = "application/json") => fetch(`${base}${path}`, {
      method: "POST", headers: { Origin: origin, "Content-Type": contentType },
      body: JSON.stringify(body),
    });
  try {
    assert.deepEqual(await (await fetch(`${base}/api/play-v4/capabilities`)).json(),
      { version: 4, enabled: true, programId: "program",
        genesisHash: "devnet-genesis", sponsor: "sponsor",
        programDataSha256: "ab".repeat(32), idlSha256: "cd".repeat(32) });
    assert.deepEqual(await (await fetch(`${base}/api/play-v4/placement-capabilities`)).json(),
      v4.capabilities());
    const placementBody = { owner: "A".repeat(32), roundId: "12",
      stake: "10000000", maxCashoutBps: 20_000,
      transactionBase64: Buffer.from("delegate transaction").toString("base64") };
    assert.equal((await post("/api/play-v4/placement", placementBody,
      "https://evil.example")).status, 403);
    assert.equal((await fetch(`${base}/api/play-v4/placement`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify(placementBody),
    })).status, 403);
    assert.equal((await post("/api/play-v4/placement",
      { ...placementBody, referrer: "user supplied" })).status, 400);
    assert.equal((await post("/api/play-v4/placement",
      { ...placementBody, transactionBase64: "not-base64" })).status, 400);
    const placed = await post("/api/play-v4/placement", placementBody);
    assert.equal(placed.status, 202);
    assert.deepEqual(await placed.json(), { kind: "submitted",
      intentKey: "intent", signature: "signature" });
    assert.deepEqual(await (await fetch(`${base}/api/play-v4/placement-status?` +
      `owner=${placementBody.owner}&roundId=12`)).json(), { kind: "none" });
    const unresolved = await post("/api/play-v4/placement",
      { ...placementBody, roundId: "13" });
    assert.equal(unresolved.status, 409);
    assert.deepEqual(await unresolved.json(), { error:
      "V4 placement unresolved; check on-chain position before retrying",
      attempt: { kind: "none" } });
    assert.equal((await post("/api/play-v4/placement",
      { ...placementBody, stake: "1" })).status, 400);
    assert.equal((await post("/api/play-v4/cashout-ticket", ticket,
      "https://evil.example")).status, 403);
    assert.equal((await fetch(`${base}/api/play-v4/cashout-ticket`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify(ticket),
    })).status, 403);
    assert.equal((await post("/api/play-v4/cashout-ticket", ticket,
      "http://localhost:3000", "text/plain")).status, 415);
    assert.equal((await post("/api/play-v4/cashout-ticket",
      { ...ticket, extra: "x" })).status, 400);
    assert.equal((await post("/api/play-v4/cashout-ticket",
      { ...ticket, transactionBase64: "not-base64" })).status, 400);
    const offered = await post("/api/play-v4/cashout-ticket", ticket);
    assert.equal(offered.status, 200);
    assert.equal((await offered.json()).playBet, "bet");
    assert.deepEqual(calls, [
      `place:${placementBody.owner}:12:10000000:20000:delegate transaction`,
      `place:${placementBody.owner}:13:10000000:20000:delegate transaction`,
      `place:${placementBody.owner}:12:1:20000:delegate transaction`,
      "offer:placed:12:signed-by-delegate",
    ]);
    let safeLog = "";
    const stderr = t.mock.method(process.stderr, "write", (chunk: string) => {
      safeLog += String(chunk);
      return true;
    });
    const failed = await post("/api/play-v4/cashout-ticket",
      { ...ticket, placementKey: "fail" });
    stderr.mock.restore();
    assert.equal(failed.status, 503);
    assert.equal(JSON.stringify(await failed.json()).includes("credential"), false);
    assert.match(safeLog, /V4 cashout ticket: unknown/);
    assert.ok(!safeLog.includes("private-api-key"));
    const clicked = await post("/api/play-v4/cashout-click", {
      placementKey: "placed", nonce: "A".repeat(43),
      delegateSignatureBase64url: "B".repeat(86),
    });
    assert.equal(clicked.status, 202);
    assert.equal((await clicked.json()).kind, "submitted");
    assert.deepEqual(await (await fetch(`${base}/api/play-v4/cashout-status?placementKey=placed`)).json(),
      { kind: "none" });
    const browser = createV4CashoutTicketHttpApi(base,
      ((input: RequestInfo | URL, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        headers.set("Origin", "http://localhost:3000");
        return fetch(input, { ...init, headers });
      }) as typeof fetch);
    const clickProof = { nonce: "A".repeat(43),
      delegateSignatureBase64url: "B".repeat(86) };
    assert.deepEqual(await browser.click({ placementKey: "placed", ...clickProof }),
      { kind: "submitted", cashoutKey: "placed",
        signature: "2".repeat(87) });
    await assert.rejects(browser.click({ placementKey: "unknown", ...clickProof }),
      /acknowledgement is uncertain/);
    await assert.rejects(browser.click({ placementKey: "rejected", ...clickProof }),
      /engine request was unavailable/);
    assert.deepEqual(await browser.status("unknown"), { kind: "processing" });
  } finally {
    await api.close();
    store.close();
  }
});

test("V4 admission diagnostics cannot leak provider fields or change unresolved HTTP results", async (t) => {
  const store = new EngineStore(":memory:", randomBytes(32));
  const state: ApiState = {
    snapshot: () => ({ status: "ok", serverTime: new Date().toISOString(),
      currentSlot: "1", round: null, multiplierBps: null }),
    vault: async () => ({ address: "vault", nextSeedCommitment: "0".repeat(64),
      activeRoundId: null, vaultLamports: "0", shareSupply: "0", slot: "1" }),
  };
  const capabilities = () => ({ version: 4 as const, enabled: true as const,
    programId: "program", genesisHash: "devnet-genesis", sponsor: "sponsor",
    programDataSha256: "ab".repeat(32), idlSha256: "cd".repeat(32) });
  let providerError: Error = new Error("provider unavailable");
  const cashout: V4CashoutGateway = { capabilities,
    async offer() { throw providerError; }, async click() { throw new Error("unused"); },
    status: () => ({ kind: "processing" }) };
  const placement: V4PlacementGateway = { capabilities,
    async submit() { throw providerError; }, status: () => ({ kind: "processing" }) };
  const api = new EngineApi(store, state, ["http://localhost:3000"], null,
    null, null, { programId: "program", genesisHash: "devnet-genesis" },
    null, false, cashout, placement, placement);
  await api.listen("127.0.0.1", 0);
  const base = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
  try {
    for (const route of ["placement", "unbound-placement", "cashout-ticket"] as const) {
      for (const kind of ["raw-prefix", "object-name", "getter-name", "getter-message",
        "getter-stack", "log-failure", "known-cutoff"] as const) {
        providerError = new Error("provider unavailable");
        let stackReads = 0;
        if (kind === "raw-prefix") providerError.message = route === "cashout-ticket"
          ? "V4 cashout quote: PRIVATE_TEST_SECRET"
          : "V4 unbound dual-RPC quote: PRIVATE_TEST_SECRET";
        if (kind === "object-name") {
          let coercions = 0;
          Object.defineProperty(providerError, "name", { value: {
            toString: () => ++coercions === 1 ? "Error" : "PRIVATE_TEST_SECRET",
            toJSON: () => "PRIVATE_TEST_SECRET",
          } });
        }
        if (kind === "getter-name" || kind === "getter-message") {
          Object.defineProperty(providerError, kind === "getter-name" ? "name" : "message", {
            get() { throw new Error("PRIVATE_TEST_SECRET"); },
          });
        }
        if (kind === "getter-stack") Object.defineProperty(providerError, "stack", {
          get() { stackReads++; throw new Error("PRIVATE_TEST_SECRET"); },
        });
        if (kind === "known-cutoff") providerError.message = route === "cashout-ticket"
          ? "V4 cashout quote: cashout cutoff advanced during signed blockhash validity"
          : "V4 unbound dual-RPC quote: wager or blockhash cutoff advanced during the finalized floor proof";
        let output = "";
        const log = t.mock.method(process.stderr, "write", (chunk: string) => {
          if (kind === "log-failure") throw new Error("PRIVATE_TEST_SECRET");
          output += String(chunk); return true;
        });
        try {
          const response = await fetch(`${base}/api/play-v4/${route}`, {
            method: "POST", headers: { Origin: "http://localhost:3000", "Content-Type": "application/json" },
            body: JSON.stringify(route === "cashout-ticket"
              ? { placementKey: "pending", roundId: "12", transactionBase64: "AQ==" }
              : { owner: "A".repeat(32), roundId: "12", stake: "10000000",
                maxCashoutBps: 20000, transactionBase64: "AQ==" }),
          });
          assert.equal(response.status, route === "cashout-ticket" ? 503 : 409, `${route}: ${kind}`);
          assert.deepEqual(await response.json(), route === "cashout-ticket"
            ? { error: "V4 cashout ticket preparation unavailable" }
            : { error: "V4 placement unresolved; check on-chain position before retrying",
              attempt: { kind: "processing" } }, `${route}: ${kind}`);
          assert.equal(stackReads, 0, "stacks are never inspected");
          assert.ok(!output.includes("PRIVATE_TEST_SECRET"), `${route}: ${kind}`);
          if (kind === "object-name" || kind === "getter-name") assert.match(output, /unknown/);
          if (kind === "known-cutoff") assert.match(output, /cutoff advanced/);
        } finally { log.mock.restore(); }
      }
    }
  } finally { await api.close(); store.close(); }
});

test("only open WebSockets count as viewers and the first viewer wakes the scheduler", async () => {
  const store = new EngineStore(":memory:", randomBytes(32));
  const state: ApiState = {
    snapshot: () => ({ status: "ok", serverTime: new Date().toISOString(), currentSlot: "1", round: null, multiplierBps: null }),
    vault: async () => ({ address: "vault-pda", nextSeedCommitment: "0".repeat(64), activeRoundId: null,
      vaultLamports: "0", shareSupply: "0", slot: "1" }),
  };
  const api = new EngineApi(store, state, ["http://localhost:3000"]);
  const sockets: WebSocket[] = [];
  const wakeCounts: number[] = [];
  api.setFirstViewerHandler(() => wakeCounts.push(api.viewerCount()));
  await api.listen("127.0.0.1", 0);
  const port = (api.address() as AddressInfo).port;
  const connect = async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { Origin: "http://localhost:3000" } });
    sockets.push(ws);
    await once(ws, "message");
    return ws;
  };
  try {
    assert.equal(api.viewerCount(), 0);
    const first = await connect();
    assert.equal(api.viewerCount(), 1);
    assert.deepEqual(wakeCounts, [1]);
    const second = await connect();
    assert.equal(api.viewerCount(), 2);
    assert.deepEqual(wakeCounts, [1], "additional viewers do not trigger another wake");
    const closed = [once(first, "close"), once(second, "close")];
    first.close();
    second.close();
    await Promise.all(closed);
    assert.equal(api.viewerCount(), 0);
    await connect();
    assert.deepEqual(wakeCounts, [1, 1], "a new first viewer wakes the scheduler again");
  } finally {
    for (const ws of sockets) ws.terminate();
    await api.close();
    store.close();
  }
});

test("bankroll rate limits return a fixed unavailable response without leaking RPC details", async () => {
  const store = new EngineStore(":memory:", randomBytes(32));
  const state: ApiState = {
    snapshot: () => ({ status: "ok", serverTime: new Date().toISOString(), currentSlot: "1", round: null, multiplierBps: null }),
    vault: async () => ({ address: "vault-pda", nextSeedCommitment: "0".repeat(64), activeRoundId: null,
      vaultLamports: "0", shareSupply: "0", slot: "1" }),
  };
  const api = new EngineApi(store, state, ["http://localhost:3000"], {
    snapshot: async () => { throw new BankrollRpcRateLimitedError(); },
  });
  await api.listen("127.0.0.1", 0);
  try {
    const port = (api.address() as AddressInfo).port;
    const response = await fetch(`http://127.0.0.1:${port}/api/bankroll`);
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), {
      error: "Solana RPC rate-limited bankroll verification; retry when its quota recovers",
    });
  } finally {
    await api.close();
    store.close();
  }
});
