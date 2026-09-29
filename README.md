# PARABOLA — Solana Crash + house bankroll

PARABOLA is a full-stack, **unaudited prototype** of a SOL crash game backed by a shared staking vault. It includes an Anchor program, a slot-aware round engine with an encrypted reverse seed chain, a Next.js player and LP interface, and an independent browser verifier. The default program ID and tracked deployment key are **localnet test fixtures with a public private key**. Do not deploy them or fund them on a public network. A separate devnet build and private deployment key are supported for test SOL only.

**Current Devnet pilot:** the separately pinned V4 program serves standard,
unbound Play Balance wagers for test SOL only. Paid referral routing and awards
are disabled; a link or deposit earns no reward. The real Phantom popup-free
cashout reliability gate remains open. Read [the transition handoff](transidition.md),
[the current development check](docs/v4-development-check-2026-09-29.md),
[the browser cashout audit](docs/v4-browser-cashout-audit-2026-09-28.md), and
[the V4 engine configuration](docs/v4-engine-candidate-config.md) before
operating the pilot. The V2 deployment instructions below are historical.
`scripts/start-devnet-engine.sh` and the default engine npm commands run the
legacy V2 entry point; they must not be used against the deployed V4 program.
Recheck chain state, the existing journal, backup freshness, and the user's
supervised-test choice before starting a process that can open rounds.

The game uses *sealed rounds*: during flight a player signs a cashout request at the multiplier determined by its **on-chain inclusion slot**. The crash result becomes knowable only after the cashout window, when the exact `end_slot + 1` SlotHashes value is captured and the committed seed is revealed. The live graph is a quote schedule, not an authoritative real-time outcome.

A cashout request is the player's final required transaction. It records a quote, not a guaranteed win. After reveal, the engine submits permissionless settlement transactions; the program sends a winning payout straight from the vault to the player's wallet. The player has no claim deadline. An unresolved bet prevents the next round from opening, and the 50-slot interval after final settlement is for LP exits. If the engine stops, another participant can trigger settlement or a timeout refund, but payment may be delayed until someone submits that transaction. Redundant cranks are required before a real-value launch.

## Project map

| Path | Responsibility |
| --- | --- |
| [`programs/crash_bankroll`](programs/crash_bankroll) | SOL custody, LP shares, bonded maximum-payout reserves, bets, cashout requests, settlement, timeout claims |
| [`apps/engine`](apps/engine) | Encrypted seed-chain storage, on-chain relayer, slot loop, permissionless settlement crank, REST and WebSocket feed |
| [`apps/web`](apps/web) | Separate landing, game, bankroll, fairness, and Invite pages with wallet transactions and a Canvas round graph |
| [`packages/fairness`](packages/fairness) | Shared integer math and proof checks usable in browser or Node |
| [`packages/idl/crash_bankroll.json`](packages/idl/crash_bankroll.json) | Shared legacy vault and wallet ABI; the Devnet V4 game loads its separately pinned candidate IDL |
| [`docs/fairness.md`](docs/fairness.md) | Exact bytes, mathematical rules, proof procedure, and trust limits |
| [`docs/mainnet-token-design.md`](docs/mainnet-token-design.md) | Proposed separation of vault shares, a possible community token, and treasury funding |
| [`docs/token-architecture.md`](docs/token-architecture.md) | Player balance, LP share, platform-token, and 1:1 redemption boundaries |
| [`docs/instant-play-v2.md`](docs/instant-play-v2.md) | Devnet Play Balance, scoped session signer, fee sponsor, and cashout slot rule |
| [`docs/referral-campaign-v2.md`](docs/referral-campaign-v2.md) | Settled-volume invite award pilot and its funding and anti-abuse gates |
| [`docs/referral-payout-operations.md`](docs/referral-payout-operations.md) | Guarded campaign funding, publication, approval, claim, and recovery procedure |
| [`docs/referral-v4-closeout-design.md`](docs/referral-v4-closeout-design.md) | Source-only V4 wallet and Play Balance cohorts, payable owner awards, and one-way closeout |
| [`docs/referral-v4-terminal-replay.md`](docs/referral-v4-terminal-replay.md) | Source-only dual-provider placement and terminal replay; archival limits and assumptions |
| [`docs/referral-v4-play-balance-plan.md`](docs/referral-v4-play-balance-plan.md) | Required popup-free Play Balance referral route and release tests |
| [`docs/v4-custody-migration.md`](docs/v4-custody-migration.md) | Source-only governance/treasury CPI proof and remaining mainnet custody migration |
| [`docs/devnet-upgrade-readiness-2026-09-27.md`](docs/devnet-upgrade-readiness-2026-09-27.md) | Staged V4 candidate, read-only Devnet budget preflight, and remaining upgrade gates |
| [`docs/v4-devnet-pilot-2026-09-28.md`](docs/v4-devnet-pilot-2026-09-28.md) | Finalized V4 Devnet deployment evidence, limited pilot scope, and remaining gates |
| [`docs/dependency-audit-2026-09-27.md`](docs/dependency-audit-2026-09-27.md) | Current transitive dependency findings and migration gate |

