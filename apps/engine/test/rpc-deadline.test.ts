import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { Connection } from "@solana/web3.js";
import { boundedRpcFetchMiddleware } from "../src/solana.ts";

test("a stalled Solana HTTP RPC aborts and releases its caller", async () => {
  const server = createServer(() => { /* intentionally never answer */ });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  const connection = new Connection(`http://127.0.0.1:${port}`, {
    commitment: "confirmed", disableRetryOnRateLimit: true,
    fetchMiddleware: boundedRpcFetchMiddleware(100),
  });
  const started = performance.now();
  try {
    await assert.rejects(connection.getGenesisHash());
    assert.ok(performance.now() - started < 2_000, "RPC operation should not hold a poll lock indefinitely");
    assert.throws(() => boundedRpcFetchMiddleware(0), /invalid RPC HTTP timeout/);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
