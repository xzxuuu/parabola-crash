import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { type AccountInfo, type Connection, PublicKey } from "@solana/web3.js";
import { DEVNET_GENESIS_HASH, DEVNET_PROGRAM_ID } from "../src/cluster.ts";
import { REVIEW_CANDIDATE_V4_IDL_SHA256,
  verifySourceOnlyV4DeploymentPair }
  from "../src/referral-v4-deployment-gate.ts";

const bundle = new URL("../../../review-candidates/v4-devnet-2026-09-27/",
  import.meta.url);
const idlBytes = readFileSync(new URL("crash_bankroll.devnet.json", bundle));
const elf = readFileSync(new URL("crash_bankroll.so", bundle));
const loader = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
const programId = new PublicKey(DEVNET_PROGRAM_ID);
const dataAddress = PublicKey.findProgramAddressSync([programId.toBuffer()], loader)[0];
const hash = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");

function account(data: Buffer, executable: boolean): AccountInfo<Buffer> {
  return { data, owner: loader, executable, lamports: 1, rentEpoch: 0 };
}

function fixture(endpoint: string) {
  const programBytes = Buffer.alloc(36);
  programBytes.writeUInt32LE(2, 0);
  dataAddress.toBuffer().copy(programBytes, 4);
  const dataBytes = Buffer.concat([Buffer.alloc(45), elf, Buffer.alloc(16)]);
  dataBytes.writeUInt32LE(3, 0);
  dataBytes.writeBigUInt64LE(123n, 4);
  dataBytes[12] = 1;
  const program = account(programBytes, true);
  const data = account(dataBytes, false);
  const calls: string[] = [];
  let genesis = DEVNET_GENESIS_HASH;
  const rpc = {
    rpcEndpoint: endpoint,
    async getGenesisHash() { calls.push("genesis"); return genesis; },
    async getAccountInfo(address: PublicKey, commitment?: string) {
      calls.push(`${address.toBase58()}:${commitment}`);
      if (address.equals(programId)) return program;
      if (address.equals(dataAddress)) return data;
      return null;
    },
  } as unknown as Pick<Connection,
    "rpcEndpoint" | "getGenesisHash" | "getAccountInfo">;
  return { rpc, data, calls, setGenesis: (value: string) => { genesis = value; } };
}

function pair() {
  const primary = fixture("https://one.example/rpc");
  const audit = fixture("https://two.example/rpc");
  return { primary, audit, providers: [primary.rpc, audit.rpc] as const,
    programDataSha256: hash(primary.data.data) };
}

test("V4 deployment preflight requires independent HTTPS and exact candidate IDL before RPC reads", async () => {
  const f = pair();
  assert.equal(hash(idlBytes), REVIEW_CANDIDATE_V4_IDL_SHA256);
  await assert.rejects(verifySourceOnlyV4DeploymentPair({
    providers: [f.primary.rpc, f.primary.rpc],
    programDataSha256: f.programDataSha256, idlBytes,
  }), /two distinct/);
  await assert.rejects(verifySourceOnlyV4DeploymentPair({
    providers: [f.primary.rpc, fixture("https://one.example/other").rpc],
    programDataSha256: f.programDataSha256, idlBytes,
  }), /independent endpoint/);
  await assert.rejects(verifySourceOnlyV4DeploymentPair({
    providers: [fixture("http://one.example/rpc").rpc, f.audit.rpc],
    programDataSha256: f.programDataSha256, idlBytes,
  }), /HTTPS/);
  await assert.rejects(verifySourceOnlyV4DeploymentPair({
    providers: f.providers, programDataSha256: f.programDataSha256,
    idlBytes: Uint8Array.from([...idlBytes, 32]),
  }), /candidate IDL pin/);
  assert.deepEqual(f.primary.calls, []);
  assert.deepEqual(f.audit.calls, []);
});

test("V4 deployment preflight accepts the exact staged executable on both finalized providers", async () => {
  const f = pair();
  const result = await verifySourceOnlyV4DeploymentPair({
    providers: f.providers, programDataSha256: f.programDataSha256, idlBytes,
  });
  assert.deepEqual(result, { programId: DEVNET_PROGRAM_ID,
    genesisHash: DEVNET_GENESIS_HASH,
    programDataSha256: f.programDataSha256,
    idlSha256: REVIEW_CANDIDATE_V4_IDL_SHA256, deploymentSlot: 123 });
  for (const rpc of [f.primary, f.audit]) {
    assert.deepEqual(rpc.calls, ["genesis", `${DEVNET_PROGRAM_ID}:finalized`,
      `${dataAddress.toBase58()}:finalized`]);
  }
});

test("V4 deployment preflight rejects wrong genesis and divergent finalized code", async () => {
  const wrongGenesis = pair();
  wrongGenesis.audit.setGenesis("wrong-genesis");
  await assert.rejects(verifySourceOnlyV4DeploymentPair({
    providers: wrongGenesis.providers,
    programDataSha256: wrongGenesis.programDataSha256, idlBytes,
  }), /canonical Devnet/);
  assert.equal(wrongGenesis.primary.calls.length, 1,
    "wrong genesis must stop before ProgramData reads");

  const changed = pair();
  changed.audit.data.data[changed.audit.data.data.length - 1] = 1;
  await assert.rejects(verifySourceOnlyV4DeploymentPair({
    providers: changed.providers, programDataSha256: changed.programDataSha256,
    idlBytes,
  }), /ProgramData SHA-256 does not match/);

  const wrongElf = pair();
  wrongElf.primary.data.data[45] ^= 1;
  wrongElf.audit.data.data[45] ^= 1;
  await assert.rejects(verifySourceOnlyV4DeploymentPair({
    providers: wrongElf.providers,
    programDataSha256: hash(wrongElf.primary.data.data), idlBytes,
  }), /same staged executable/);
});
