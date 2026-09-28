# V4 Devnet pilot — 28 September 2026

The V4 program is deployed on Devnet for test SOL. This is a limited pilot,
not a mainnet release or an independent audit. The public web game uses the
V4 Play Balance path for wallets without an existing invite binding. Paid
referral placement and awards remain disabled. A wallet with an existing
binding may see the V4 sponsored route unavailable during this pilot; owner
recovery remains available. Do not advertise referral rewards yet.

| Item | Finalized evidence |
| --- | --- |
| Program | `9gVRGtjJ6kcP7d86Xy9ZdfCNqnKyz79PEANBmbqZogcB` |
| Upgrade transaction | `2c3MrLFVPMVpPmmzNbGWHjVU6zvf9cZYPGYWaR5cefyapYiUKAXodMEVeqQafkmvrh8WbpxoFhth1WXu71y9uKNR` |
| Deployment slot | `505220354` |
| ELF SHA-256 | `e8ad8cc923cff7f47ceb2aa852d292114c31cf93eb49e6b5d492d4521fd0ffd8` |
| Full ProgramData SHA-256 | `979cd44392d3e73d3fea446ddc4dada8ccc640005aa93356bfb44ff25dd61e3d` |
| Reviewed V4 IDL SHA-256 | `7d37f18b1626aafc20d11d93e2c410e740aa1766335a404342a6684e9c8e8eea` |
| Pilot sponsor | `3qTPtR2Ek6e5mPMkQzaJsXjDBHg5cis2iPAepiwYbqxR` |

Both independent configured Devnet RPCs returned the exact ELF, the same
ProgramData bytes, and the same deployment slot at finalized commitment. The
vault was drained and paused before the upgrade, then unpaused after both
checks passed. The operator and sponsor received small Devnet test balances.
The V4 engine started with paid placement disabled and opened round 581 after
a WebSocket viewer connected. Its unbound placement and cashout capability
endpoints returned the expected program, genesis, ProgramData, and IDL pins.

The new sponsor was verified unused and unfunded on both RPCs before its
owner-only SQLite journal was bootstrapped. An encrypted local backup completed
a restore drill, journal replay, retention check, and live ProgramData check.
The backup health check reported `healthy` after activation. The backup key and
archive currently remain on this host; off-host recovery is still a release
gate for paid routing. The configured campaign and policy hashes are reserved
placeholders for this unbound pilot; no V4 referral escrow has been funded or
approved. Never turn on paid placement using those placeholders.

The engine reports `/readyz` as unavailable during the configured empty-round
cooldown, even while `/healthz` is alive and the previous round is settled.
Operational alerts should distinguish that intentional pause from RPC, lease,
and settlement failures; a supervised service and alert policy remain to be
built.

## Remaining gates

- Complete a wallet-driven Devnet Play Balance placement, cashout, settlement,
  and owner-recovery test against V4, including an RPC outage/restart case.
- Independently audit the deployed binary and on-chain economics, especially
  referral liability, rent recovery, and automatic settlement under failures.
- Put the engine, archival ingestion, backup cadence, and permissionless
  settlement crank under supervised, redundant operations with alerts.
- Define and fund a reviewed referral campaign and policy, establish off-host
  journal/key custody, then separately authorize paid routing.
- Complete governance custody, mainnet security review, and legal review before
  real-value launch. The current deployment is for Devnet test SOL only.

The V2 IDL in `packages/idl` is retained for shared legacy vault and wallet
instructions. The V4 candidate IDL is separately served to the V4 browser
path; its hash is pinned in both engine and web configuration.
