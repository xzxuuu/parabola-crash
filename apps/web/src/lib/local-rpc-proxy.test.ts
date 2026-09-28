import assert from "node:assert/strict";
import { test } from "node:test";
import {
  loadUpstreamUrl, MAX_RPC_REQUEST_BYTES, readLimitedText, RpcProxyError,
  sanitizeRpcResponse, validateLocalRequest, validateRpcRequest,
} from "./local-rpc-proxy.ts";

const programId = "9gVRGtjJ6kcP7d86Xy9ZdfCNqnKyz79PEANBmbqZogcB";
const owner = "11111111111111111111111111111111";

function invalid(action: () => unknown, status: number) {
  assert.throws(action, (error: unknown) => error instanceof RpcProxyError && error.status === status);
}

test("accepts app reads but rejects batches and unrelated methods", () => {
  assert.equal(validateRpcRequest({ jsonrpc: "2.0", id: "1", method: "getSlot", params: ["processed"] }, programId).method, "getSlot");
  invalid(() => validateRpcRequest([{ jsonrpc: "2.0", id: 1, method: "getSlot" }], programId), 400);
  invalid(() => validateRpcRequest({ jsonrpc: "2.0", id: 1, method: "requestAirdrop", params: [owner, 1] }, programId), 400);
});

test("program scans require this program, known account size, and owner filter", () => {
  const filters = [{ dataSize: 122 }, { memcmp: { offset: 40, bytes: owner } }];
  const request = { jsonrpc: "2.0", id: 1, method: "getProgramAccounts", params: [programId, { filters }] };
  assert.equal(validateRpcRequest(request, programId).method, "getProgramAccounts");
  assert.equal(validateRpcRequest({ ...request, params: [programId,
    { filters: [{ dataSize: 298 }, filters[1],
      { memcmp: { offset: 296, bytes: "1" } }] }] }, programId).method,
  "getProgramAccounts");
  const v4Awards = { commitment: "finalized", withContext: true,
    filters: [{ dataSize: 202 }, { memcmp: { offset: 104, bytes: owner } }] };
  assert.equal(validateRpcRequest({ ...request, params: [programId, v4Awards] },
    programId).method, "getProgramAccounts");
  invalid(() => validateRpcRequest({ ...request, params: [programId,
    { ...v4Awards, withContext: false }] }, programId), 400);
  invalid(() => validateRpcRequest({ ...request, params: [programId,
    { ...v4Awards, filters: [{ dataSize: 202 }, filters[1]] }] },
  programId), 400);
  invalid(() => validateRpcRequest({ ...request, params: [owner, { filters }] }, programId), 400);
  invalid(() => validateRpcRequest({ ...request, params: [programId, { filters: [{ dataSize: 122 }] }] }, programId), 400);
  invalid(() => validateRpcRequest({ ...request, params: [programId, { filters: [{ dataSize: 5000 }, filters[1]] }] }, programId), 400);
});

test("signed transaction requests cannot skip preflight or exceed wire size", () => {
  const request = { jsonrpc: "2.0", id: 1, method: "sendTransaction", params: ["AQID", { encoding: "base64", skipPreflight: false }] };
  assert.equal(validateRpcRequest(request, programId).method, "sendTransaction");
  invalid(() => validateRpcRequest({ ...request, params: ["AQID", { skipPreflight: true }] }, programId), 400);
  invalid(() => validateRpcRequest({ ...request, params: ["A".repeat(2501)] }, programId), 400);
});

test("only same-origin local JSON requests can use the proxy", () => {
  const local = new Request("http://localhost:3000/api/solana-rpc", {
    method: "POST", headers: { host: "localhost:3000", origin: "http://localhost:3000", "content-type": "application/json" },
  });
  assert.doesNotThrow(() => validateLocalRequest(local));
  invalid(() => validateLocalRequest(new Request("http://localhost:3000/api/solana-rpc", {
    method: "POST", headers: { host: "localhost:3000", origin: "http://evil.example", "content-type": "application/json" },
  })), 403);
  invalid(() => validateLocalRequest(new Request("http://localhost:3000/api/solana-rpc", {
    method: "POST", headers: { host: "localhost:3000", "content-type": "application/json" },
  })), 403);
  invalid(() => validateLocalRequest(new Request("https://demo.example/api/solana-rpc", {
    method: "POST", headers: { host: "demo.example", "content-type": "application/json" },
  })), 403);
});

test("body streaming enforces the size even without Content-Length", async () => {
  const stream = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new Uint8Array(MAX_RPC_REQUEST_BYTES + 1)); controller.close(); } });
  await assert.rejects(readLimitedText(stream, MAX_RPC_REQUEST_BYTES), (error: unknown) => error instanceof RpcProxyError && error.status === 413);
});

test("Devnet override cannot target a local or mainnet upstream", async () => {
  const before = process.env.SOLANA_RPC_URL;
  try {
    process.env.SOLANA_RPC_URL = "http://127.0.0.1:8899";
    await assert.rejects(loadUpstreamUrl("devnet"));
    process.env.SOLANA_RPC_URL = "https://api.mainnet-beta.solana.com";
    await assert.rejects(loadUpstreamUrl("devnet"));
    process.env.SOLANA_RPC_URL = "https://devnet.helius-rpc.com/?api-key=testsecret123";
    assert.equal((await loadUpstreamUrl("devnet")).hostname, "devnet.helius-rpc.com");
    process.env.SOLANA_RPC_URL = "https://devnet.helius-rpc.com/other?api-key=testsecret123";
    await assert.rejects(loadUpstreamUrl("devnet"));
    process.env.SOLANA_RPC_URL = "https://devnet.helius-rpc.com/?api-key=testsecret123&extra=1";
    await assert.rejects(loadUpstreamUrl("devnet"));
    process.env.SOLANA_RPC_URL = "https://api.devnet.solana.com/?api-key=testsecret123";
    await assert.rejects(loadUpstreamUrl("devnet"));
  } finally {
    if (before === undefined) delete process.env.SOLANA_RPC_URL;
    else process.env.SOLANA_RPC_URL = before;
  }
});

test("reflected upstream secrets are removed while RPC error data survives", () => {
  const upstream = new URL("https://devnet.helius-rpc.com/?api-key=test%2Bsecret123");
  const request = validateRpcRequest({ jsonrpc: "2.0", id: 7, method: "sendTransaction", params: ["AQID", { encoding: "base64" }] }, programId);
  const value = sanitizeRpcResponse({ jsonrpc: "2.0", id: 7, error: {
    code: -32002, message: `preflight at ${upstream.href}`,
    data: { logs: ["Program failed", "test+secret123", "test%2Bsecret123"] },
  } }, request, upstream);
  assert.equal(JSON.stringify(value).includes("test+secret123"), false);
  assert.equal(JSON.stringify(value).includes("test%2Bsecret123"), false);
  assert.deepEqual((value.error as { data: { logs: string[] } }).data.logs[0], "Program failed");
});
