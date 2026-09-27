import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { Keypair, PublicKey } from "@solana/web3.js";
import test from "node:test";
import { LOCALNET_FIXTURE_PROGRAM_ID } from "../src/cluster.ts";
import { campaignIdHash } from "../src/referral-campaign.ts";

const run = promisify(execFile);

test("operator CLI creates a disabled, unfunded volume campaign and cannot enable incomplete rewards", async () => {
  const genesis = Keypair.generate().publicKey.toBase58();
  const methods: string[] = [];
  const server = createServer(async (request, response) => {
    const body: Uint8Array[] = [];
    for await (const chunk of request) body.push(chunk);
    const input = JSON.parse(Buffer.concat(body).toString("utf8"));
    methods.push(input.method);
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ jsonrpc: "2.0", id: input.id, result: genesis }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  const directory = mkdtempSync(join(tmpdir(), "parabola-referral-cli-"));
  const env = {
    ...process.env,
    ENGINE_RPC_URL: `http://127.0.0.1:${port}`,
    ENGINE_PROGRAM_ID: LOCALNET_FIXTURE_PROGRAM_ID,
    ENGINE_DB_PATH: join(directory, "engine.sqlite"),
    ENGINE_SEED_KEY_HEX: randomBytes(32).toString("hex"),
  };
  const script = fileURLToPath(new URL("../scripts/referral-campaign.ts", import.meta.url));
  const [treasury] = PublicKey.findProgramAddressSync(
    [Buffer.from("referral_escrow"), campaignIdHash("local-volume")],
    new PublicKey(LOCALNET_FIXTURE_PROGRAM_ID));
  const funder = Keypair.generate().publicKey.toBase58();
  try {
    const created = await run(process.execPath, ["--experimental-strip-types", script,
      "create", "local-volume", treasury.toBase58(), funder, "101", "20", "1", "2000", "1000000", "1000", "1000000", "2000000"], { env });
    const creation = JSON.parse(created.stdout);
    assert.equal(creation.enabled, false);
    assert.equal(creation.fundedLamports, "0");
    assert.equal(creation.policy.promotionTreasuryAddress, treasury.toBase58());
    const status = await run(process.execPath, ["--experimental-strip-types", script,
      "status", "local-volume"], { env });
    const report = JSON.parse(status.stdout);
    assert.equal(report.enabled, false);
    assert.equal(report.policy.volumeCommissionBps, 1);
    assert.equal(report.budget.availableLamports, "0");
    await assert.rejects(run(process.execPath, ["--experimental-strip-types", script,
      "enable", "local-volume"], { env }), /localnet V3 referral proofs require explicit localnet enablement/);
    assert.deepEqual(methods, ["getGenesisHash", "getGenesisHash", "getGenesisHash"],
      "the CLI must not request a transfer, blockhash, or sendTransaction");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(directory, { recursive: true, force: true });
  }
});
