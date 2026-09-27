/** Current on-chain deployments. A mainnet program is deliberately not configured. */
export const LOCALNET_FIXTURE_PROGRAM_ID = "5h1JXxJmqywbq1sPJipTTNWrwje9zPDb7BajcYhGFqEX";
export const DEVNET_PROGRAM_ID = "9gVRGtjJ6kcP7d86Xy9ZdfCNqnKyz79PEANBmbqZogcB";
export const DEVNET_GENESIS_HASH = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
export const MAINNET_GENESIS_HASH = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
export const TESTNET_GENESIS_HASH = "4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY";

export function verifiedEngineCluster(
  rpcUrl: string, programId: string, genesisHash: string,
): "devnet" | "localnet" {
  const url = new URL(rpcUrl);
  if (!/^https?:$/.test(url.protocol)) throw new Error("Solana RPC URL must use http or https");
  if (genesisHash === MAINNET_GENESIS_HASH || genesisHash === TESTNET_GENESIS_HASH) {
    throw new Error("engine cannot run against Mainnet or Testnet genesis, including through a loopback proxy");
  }
  if (programId === DEVNET_PROGRAM_ID) {
    if (genesisHash !== DEVNET_GENESIS_HASH) throw new Error("Devnet program ID requires canonical Devnet genesis");
    return "devnet";
  }
  if (programId === LOCALNET_FIXTURE_PROGRAM_ID) {
    if (!["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) {
      throw new Error("localnet fixture program ID requires a loopback RPC endpoint");
    }
    if (genesisHash === DEVNET_GENESIS_HASH) throw new Error("localnet fixture program ID cannot use Devnet genesis");
    if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(genesisHash)) throw new Error("localnet RPC returned an invalid genesis hash");
    return "localnet";
  }
  throw new Error("engine program ID is not an approved Devnet or localnet deployment");
}