## Local run

Prerequisites: Node.js 24.14 or newer, npm, Rust, Solana CLI with `solana-test-validator`, Anchor CLI 0.32.1, and a browser wallet that can use a custom local RPC. Connect the browser wallet to the **Localnet RPC URL printed by the bootstrap** and fund it from that validator. The script chooses port `8899` if available, otherwise `18899`, and creates separate admin, operator, and LP keypairs under ignored `target/localnet`.

Once the validator is running, fund your browser wallet with `solana airdrop 5 <WALLET_ADDRESS> --url <PRINTED_LOCALNET_RPC_URL>`.

```bash
npm install
bash scripts/bootstrap-localnet.sh
```

The bootstrap starts a persistent local validator, builds and deploys the fixture program, provisions an encrypted 10,000-seed chain, initializes the vault and ExitGuard, funds the operator bond, seeds LP liquidity, and writes `apps/web/.env.local`. The generated engine environment and encryption key are in `target/localnet/engine.env` with mode `0600`. On macOS the validator ledger and logs are under the `~/.local/share/gptcrash-localnet-<workspace-hash>` path printed by the script; the [engine runbook](apps/engine/README.md) includes its stop command. Run the long-lived services in separate terminals:

```bash
set -a; source target/localnet/engine.env; set +a; npm run dev:engine
```

```bash
npm run dev:web
```

