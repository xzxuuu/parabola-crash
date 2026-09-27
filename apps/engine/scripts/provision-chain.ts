import { resolve } from "node:path";
import { EngineStore, parseEncryptionKey } from "../src/store.ts";

const databasePath = resolve(process.env.ENGINE_DB_PATH ?? "./data/engine.sqlite");
const length = Number(process.env.ENGINE_CHAIN_LENGTH ?? "10000");
const encryptionKey = parseEncryptionKey(process.env.ENGINE_SEED_KEY_HEX);
let store: EngineStore;
try { store = new EngineStore(databasePath, encryptionKey); }
finally {
  encryptionKey.fill(0);
  delete process.env.ENGINE_SEED_KEY_HEX;
}
try {
  const rotation = process.env.ENGINE_ROTATE_CHAIN === "1";
  const chain = store.provisionChain(length, rotation);
  process.stdout.write(JSON.stringify({
    databasePath,
    chainAnchorHex: chain.anchor,
    chainLength: chain.length,
    nextStep: rotation
      ? "Call admin rotate_seed_chain with chainAnchorHex, then restart the engine with this database and encryption key."
      : "Initialize the vault with chainAnchorHex as next_seed_commitment, then start the engine with the same database and encryption key.",
  }, null, 2) + "\n");
} finally {
  store.close();
}
