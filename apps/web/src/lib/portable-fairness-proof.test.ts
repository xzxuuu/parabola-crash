import assert from "node:assert/strict";
import test from "node:test";
import { portableFairnessProofJson } from "./portable-fairness-proof.ts";

test("portable round proof retains exact account bytes and labels the RPC trust boundary", () => {
  const bytes = Uint8Array.from([0, 1, 127, 128, 255]);
  const payload = JSON.parse(portableFairnessProofJson({
    kind: "round", networkHint: "devnet", genesisHash: "reported-genesis",
    programId: "program", accounts: [{ role: "round", address: "round",
      owner: "program", data: bytes, contextSlot: 123 }],
    inputs: { roundId: "42", crashBps: 24648 },
    check: { ok: true, computedCrashBps: 24648 },
  }));
  assert.equal(payload.format, "parabola-crash-proof-v1");
  assert.deepEqual(payload.source, { rpc: "site-configured-proxy",
    commitment: "finalized", networkHint: "devnet",
    reportedGenesisHash: "reported-genesis" });
  assert.deepEqual(Buffer.from(payload.accounts[0].dataBase64, "base64"), Buffer.from(bytes));
  assert.equal(payload.accounts[0].contextSlot, 123);
  assert.equal(payload.inputs.roundId, "42");
  assert.equal(payload.check.computedCrashBps, 24648);
  assert.equal("rpcUrl" in payload.source, false);
});

test("portable bet proof requires both account snapshots and rejects invalid context", () => {
  const account = (role: "bet" | "round", contextSlot: number) => ({
    role, address: role, owner: "program", data: Uint8Array.from([1, 2]), contextSlot,
  });
  assert.throws(() => portableFairnessProofJson({ kind: "bet", networkHint: "devnet",
    genesisHash: null, programId: "program", accounts: [account("bet", 10)],
    inputs: {}, check: {} }), /incomplete/);
  assert.throws(() => portableFairnessProofJson({ kind: "bet", networkHint: "devnet",
    genesisHash: null, programId: "program", accounts: [account("bet", 10), account("round", -1)],
    inputs: {}, check: {} }), /incomplete/);
});
