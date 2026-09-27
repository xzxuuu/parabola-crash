# Security model and launch gates

This repository is an unaudited prototype with localnet tests and a limited Devnet validation. It handles custody and gambling logic, so successful unit, validator, and Devnet tests are insufficient evidence for real-money deployment.

## Authorities and custody

| Actor | Capabilities | Boundary |
| --- | --- | --- |
| Program upgrade authority | Can replace executable program code | Must be controlled by reviewed governance; a malicious upgrade can bypass all rules below |
| Vault admin | Pause new wagers; rotate a seed chain after cancellation; configures operator and fee recipient at initialization | Initializer must be the live ProgramData upgrade authority; protect this key and use controlled deployment sequencing |
| Operator | Open rounds, fund or withdraw its free bond, reveal private seeds | Maximum payout reserves stay bonded; withdrawing below total reserves is rejected |
| Player | Place a bet and sign one cashout request; close a settled bet account | The program derives price from the inclusion slot and settles by the recorded request, not server time |
| Anyone | Capture exact target slot hash, settle/reimburse bets, cancel after timeout, collect accrued fees to the configured address | Liveness can be provided by independent cranks; fees cannot be redirected by the caller |

The **Devnet V2** program adds a wallet-owned PlayAccount for available player SOL,
an owner-authorized PlaySession, and a separate fee sponsor. Its browser-held
delegate may place bets and request cashouts only within an on-chain stake cap,
cumulative wager cap, and expiry. It cannot withdraw, change the payout
destination, grant itself authority, or move LP shares. Only the owner wallet
can withdraw available PlayAccount SOL, authorize another delegate, or revoke
one. Placed stakes sit in the existing vault as unsettled liabilities until
settlement or refund; they are not included in staker NAV. The sponsor pays
fees and PlayBet rent, but its server must verify exact instructions, account
metas, the program deployment, live session state, and rate and fee budgets.
The current timing upgrade for program
`9gVRGtjJ6kcP7d86Xy9ZdfCNqnKyz79PEANBmbqZogcB` finalized on Devnet at slot
**504468708** after the earlier V2 deployment at slot **504423576**. The ABI and
IDL are unchanged. This code is **not an audited custody path**. It is limited
to test SOL; no Mainnet deployment is authorized.

A compromised browser script can use an active in-memory delegate up to its
remaining authorized wager limit. Short expiry and small limits reduce that
exposure, but do not remove it. Reloading loses the key and requires the owner
wallet to authorize a new session; deposited principal remains owner
withdrawable. A cashout click still needs Solana inclusion before the end
slot or chosen cap. The program does not treat a local click as a recorded
cashout.

The on-chain owner withdrawal, wallet cashout fallback, and session-revocation
instructions do not depend on the relay. The browser now checks the finalized
upgradeable ProgramData against the exact reviewed Devnet V2 hash when the
relay capability endpoint is unavailable. If that check succeeds, it exposes
the owner's existing Play Balance, open position, cashout, revocation, and
withdrawal controls; new funding and session authorization stay disabled until
the relay returns. This recovery still needs an available RPC and a compatible
served V2 IDL. It cannot work through a complete RPC outage and is not an
independent proof of canonical chain state when the site controls the RPC
proxy. Every later deployment needs its own reviewed ProgramData hash in the
web release configuration and a cutover test. A reviewed external recovery
client and RPC path remain launch gates.

The on-chain custody invariant is `staker NAV = vault lamports − rent reserve − unsettled stakes − accrued fees − operator bond`. Available PlayAccount SOL is held in its own account and is excluded from that NAV. Global maximum payout reserves are no larger than the bond; net LP exposure is at most 90% of NAV when a bet is accepted or LP funds are withdrawn. LP share conversions use integer floor division. The current Devnet program uses one virtual lamport and one virtual share in both conversion directions, plus caller-signed minimum outputs to protect entry and exit quotes against donation and stale-price changes. Its finalized 689,920-byte V2 ELF was verified after the timing upgrade at slot 504468708; the ELF SHA-256 is `5d0ebc121af6b9bb7f9cc0db44189bd6e293c47d45b649d9cbd425bdfefecbbd` and the full ProgramData SHA-256 is `ebefa5f8bb2f808e482008de0e934dae74155bc0feb9b48ed87e820b42ea3f03`. The ABI and tracked/served IDL remain unchanged. Empty-share residual donations can still make small deposits mint zero shares and block entry. LP entry and exit stop while bets remain unsettled. An ExitGuard account enforces a 50-slot period before another round may open after the last bet settles or refunds. This creates a protocol admission window for LP exits; transaction inclusion and RPC availability can still prevent a particular withdrawal from landing in time.

