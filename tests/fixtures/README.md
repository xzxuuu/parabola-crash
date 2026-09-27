# Localnet only

`localnet-crash-bankroll-keypair.json` is an intentionally public, insecure
Solana program keypair. It exists solely so a fresh checkout can run
`npm run test:contract` against an ephemeral local validator with the program
ID in `declare_id!` and `Anchor.toml`.

Never fund or deploy this key on devnet, testnet, or mainnet. Generate a new
program keypair and update the program ID and deployment configuration for any
nonlocal deployment.
