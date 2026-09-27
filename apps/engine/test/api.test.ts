import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { WebSocket } from "ws";
import { EngineApi, type ApiState } from "../src/api.ts";
import { BankrollRpcRateLimitedError } from "../src/bankroll.ts";
import { EngineStore } from "../src/store.ts";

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
