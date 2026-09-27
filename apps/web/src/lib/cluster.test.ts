import assert from "node:assert/strict";
import test from "node:test";
import { assertTransactionCluster, DEVNET_GENESIS_HASH, LOCAL_FIXTURE_PROGRAM_ID, MAINNET_GENESIS_HASH } from "./cluster.ts";

const independentProgram = "11111111111111111111111111111111";

test("public genesis constants match full Solana cluster identifiers", () => {
  assert.equal(MAINNET_GENESIS_HASH, "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d");
  assert.equal(DEVNET_GENESIS_HASH, "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG");
});

test("mainnet RPC cannot be disguised with a devnet label", () => {
  assert.throws(() => assertTransactionCluster(MAINNET_GENESIS_HASH, "devnet", false, independentProgram));
  assert.throws(() => assertTransactionCluster(MAINNET_GENESIS_HASH, "mainnet-beta", false, independentProgram));
  assert.doesNotThrow(() => assertTransactionCluster(MAINNET_GENESIS_HASH, "mainnet-beta", true, independentProgram));
});

test("devnet and local validators require matching labels", () => {
  assert.doesNotThrow(() => assertTransactionCluster(DEVNET_GENESIS_HASH, "devnet", false, independentProgram));
  assert.throws(() => assertTransactionCluster(DEVNET_GENESIS_HASH, "localnet", false, independentProgram));
  assert.throws(() => assertTransactionCluster("local-test-genesis", "devnet", false, independentProgram));
  assert.doesNotThrow(() => assertTransactionCluster("local-test-genesis", "localnet", false, independentProgram));
});

test("tracked fixture program only transacts on a local validator", () => {
  assert.throws(() => assertTransactionCluster(DEVNET_GENESIS_HASH, "devnet", false, LOCAL_FIXTURE_PROGRAM_ID));
  assert.throws(() => assertTransactionCluster(MAINNET_GENESIS_HASH, "mainnet-beta", true, LOCAL_FIXTURE_PROGRAM_ID));
  assert.throws(() => assertTransactionCluster(DEVNET_GENESIS_HASH, "localnet", false, LOCAL_FIXTURE_PROGRAM_ID));
  assert.doesNotThrow(() => assertTransactionCluster("local-test-genesis", "localnet", false, LOCAL_FIXTURE_PROGRAM_ID));
});
