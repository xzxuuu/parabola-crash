import assert from "node:assert/strict";
import test from "node:test";
import {
  DEVNET_GENESIS_HASH, DEVNET_PROGRAM_ID, LOCALNET_FIXTURE_PROGRAM_ID,
  MAINNET_GENESIS_HASH, TESTNET_GENESIS_HASH, verifiedEngineCluster,
} from "../src/cluster.ts";

const localnetHash = "GH7ome3EiwEr7tu9JuTh2dpYWBJK3z69Xm1ZE3MEE6JC";

test("engine startup pins the deployed Devnet program to the actual Devnet genesis", () => {
  assert.equal(verifiedEngineCluster("https://api.devnet.solana.com", DEVNET_PROGRAM_ID, DEVNET_GENESIS_HASH), "devnet");
  assert.equal(verifiedEngineCluster("http://127.0.0.1:8899", DEVNET_PROGRAM_ID, DEVNET_GENESIS_HASH), "devnet");
  assert.throws(() => verifiedEngineCluster("http://127.0.0.1:8899", DEVNET_PROGRAM_ID, MAINNET_GENESIS_HASH),
    /Mainnet or Testnet genesis/);
  assert.throws(() => verifiedEngineCluster("http://127.0.0.1:8899", DEVNET_PROGRAM_ID, TESTNET_GENESIS_HASH),
    /Mainnet or Testnet genesis/);
  assert.throws(() => verifiedEngineCluster("https://api.devnet.solana.com", DEVNET_PROGRAM_ID, localnetHash),
    /requires canonical Devnet genesis/);
});

test("localnet fixture only accepts an actual local cluster via loopback", () => {
  assert.equal(verifiedEngineCluster("http://localhost:8899", LOCALNET_FIXTURE_PROGRAM_ID, localnetHash), "localnet");
  assert.throws(() => verifiedEngineCluster("http://localhost:8899", LOCALNET_FIXTURE_PROGRAM_ID, DEVNET_GENESIS_HASH),
    /cannot use Devnet genesis/);
  assert.throws(() => verifiedEngineCluster("http://localhost:8899", LOCALNET_FIXTURE_PROGRAM_ID, MAINNET_GENESIS_HASH),
    /Mainnet or Testnet genesis/);
  assert.throws(() => verifiedEngineCluster("https://rpc.example", LOCALNET_FIXTURE_PROGRAM_ID, localnetHash),
    /requires a loopback RPC/);
  assert.throws(() => verifiedEngineCluster("https://api.devnet.solana.com", "11111111111111111111111111111111", DEVNET_GENESIS_HASH),
    /not an approved Devnet or localnet deployment/);
});
