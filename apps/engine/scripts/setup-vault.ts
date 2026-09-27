import { resolve } from "node:path";
import { SolanaGateway, DEFAULT_PROGRAM_ID } from "../src/solana.ts";
import { EngineStore, parseEncryptionKey } from "../src/store.ts";

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
}

async function main() {
  const action = required("ENGINE_SETUP_ACTION");
  if (!["initialize", "fund-bond", "stake-if-empty", "rotate", "pause", "pause-if-initialized", "initialize-exit-guard", "unpause"].includes(action)) {
    throw new Error("invalid ENGINE_SETUP_ACTION; use initialize, fund-bond, stake-if-empty, rotate, pause, pause-if-initialized, initialize-exit-guard, or unpause");
  }
  const gatewaySigner = action === "initialize" || action === "fund-bond"
    ? required("ENGINE_OPERATOR_KEYPAIR")
    : process.env.ENGINE_OPERATOR_KEYPAIR ?? (action === "stake-if-empty" ? required("ENGINE_LP_KEYPAIR") : required("ENGINE_ADMIN_KEYPAIR"));
  const gateway = new SolanaGateway(
    required("ENGINE_RPC_URL"), resolve(gatewaySigner),
    process.env.ENGINE_PROGRAM_ID ?? DEFAULT_PROGRAM_ID,
  );
  let store: EngineStore | null = null;
  try {
    let chain: ReturnType<EngineStore["getChain"]> = null;
    if (action === "initialize" || action === "rotate") {
      const encryptionKey = parseEncryptionKey(process.env.ENGINE_SEED_KEY_HEX);
      try { store = new EngineStore(resolve(process.env.ENGINE_DB_PATH ?? "./data/engine.sqlite"), encryptionKey); }
      finally { encryptionKey.fill(0); }
      chain = action === "initialize" ? store.getFirstChain() : store.getChain();
      if (!chain) throw new Error("provision an encrypted seed chain first");
    }
    delete process.env.ENGINE_SEED_KEY_HEX;
    let result: unknown;
    if (action === "initialize") {
      result = await gateway.initializeVault(
        resolve(required("ENGINE_ADMIN_KEYPAIR")),
        required("ENGINE_FEE_RECIPIENT"),
        chain!.anchor,
        Number(process.env.ENGINE_PROTOCOL_FEE_BPS ?? "25"),
      );
    } else if (action === "fund-bond") {
      result = await gateway.fundOperatorBondTo(BigInt(required("ENGINE_BOND_TARGET_LAMPORTS")));
    } else if (action === "stake-if-empty") {
      result = await gateway.stakeIfEmpty(
        resolve(required("ENGINE_LP_KEYPAIR")), BigInt(required("ENGINE_LP_DEPOSIT_LAMPORTS")),
      );
    } else if (action === "rotate") {
      result = await gateway.rotateSeedChain(resolve(required("ENGINE_ADMIN_KEYPAIR")), chain!.anchor);
    } else if (action === "pause") {
      result = await gateway.setPaused(resolve(required("ENGINE_ADMIN_KEYPAIR")), true);
    } else if (action === "pause-if-initialized") {
      result = await gateway.pauseIfInitializedForUpgrade(resolve(required("ENGINE_ADMIN_KEYPAIR")));
    } else if (action === "initialize-exit-guard") {
      result = await gateway.initializeExitGuard(resolve(required("ENGINE_ADMIN_KEYPAIR")));
    } else {
      result = await gateway.setPaused(resolve(required("ENGINE_ADMIN_KEYPAIR")), false);
    }
    process.stdout.write(JSON.stringify({ action, vault: gateway.vaultAddress.toBase58(), ...(chain ? { chainAnchor: chain.anchor } : {}), result }, null, 2) + "\n");
  } finally {
    store?.close();
  }
}

main().catch((error) => {
  process.stderr.write(`vault setup failed: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
