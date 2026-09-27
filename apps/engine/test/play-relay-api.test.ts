import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { EngineApi, type ApiState } from "../src/api.ts";
import type { PlayRelay } from "../src/play-relay.ts";
import { EngineStore } from "../src/store.ts";

test("play HTTP contract exposes capability, fresh blockhash, and strict submit body", async () => {
  const store = new EngineStore(":memory:", randomBytes(32));
  const state: ApiState = {
    snapshot: () => ({ status: "ok", serverTime: new Date().toISOString(), currentSlot: "100", round: null, multiplierBps: null }),
    vault: async () => ({ address: "vault", nextSeedCommitment: "", activeRoundId: null,
      vaultLamports: "0", shareSupply: "0", slot: "100" }),
  };
  let submitted: Record<string, unknown> | null = null;
  const relay = {
    capabilities: async () => ({ version: 2, enabled: true, programId: "program", genesisHash: "genesis", sponsor: "sponsor" }),
    blockhash: async () => ({ blockhash: "recent", lastValidBlockHeight: 300 }),
    submit: async (body: Record<string, unknown>) => {
      submitted = body;
      return { signature: "signed", lastValidBlockHeight: 300 };
    },
  } as unknown as PlayRelay;
  const api = new EngineApi(store, state, ["http://localhost:3000"], null, null, relay);
  await api.listen("127.0.0.1", 0);
  const root = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
  try {
    const capabilities = await fetch(`${root}/api/play/capabilities`);
    assert.equal(capabilities.status, 200);
    assert.equal((await capabilities.json()).enabled, true);
    const quote = await fetch(`${root}/api/play/blockhash`);
    assert.deepEqual(await quote.json(), { blockhash: "recent", lastValidBlockHeight: 300 });
    const body = { action: "cashout", owner: "owner", transactionBase64: "AA==", lastValidBlockHeight: 300 };
    const submit = await fetch(`${root}/api/play/submit`, {
      method: "POST", headers: { "Content-Type": "application/json", Origin: "http://localhost:3000" },
      body: JSON.stringify(body),
    });
    assert.equal(submit.status, 200);
    assert.deepEqual(await submit.json(), { signature: "signed", lastValidBlockHeight: 300 });
    assert.deepEqual(submitted, body);
    const extraField = await fetch(`${root}/api/play/submit`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...body, extra: true }),
    });
    assert.equal(extraField.status, 400);
    assert.deepEqual(await extraField.json(), { error: "invalid play request body" });
    assert.equal((await fetch(`${root}/api/play/capabilities`, {
      headers: { Origin: "https://not-allowed.example" },
    })).status, 403);
  } finally {
    await api.close();
    store.close();
  }
});
