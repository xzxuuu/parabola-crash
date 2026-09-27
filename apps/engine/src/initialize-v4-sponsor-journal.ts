/** One-time source-only bootstrap. Use a newly generated, unfunded sponsor
 * key. The reviewed V4 deployment and two independent archival providers
 * must pass before the first sponsor journal is published. */
import { resolve } from "node:path";
import { Connection } from "@solana/web3.js";
import { boundedRpcFetchMiddleware } from "./solana.ts";
import { initializeSourceOnlyV4SponsorJournal }
  from "./referral-v4-sponsor-bootstrap.ts";
import { loadV4EngineConfig } from "./v4-engine-config.ts";

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}
function connection(url: string): Connection {
  return new Connection(url, { commitment: "finalized",
    disableRetryOnRateLimit: true,
    fetchMiddleware: boundedRpcFetchMiddleware() });
}
function diagnostic(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return raw.replace(/https?:\/\/[^\s"']+/g, "[RPC endpoint]");
}

async function main(): Promise<void> {
  if (process.argv.length !== 2) throw new Error("bootstrap takes no arguments");
  const config = loadV4EngineConfig(resolve(required("ENGINE_V4_CONFIG_PATH")));
  const primary = connection(required("ENGINE_RPC_URL"));
  const audit = connection(required("ENGINE_V4_AUDIT_RPC_URL"));
  const result = await initializeSourceOnlyV4SponsorJournal({ ...config,
    providers: [primary, audit], archivalProviders: [primary, audit] });
  process.stdout.write(JSON.stringify({ event: "v4_sponsor_journal_initialized",
    sponsor: result.sponsor }) + "\n");
}

main().catch((error) => {
  process.stderr.write(`V4 sponsor bootstrap failed: ${diagnostic(error)}\n`);
  process.exitCode = 1;
});
