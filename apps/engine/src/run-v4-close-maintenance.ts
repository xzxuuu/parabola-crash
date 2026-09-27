/** Source-only one-shot maintenance command. Stop the V4 candidate engine
 * before running so the sponsor journal lock is held by exactly one process.
 * The exact deployed V4 ProgramData and IDL must pass startup review first. */
import { resolve } from "node:path";
import { Connection } from "@solana/web3.js";
import { boundedRpcFetchMiddleware } from "./solana.ts";
import { createSourceOnlyV4SponsorRuntime }
  from "./referral-v4-runtime.ts";
import { assertExistingV4SponsorJournal, loadV4EngineConfig }
  from "./v4-engine-config.ts";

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
  const args = process.argv.slice(2);
  if (args.length > 1 ||
      (args[0] !== undefined && args[0] !== "--recover" &&
       args[0] !== "--prove-absence")) {
    throw new Error("use no argument, --recover, or --prove-absence");
  }
  const recoveryMode = args.length === 1;
  const config = loadV4EngineConfig(resolve(required("ENGINE_V4_CONFIG_PATH")));
  assertExistingV4SponsorJournal(config.journalPath);
  const primary = connection(required("ENGINE_RPC_URL"));
  const audit = connection(required("ENGINE_V4_AUDIT_RPC_URL"));
  const runtime = await createSourceOnlyV4SponsorRuntime({ ...config,
    providers: [primary, audit], archivalProviders: [primary, audit],
    recoveryMode });
  try {
    if (recoveryMode) {
      const result = await runtime.recovery!.runOnce(
        args[0] === "--recover" ? "receipt" : "absence");
      process.stdout.write(JSON.stringify({ event: "v4_sponsor_recovery",
        ...result }) + "\n");
      return;
    }
    const result = await runtime.closeMaintenance.runOnce();
    // Close keys and signatures are public, but keep this operational output
    // small and avoid serializing provider errors or private file paths.
    process.stdout.write(JSON.stringify({ event: "v4_close_maintenance",
      kind: result.kind,
      ...(result.kind === "retry" ? { closeKey: result.closeKey,
        outcome: result.result.kind } : {}),
      ...(result.kind === "close" ? { placementKey: result.placementKey,
        outcome: result.result.kind } : {}),
    }) + "\n");
  } finally { await runtime.shutdown(); }
}

main().catch((error) => {
  process.stderr.write(`V4 close maintenance failed: ${diagnostic(error)}\n`);
  process.exitCode = 1;
});
