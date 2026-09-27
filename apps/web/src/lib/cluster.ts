// Solana CAIP-2 network identifiers use the cluster genesis hash.
// Keep these exact values in sync with Solana's published mainnet/devnet identifiers.
export const MAINNET_GENESIS_HASH = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
export const DEVNET_GENESIS_HASH = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
export const LOCAL_FIXTURE_PROGRAM_ID = "5h1JXxJmqywbq1sPJipTTNWrwje9zPDb7BajcYhGFqEX";

export function assertTransactionCluster(genesisHash: string, network: string, allowMainnet: boolean, programId: string): void {
  if (programId === LOCAL_FIXTURE_PROGRAM_ID && (network !== "localnet" || genesisHash === MAINNET_GENESIS_HASH || genesisHash === DEVNET_GENESIS_HASH)) {
    throw new Error("The tracked local fixture program ID is unsafe on public clusters. Deploy a new program ID before transacting.");
  }
  if (genesisHash === MAINNET_GENESIS_HASH) {
    if (network !== "mainnet-beta") throw new Error("RPC is mainnet but NEXT_PUBLIC_SOLANA_NETWORK is not mainnet-beta. Transactions are disabled.");
    if (!allowMainnet) throw new Error("Mainnet transactions are disabled for this unaudited build. Explicitly opt in only after launch review.");
    return;
  }
  if (genesisHash === DEVNET_GENESIS_HASH) {
    if (network !== "devnet") throw new Error("RPC is devnet but NEXT_PUBLIC_SOLANA_NETWORK is not devnet. Transactions are disabled.");
    return;
  }
  if (network === "mainnet-beta") throw new Error("Network is labeled mainnet-beta but the RPC genesis hash does not match mainnet.");
  if (network === "devnet" && genesisHash !== DEVNET_GENESIS_HASH) throw new Error("Network is labeled devnet but the RPC genesis hash does not match devnet. Set localnet for a local validator.");
}
