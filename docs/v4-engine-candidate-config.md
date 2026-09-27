# V4 Devnet engine candidate configuration

`apps/engine/src/main-v4-candidate.ts` is a separate, source-only rehearsal
entry point. The default `npm run dev:engine` and `npm run start -w @crash/engine`
still execute the V2 process. Do not run this candidate against the live V2
program: its exact V4 executable and IDL checks must fail before listening.
The sponsor runtime now exposes a bounded `closeMaintenance.runOnce()` pass
through its serial worker, and the cutover runtime wraps it in an operator
lease check. The candidate entry point does not schedule that
pass. It must run only during a reviewed maintenance window, outside live
cashout traffic. A restart with an unresolved intent still requires explicit
archival reconciliation before the runtime can start, so this is not yet a
sustained paid-routing configuration.

Create one owner-only JSON file in an owner-only directory outside Git, such
as `target/devnet/v4-engine.json`. The candidate IDL path must point to the
exact committed Devnet review file. The `programDataSha256` is the **full
deployed ProgramData account hash after upgrade**, not the ELF hash; it cannot
be filled from the current V2 deployment. The campaign and policy hashes must
match the separately reviewed on-chain V4 campaign.

```json
{
  "programDataSha256": "<64 lowercase hex characters of deployed V4 ProgramData>",
  "idlPath": "/absolute/path/to/review-candidates/v4-devnet-2026-09-27/crash_bankroll.devnet.json",
  "journalPath": "/absolute/private/path/sponsor.sqlite",
  "sponsorKeyPath": "/absolute/private/path/sponsor-keypair.json",
  "sponsor": "<public sponsor wallet address>",
  "campaignIdHash": "<64 lowercase hex characters>",
  "policyHash": "<64 lowercase hex characters>",
  "limits": {
    "rollingDayPermanentLamports": "100000000",
    "outstandingPlayBetRentLamports": "50000000",
    "minimumWalletReserveLamports": "10000000",
    "uniqueOwnersPerEpoch": 10,
    "uniqueOwnersPerReferrerEpoch": 5,
    "ownerActionsPerWindow": 3,
    "referrerActionsPerWindow": 8,
    "globalActionsPerWindow": 20,
    "actionWindowMs": 60000,
    "campaignPermanentLamports": "50000000"
  },
  "cashoutReview": {
    "minimumSponsorReserveLamports": "10000000",
    "minimumRemainingSlots": "2",
    "minimumRemainingBlockHeights": "20"
  }
}
```

These numbers illustrate the schema; they are **not approved budgets**. The
loader derives the single allowed escrow PDA from `campaignIdHash` and the
fixed Devnet program ID. It rejects extra fields, noncanonical decimal
amounts, a campaign cap above the rolling day cap, weak cashout bounds, a
public config file or parent directory, and IDL bytes outside the exact
reviewed candidate hash. The sponsor runtime verifies its keypair only after
acquiring the exclusive journal lock.

The rehearsal process needs `ENGINE_DB_PATH`, `ENGINE_SEED_KEY_HEX`,
`ENGINE_OPERATOR_KEYPAIR`, `ENGINE_RPC_URL`, `ENGINE_V4_AUDIT_RPC_URL`, and
`ENGINE_V4_CONFIG_PATH`. The first four must refer to the intended existing
engine chain and operator; the two RPC URLs must be independent HTTPS Devnet
providers. Keep URLs and key material out of Git and shell logs. The process
uses the same bounded round timing settings as the V2 engine and defaults to
requiring a viewer before opening a new round.

Before any run, stop the V2 engine, confirm the lease is released, finish the
Devnet upgrade and IDL review, verify the final full ProgramData pin on both
providers, check the sponsor journal/backup and archival retention gates, and
record a rollback plan. The candidate closes its HTTP API and accepted sponsor
work before releasing the operator lease on shutdown. A failed config or
deployment check releases the lease and cannot expose a V4 route.
