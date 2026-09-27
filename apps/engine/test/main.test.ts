import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync,
  writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Keypair, PublicKey } from "@solana/web3.js";
import { DEVNET_GENESIS_HASH, DEVNET_PROGRAM_ID, LOCALNET_FIXTURE_PROGRAM_ID, MAINNET_GENESIS_HASH } from "../src/cluster.ts";
import { EngineStore } from "../src/store.ts";

const localnetHash = "GH7ome3EiwEr7tu9JuTh2dpYWBJK3z69Xm1ZE3MEE6JC";

async function runEngine(env: NodeJS.ProcessEnv): Promise<{ status: number | null; stderr: string }> {
  const child = spawn(process.execPath, ["--experimental-strip-types", fileURLToPath(new URL("../src/main.ts", import.meta.url))], {
    env, stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.resume();
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
  const timeout = setTimeout(() => child.kill("SIGKILL"), 10_000);
  try {
    const status = await new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", resolve);
    });
    return { status, stderr };
  } finally { clearTimeout(timeout); }
}

function genesisRpcServer(hash: string) {
  return createHttpServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += String(chunk);
    const id = (JSON.parse(body) as { id: unknown }).id;
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ jsonrpc: "2.0", id, result: hash }));
  });
}

test("failed startup releases the operator lease immediately", () => {
  const directory = mkdtempSync(join(tmpdir(), "crash-engine-startup-"));
  const databasePath = join(directory, "engine.sqlite");
  const key = randomBytes(32);
  try {
    const store = new EngineStore(databasePath, key);
    store.provisionChain(2);
    store.close();

    const child = spawnSync(process.execPath, ["--experimental-strip-types", fileURLToPath(new URL("../src/main.ts", import.meta.url))], {
      env: {
        ...process.env,
        ENGINE_DB_PATH: databasePath,
        ENGINE_SEED_KEY_HEX: key.toString("hex"),
        ENGINE_RPC_URL: "",
        ENGINE_OPERATOR_KEYPAIR: "",
      },
      encoding: "utf8",
      timeout: 10_000,
    });
    assert.equal(child.status, 1);
    assert.match(child.stderr, /ENGINE_RPC_URL is required/);

    const reopened = new EngineStore(databasePath, key);
    try {
      assert.doesNotThrow(() => reopened.acquireLease("operator", "next-process", 10_000));
    } finally {
      reopened.close();
    }
  } finally {
    key.fill(0);
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a failed HTTP bind releases the operator lease", async () => {
  const directory = mkdtempSync(join(tmpdir(), "crash-engine-bind-"));
  const databasePath = join(directory, "engine.sqlite");
  const operatorPath = join(directory, "operator.json");
  const key = randomBytes(32);
  const portGuard = createServer();
  const rpc = genesisRpcServer(localnetHash);
  try {
    const store = new EngineStore(databasePath, key);
    store.provisionChain(2);
    store.close();
    writeFileSync(operatorPath, JSON.stringify(Array.from(Keypair.generate().secretKey)));
    chmodSync(operatorPath, 0o600);
    await new Promise<void>((resolve, reject) => portGuard.listen(0, "127.0.0.1", (error?: Error) => error ? reject(error) : resolve()));
    await new Promise<void>((resolve) => rpc.listen(0, "127.0.0.1", resolve));
    const address = portGuard.address();
    const rpcAddress = rpc.address();
    assert.ok(address && typeof address !== "string");
    assert.ok(rpcAddress && typeof rpcAddress !== "string");

    const child = await runEngine({
        ...process.env,
        ENGINE_DB_PATH: databasePath,
        ENGINE_SEED_KEY_HEX: key.toString("hex"),
        ENGINE_RPC_URL: `http://127.0.0.1:${rpcAddress.port}`,
        ENGINE_PROGRAM_ID: LOCALNET_FIXTURE_PROGRAM_ID,
        ENGINE_REFERRALS_ENABLED: "0",
        ENGINE_OPERATOR_KEYPAIR: operatorPath,
        ENGINE_PORT: String(address.port),
    });
    assert.equal(child.status, 1);
    assert.match(child.stderr, /EADDRINUSE/);

    const reopened = new EngineStore(databasePath, key);
    try {
      assert.doesNotThrow(() => reopened.acquireLease("operator", "next-process", 10_000));
    } finally {
      reopened.close();
    }
  } finally {
    await new Promise<void>((resolve) => portGuard.close(() => resolve()));
    await new Promise<void>((resolve) => rpc.close(() => resolve()));
    key.fill(0);
    rmSync(directory, { recursive: true, force: true });
  }
});

test("startup rejects a Mainnet RPC hidden behind localhost and releases the lease", async () => {
  const directory = mkdtempSync(join(tmpdir(), "crash-engine-genesis-"));
  const databasePath = join(directory, "engine.sqlite");
  const operatorPath = join(directory, "operator.json");
  const key = randomBytes(32);
  const rpc = genesisRpcServer(MAINNET_GENESIS_HASH);
  try {
    const store = new EngineStore(databasePath, key);
    store.provisionChain(2);
    store.close();
    writeFileSync(operatorPath, JSON.stringify(Array.from(Keypair.generate().secretKey)));
    chmodSync(operatorPath, 0o600);
    await new Promise<void>((resolve) => rpc.listen(0, "127.0.0.1", resolve));
    const address = rpc.address();
    assert.ok(address && typeof address !== "string");
    const child = await runEngine({
      ...process.env,
      ENGINE_DB_PATH: databasePath,
      ENGINE_SEED_KEY_HEX: key.toString("hex"),
      ENGINE_RPC_URL: `http://127.0.0.1:${address.port}`,
      ENGINE_PROGRAM_ID: DEVNET_PROGRAM_ID,
      ENGINE_REFERRALS_ENABLED: "0",
      ENGINE_OPERATOR_KEYPAIR: operatorPath,
    });
    assert.equal(child.status, 1);
    assert.match(child.stderr, /Mainnet or Testnet genesis/);
    const reopened = new EngineStore(databasePath, key);
    try { assert.doesNotThrow(() => reopened.acquireLease("operator", "next-process", 10_000)); }
    finally { reopened.close(); }
  } finally {
    await new Promise<void>((resolve) => rpc.close(() => resolve()));
    key.fill(0);
    rmSync(directory, { recursive: true, force: true });
  }
});

test("canonical Devnet startup fails before listening when the engine ProgramData pin is absent", async () => {
  const directory = mkdtempSync(join(tmpdir(), "crash-engine-devnet-pin-"));
  const databasePath = join(directory, "engine.sqlite");
  const operatorPath = join(directory, "operator.json");
  const key = randomBytes(32);
  const rpc = genesisRpcServer(DEVNET_GENESIS_HASH);
  try {
    const store = new EngineStore(databasePath, key);
    store.provisionChain(2);
    store.close();
    writeFileSync(operatorPath, JSON.stringify(Array.from(Keypair.generate().secretKey)));
    chmodSync(operatorPath, 0o600);
    await new Promise<void>((resolve) => rpc.listen(0, "127.0.0.1", resolve));
    const address = rpc.address();
    assert.ok(address && typeof address !== "string");
    const child = await runEngine({
      ...process.env,
      ENGINE_DB_PATH: databasePath,
      ENGINE_SEED_KEY_HEX: key.toString("hex"),
      ENGINE_RPC_URL: `http://127.0.0.1:${address.port}`,
      ENGINE_PROGRAM_ID: DEVNET_PROGRAM_ID,
      ENGINE_OPERATOR_KEYPAIR: operatorPath,
      ENGINE_PLAY_RELAY_ENABLED: "0",
      ENGINE_PROGRAMDATA_SHA256: "",
    });
    assert.equal(child.status, 1);
    assert.match(child.stderr, /ENGINE_PROGRAMDATA_SHA256 is required on Devnet/);
    const reopened = new EngineStore(databasePath, key);
    try { assert.doesNotThrow(() => reopened.acquireLease("operator", "next-process", 10_000)); }
    finally { reopened.close(); }
  } finally {
    await new Promise<void>((resolve) => rpc.close(() => resolve()));
    key.fill(0);
    rmSync(directory, { recursive: true, force: true });
  }
});

const stagedV4Elf = new URL("../../../target/devnet/staging-v4-governance/crash_bankroll.so",
  import.meta.url);
test("staged V4 deployment cannot start the V2 engine or retain its operator lease", {
  skip: !existsSync(stagedV4Elf),
}, async () => {
  const directory = mkdtempSync(join(tmpdir(), "crash-engine-v4-startup-"));
  const databasePath = join(directory, "engine.sqlite");
  const operatorPath = join(directory, "operator.json");
  const seedKey = randomBytes(32);
  const elf = readFileSync(stagedV4Elf);
  const loader = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
  const program = new PublicKey(DEVNET_PROGRAM_ID);
  const [programDataAddress] = PublicKey.findProgramAddressSync([program.toBuffer()], loader);
  const programBytes = Buffer.alloc(36);
  programBytes.writeUInt32LE(2, 0);
  programDataAddress.toBuffer().copy(programBytes, 4);
  const header = Buffer.alloc(45);
  header.writeUInt32LE(3, 0);
  header.writeBigUInt64LE(500n, 4);
  const dataBytes = Buffer.concat([header, elf, Buffer.alloc(32)]);
  const programDataHash = createHash("sha256").update(dataBytes).digest("hex");
  const account = (data: Buffer, executable: boolean) => ({
    data: [data.toString("base64"), "base64"], executable, lamports: 10_000_000,
    owner: loader.toBase58(), rentEpoch: 0,
  });
  const rpc = createHttpServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += String(chunk);
    const call = JSON.parse(body) as { id: unknown; method: string; params?: string[] };
    const result = call.method === "getGenesisHash" ? DEVNET_GENESIS_HASH :
      call.method === "getAccountInfo" ? {
        context: { slot: 501 }, value: call.params?.[0] === program.toBase58()
          ? account(programBytes, true) : call.params?.[0] === programDataAddress.toBase58()
            ? account(dataBytes, false) : null,
      } : null;
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ jsonrpc: "2.0", id: call.id, result }));
  });
  try {
    const store = new EngineStore(databasePath, seedKey);
    store.provisionChain(2);
    store.close();
    writeFileSync(operatorPath, JSON.stringify([...Keypair.generate().secretKey]),
      { mode: 0o600 });
    chmodSync(operatorPath, 0o600);
    await new Promise<void>((resolve) => rpc.listen(0, "127.0.0.1", resolve));
    const address = rpc.address();
    assert.ok(address && typeof address !== "string");
    const child = await runEngine({ ...process.env,
      ENGINE_DB_PATH: databasePath,
      ENGINE_SEED_KEY_HEX: seedKey.toString("hex"),
      ENGINE_RPC_URL: `http://127.0.0.1:${address.port}`,
      ENGINE_PROGRAM_ID: DEVNET_PROGRAM_ID,
      ENGINE_PROGRAMDATA_SHA256: programDataHash,
      ENGINE_OPERATOR_KEYPAIR: operatorPath,
      ENGINE_REFERRALS_ENABLED: "0", ENGINE_PLAY_RELAY_ENABLED: "0",
    });
    assert.equal(child.status, 1);
    assert.match(child.stderr, /staged V4 candidate requires the coordinated V4 engine and IDL rollout/);
    const reopened = new EngineStore(databasePath, seedKey);
    try { assert.doesNotThrow(() => reopened.acquireLease("operator", "next-process", 10_000)); }
    finally { reopened.close(); }
  } finally {
    await new Promise<void>((resolve) => rpc.close(() => resolve()));
    seedKey.fill(0);
    rmSync(directory, { recursive: true, force: true });
  }
});