Open the [landing page](http://localhost:3000) for the product overview, the [game](http://localhost:3000/game) to place bets and request cashouts, the [bankroll](http://localhost:3000/vault) for LP shares and performance, [fairness](http://localhost:3000/fairness) for on-chain proofs, [Invite](http://localhost:3000/referrals) for referral links and signed handles, and the [Guide](http://localhost:3000/docs) for detailed rules. Share links use `/?ref=<handle-or-wallet>`; a visit saves the invite. Current Devnet V2 supports message-linked activity tracking only. **No referrer bonus or paid campaign is live.** Source-only V4 adds on-chain direct-wallet and Play Balance attribution, prefunded awards, and claim accounting. Both V4 wager routes still need exact-version engine, relay, and browser integration before they can be offered.

The engine serves REST at `http://127.0.0.1:8787/api/state`, `/api/rounds`, `/api/vault`, `/api/bankroll`, and optional `/api/referrals/*`, plus WebSockets at `/ws`. In wallet mode the browser asks the wallet to sign bet and cashout transactions. In Play Balance mode it holds a temporary scoped key and sends signed transactions to a fee sponsor after one wallet-approved deposit and authorization. The operator signs round orchestration and runs the automatic permissionless settlement worker. Another participant can call entropy capture, settlement, and timeout claims directly if the engine stops.

The bootstrap is intended for a fresh local ledger. If a prior local validator and database exist, keep their key material and seed-chain state together. Do not delete or regenerate the encrypted chain while a vault that references it is live. A cancelled round requires a new on-chain chain anchor authorized by the admin before the engine can resume.

### Play Balance on Devnet

The V2 program is deployed on **Devnet for test SOL only**. A separate
`PlayAccount` holds available player SOL at face value;
wallet-signed funding authorizes a short-lived browser session key with a
per-bet cap, cumulative wagering cap, and expiry. The session can submit bets
and cashout requests without more wallet popups. It cannot withdraw SOL. A
separately funded sponsor pays fees and new bet-account rent after checking the
transaction, session, exact accounts, caps, and on-chain slot. After reveal,
the permissionless settlement worker credits a winning payout to the player
balance. The owner wallet may withdraw available SOL or revoke and replace its
session. Reloading the page loses the in-memory key and requires reauthorization.

The engine's `/api/play/*` endpoints require an explicit operator flag and an
exact deployed ProgramData fingerprint before they report ready. The generated
V2 interface is now the tracked and served
[`packages/idl/crash_bankroll.json`](packages/idl/crash_bankroll.json). No
existing Phantom approval is reused to authorize arbitrary later transfers.
The on-chain **inclusion slot** decides a cashout quote, so network delay can
still miss a cutoff. The current result remains sealed until postflight reveal;
the curve during flight is a price schedule, not a live crash stop.

Referral rewards remain disabled. The isolated Devnet/localnet pilot is based
on verified, finalized settled wager volume, not deposits or refundable
balance transfers. Its promotion budget is separate from player SOL, staker
NAV, and the house vault; no SOL referral payout is live on Devnet. Reported bet
activity may be incomplete and is not an earnings balance. See the linked
design documents for the funding, abuse, and launch gates.

## Historical V2 Devnet test deployment

This section records the earlier V2 deployment. Use the V4 pilot and engine
configuration linked above for current release pins and operational gates.

The devnet build embeds a separate program ID, `9gVRGtjJ6kcP7d86Xy9ZdfCNqnKyz79PEANBmbqZogcB`, behind the `devnet` Cargo feature. The current V2 timing upgrade finalized at slot **504468708**. Its 689,920-byte ELF SHA-256 is `5d0ebc121af6b9bb7f9cc0db44189bd6e293c47d45b649d9cbd425bdfefecbbd`; the full finalized ProgramData SHA-256 is `ebefa5f8bb2f808e482008de0e934dae74155bc0feb9b48ed87e820b42ea3f03`. The ABI and tracked/served V2 IDL are unchanged from the earlier V2 deployment at slot **504423576**. The matching private program key and the admin, operator, LP, and player test keys stay under ignored `target/devnet` with restricted permissions. Back up the program/admin keys and encrypted seed database together before relying on this deployment. The localnet fixture binary and services remain separate.

```bash
bash scripts/bootstrap-devnet.sh prepare
```

`prepare` validates the RPC genesis hash, builds `target/devnet/build/crash_bankroll.so`, and provisions a separate encrypted seed chain. A fresh V2 deployment needs rent for the roughly 674 KiB program plus a temporary upload buffer, a 0.25 SOL operator bond, a 0.5 SOL opening LP stake, a 0.25 SOL CLI smoke-test wallet, and transaction fees. Check the script's printed rent estimate and fund the admin before deployment. Solana's public RPC faucet can rate-limit CLI airdrops; test SOL from a browser wallet can be transferred to the printed admin address after reviewing it in the wallet. The script never reads a browser wallet key.

For a fresh deployment only:

```bash
bash scripts/bootstrap-devnet.sh deploy
bash scripts/start-devnet-engine.sh
```

The `deploy` step above is only for a **fresh** Devnet setup. The current program already exists; start its engine with `bash scripts/start-devnet-engine.sh`. This script reads the owner-only, ignored `target/devnet/private-rpc-url.txt` and the paired `target/devnet/engine.env`, which contains the verified ProgramData pins. The Devnet engine uses `127.0.0.1:8788`, leaving the localnet engine on `8787`. For the web app, set `NEXT_PUBLIC_ENGINE_URL=http://localhost:8788`, `NEXT_PUBLIC_PROGRAM_ID=9gVRGtjJ6kcP7d86Xy9ZdfCNqnKyz79PEANBmbqZogcB`, and `NEXT_PUBLIC_SOLANA_NETWORK=devnet`. Omit `NEXT_PUBLIC_SOLANA_RPC_URL` to use the local, same-origin `/api/solana-rpc` proxy. Never put a private RPC key in a `NEXT_PUBLIC_` setting. The bootstrap does not overwrite `apps/web/.env.local`, and an existing program upgrade requires a separate paused, quiescent review.

With the devnet engine running, `node --experimental-strip-types scripts/test-devnet.mjs` exercises an independent CLI wallet's LP deposit and withdrawal, bet and wallet-signed cashout, settlement, and exact on-chain round and bet proof checks. It uses the 0.25 SOL test wallet funded by the bootstrap. This validates public-RPC transaction behavior separately from a browser wallet flow.

For the popup-free Play Balance path, `node scripts/smoke-play-relay-devnet.mjs --dry-run` prints the bounded test plan without network or wallet activity. To run it on this exact Devnet V2 deployment, set `DEVNET_PLAY_PROGRAMDATA_SHA256` to the independently verified finalized ProgramData hash recorded in the audit and run `node scripts/smoke-play-relay-devnet.mjs --run`. It reads the owner-only `target/devnet/private-rpc-url.txt` and disposable `target/devnet/player.json`, approves one 0.01 test-SOL deposit/session, submits one sponsored bet and cashout using an ephemeral delegate, verifies automatic settlement, then revokes and withdraws. The 0.01 test SOL can be lost if the cashout misses or the crash is lower. If a run stops early, inspect the owner-only `target/devnet/play-relay-smoke.json` and use `--recover` only after any recorded PlayBet settles. This CLI check does not exercise Phantom's browser interaction.

The [2026-09-26 engineering audit](docs/engineering-audit-2026-09-26.md) records the latest verified program upgrade, Devnet transaction proofs, test results, interface changes, and mainnet blockers. The [earlier Devnet validation record](docs/devnet-validation.md) retains the preceding build and browser proof history.

Public Devnet RPC can return 429s, and the supplied Helius endpoint has also had transient timeouts. The engine submits and confirms transactions over HTTP. The current deployed protocol allows entropy capture through `end_slot + 451`, then 160 more slots for reveal before cancellation first becomes available at `end_slot + 612`. A prolonged RPC outage can still trigger cancellation: player stakes are refundable, the operator bond is penalized, and a fresh admin-authorized seed-chain anchor is required before play resumes. Use an RPC failover plan and monitor `/readyz` plus `settlementBacklogBets` while the engine runs. The bootstrap verifies finalized deployed program bytes against its local build on reruns; it will not silently run against stale bytecode.

The engine's automatic settlement/refund worker also needs filtered `getProgramAccounts` for both wallet and Play Balance Bet accounts. Some private RPC Free tiers disable that method; a correct Devnet genesis and program fingerprint are not enough. Check method availability before clearing a seed-rotation lock or admitting test wagers. A rejected scan leaves player payouts waiting for another permissionless submitter.

## Verify

```bash
npm run test:fairness
npm run test:engine
npm run test -w @crash/web
npm run typecheck -w @crash/engine
npm run typecheck:web
npm run build:web
cargo test -p crash_bankroll
npm run test:contract
```

`test:contract` builds the program and runs an ephemeral validator integration test on free local RPC and faucet ports. It uses the deliberately insecure tracked localnet keypair fixture and leaves an existing validator untouched. The web `predev` and `prebuild` steps copy the canonical IDL and fairness specification into its public assets. When the contract interface changes, retain the deployed network's old IDL until the new program bytes are verified on-chain, then sync the matching IDL and rerun web and engine checks.

## Economics and protections

- A bet's **maximum** payout is reserved in both LP risk accounting and the operator's bond. Net exposure is limited to 90% of staker NAV. The LP NAV excludes unsettled stakes, accrued protocol fees, and operator bond.
- LP deposits and withdrawals pause while any bet remains unsettled. After the final settlement or refund, an on-chain ExitGuard keeps the next round closed for 50 slots so LPs have an admission window to redeem shares. The next round also requires all prior bets to clear, giving the vault a clean share-price boundary.
- A wallet-signed cashout request records its quote only if the transaction lands during the flight and stays below that bet's ceiling. It wins only if the requested multiplier does not exceed the revealed crash point. The engine normally submits settlement without another player signature, and the payout transfers directly to the player. Bet accounts remain on-chain as proof until their owners close them.
- If the seed is withheld past the grace period, anyone can cancel the round. The full maximum-payout reserve is slashed from the operator bond. Recorded requests can claim their requested payout; other bettors reclaim their stake.
- The formula has an idealized gross house edge of about 1% per target before rounding and the 100× cap. Protocol fees are capped at 50 basis points of **losing stakes**. LP returns are variable and can be negative; the edge does not guarantee profit or yield.
- The bankroll page reports net to LP shares for a contiguous window of up to 16 verified settled rounds and the vault's share-price change from its initial 1:1 mint. It labels the exact round range and calls the house figure lifetime earnings only when verification reaches genesis round 0 with no pending round. Share-price change is neither a personal cost-basis return nor an annual interest rate. An active or still settling newest round is excluded explicitly. If an older Bet account was closed or an RPC cannot reconcile it, the window stops at that round with an explicit reason; if the newest eligible round cannot be verified, the house figure is unavailable rather than estimated.

Read [`docs/fairness.md`](docs/fairness.md), [`docs/security.md`](docs/security.md), the [mainnet token design note](docs/mainnet-token-design.md), and the [program guide](programs/crash_bankroll/README.md) for exact math, account rules, and launch risks.

## Public-network launch boundary

The local tests and deterministic verifier do **not** establish real-money readiness. The future slot hash is outside the seed holder's direct control during the cashout window, but a validator may influence slot production, and transaction inclusion changes the cashout price. A mainnet release requires an independent audit of program logic and the deployed bytecode, adversarial economic and randomness analysis (potentially a stronger independent beacon), controlled program keys and governance, redundant crank infrastructure, monitoring, and applicable gambling/financial compliance. Mainnet wallet transactions are disabled in the web app unless explicitly opted in through its environment configuration.