## Fairness boundary

The operator commits a reverse SHA-256 seed chain before accepting bets. A round's result combines the private seed with the *exact* SlotHashes value for `end_slot + 1`, which is after the last valid cashout slot. The contract copies that sysvar value and checks the revealed seed against the commitment. A player can verify the saved inputs and integer formula independently; see [fairness.md](fairness.md).

This design prevents the seed holder alone from calculating the result during valid cashouts. It does **not** make SlotHashes a VRF. A validator or coordinated block producer may influence slot production or the target hash, and transaction inclusion determines both bet eligibility and cashout price. The browser and engine explicitly describe the live Canvas curve as a scheduled price, with the result sealed until reveal. Before public deployment, commission an independent economic analysis of the entropy source and consider a stronger beacon whose trust assumptions are acceptable to users.

The current Devnet protocol permits exact target-hash capture through `end_slot + 451`, followed by 160 more slots for reveal; cancellation first becomes available at `end_slot + 612`. Withholding the seed after that grace period lets anyone cancel. The contract moves that round's entire maximum payout reserve out of the operator bond. Existing signed cashout requests then receive their requested payout; players without one recover stake. Bond sizing and cancellation therefore remove the operator's direct financial incentive to hide a losing result for players, but cannot guarantee timely game availability.

## Operations and monitoring

- Keep the encrypted seed database and `ENGINE_SEED_KEY_HEX` backed up independently. Losing either prevents reveals and triggers bond loss. Never publish the local environment file or keypairs.
- Run at least one independent entropy/cancellation/settlement crank. Watch target-slot capture latency, reveal deadline, remaining bond versus reserved payout, unsettled bet count, failed settlements, LP lock duration, RPC lag, and program upgrade authority changes.
- Keep the settlement worker funded and alert when backlogs persist. Vault writes serialize settlement transactions. The 4,096-bet round limit bounds scans, but this implementation has not been load tested for production throughput.
- Round accounts currently have no close instruction, so each opening consumes operator rent. The source engine limits confirmed openings to 48 per rolling 24 hours by default and waits 10 minutes after a finalized empty round; both limits are operator configurable. An open viewer alone is not proof that someone will wager. Track actual operator rent, set an explicit funded spend budget, and review a Round close path before public operation.
- The source engine has an opt-in keeper for mature, settled V2 PlayBet rent. It checks the saved sponsor, exact account layout and PDAs, retention slot, current program pin, and a fee reserve before sending one close; a pending signature is journaled across restarts. It is off by default and cannot recover accounts paid by an old sponsor key. Monitor eligible, reclaimed, and outstanding rent before enabling it in a public service.
- Verify deployed program bytecode and IDL against reviewed source, and use a new controlled program key. The tracked fixture keypair is publicly known and unsafe on any public cluster.
- Decide how long individual bet proofs must remain available. Owners may close settled Bet accounts to reclaim rent; after that, verifying a specific payout requires archival transaction/account data even though the round outcome inputs remain on-chain.
- Have external Solana program and frontend audits, fuzz/property tests of economic invariants, adversarial validator and network tests, incident procedures, governance controls, and jurisdiction-specific launch review before accepting real value.

## Dependency review (2026-09-26)

The root lockfile overrides Next's PostCSS child to 8.5.28 and Anchor's TOML child to 4.2.0. A clean `npm ci`, web build, and validator integration passed with those versions. `npm audit --omit=dev` then reported **0 high and 14 moderate affected package entries**. The remaining entries trace through Solana web3.js to Jayson, `stream-json`, and `uuid`. The inspected Jayson paths use `StreamValues.withParser()` and `uuid.v4()`; the linked advisories concern `stream-json` path filters and `uuid` v3/v5/v6 with caller-supplied buffers. This narrows the apparent exposure in the current code, but these transitive findings should be revisited when upstream fixes are available. See the [stream-json advisory](https://github.com/advisories/GHSA-528h-pc64-c93x) and [uuid advisory](https://github.com/advisories/GHSA-w5hq-g745-h8pq).

## Verified here

The automated checks cover deterministic formula parity, invalid proof inputs, exact slot-hash capture timing, vault accounting boundaries, signer restrictions, player settlement, timeout claims, and typed engine/browser builds. They do not establish the absence of all bugs, validator neutrality, transaction inclusion fairness, or public-network operational reliability.
