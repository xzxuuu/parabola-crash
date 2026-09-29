# V4 Devnet engine candidate configuration

`apps/engine/src/main-v4-candidate.ts` is the separate V4 Devnet pilot
entry point. The default `npm run dev:engine` and `npm run start -w @crash/engine`
still execute the V2 process and must not be used against the deployed V4
program. The pilot deployment and release pins are recorded in
[`v4-devnet-pilot-2026-09-28.md`](v4-devnet-pilot-2026-09-28.md).
The sponsor runtime now exposes a bounded `closeMaintenance.runOnce()` pass
through its serial worker, and the cutover runtime wraps it in an operator
lease check. The candidate entry point does not schedule that
pass. It must run only during a reviewed maintenance window, outside live
cashout traffic. A restart with an unresolved intent still requires explicit
archival reconciliation before the runtime can start, so this is not yet a
sustained paid-routing configuration.

The candidate's HTTP assembly now defaults to **standard unbound Play only**:
`ENGINE_V4_PAID_PLACEMENT_ENABLED=0` is the default, and both paid placement
and new invite binding are disabled. The unbound placement route still needs
its separate sponsor budget and the matching cashout gateway. Set
`ENGINE_V4_PAID_PLACEMENT_ENABLED=1` only after the paid referral review,
archive, backup, and Devnet smoke gates pass. Existing wallets with a bound
invite cannot use the unbound route during this limited rehearsal; they can
still read positions and use owner recovery. No paid referral reward is
available while the switch is off.

Create one owner-only JSON file in an owner-only directory outside Git, such
as `target/devnet/v4-engine.json`. The candidate IDL path must point to the
exact committed Devnet review file. The `programDataSha256` is the **full
deployed ProgramData account hash after upgrade**, not the ELF hash; it cannot
be filled from the current V2 deployment. The campaign and policy hashes must
match the separately reviewed on-chain V4 campaign.
The engine and maintenance commands require an **existing** owner-only SQLite
sponsor journal. A missing path, empty file, symlink, or broad file permission
is a startup error. These commands will not silently replace a lost journal
or reset its rent liabilities.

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
    "campaignPermanentLamports": "50000000",
    "unboundCampaignPermanentLamports": "50000000"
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
reviewed candidate hash. The optional unbound cap enables ordinary play for a
wallet without a finalized invite binding; omit it only if general play is
intentionally closed. Adding it to an existing journal changes the journal's
settings identity and requires a reviewed transition. The cutover also checks
that the reviewed V4 IDL preserves the shared round gateway instructions and
legacy account layouts before it opens a sponsor journal. The sponsor runtime
verifies its keypair only after acquiring the exclusive journal lock.

## First-time journal provisioning

After the reviewed V4 program is deployed, prepare a **new, unfunded** sponsor
key in an owner-only file outside Git. Set the config's `sponsor` to that key's
public address. With the same two independent HTTPS Devnet RPC URLs, run the
one-time bootstrap before funding the sponsor:

```sh
node --experimental-strip-types apps/engine/src/initialize-v4-sponsor-journal.ts
```

The bootstrap rejects an existing journal, lock, or initialization marker.
Both RPCs must show no sponsor account and no recorded signatures. It then
checks the exact V4 deployment, IDL, key, and archival window, builds a
temporary journal, and publishes the journal with a marker beside the sponsor
key. Back up that marker with the key custody record and take a validated
encrypted journal backup before funding the sponsor. A marker without a
journal requires manual recovery; never remove it to start a new ledger for
the same sponsor. On the still-live V2 program, this command must fail the
deployment check before publishing anything.

The rehearsal process needs `ENGINE_DB_PATH`, `ENGINE_SEED_KEY_HEX`,
`ENGINE_OPERATOR_KEYPAIR`, `ENGINE_RPC_URL`, `ENGINE_V4_AUDIT_RPC_URL`, and
`ENGINE_V4_CONFIG_PATH`. The first four must refer to the intended existing
engine chain and operator; the two RPC URLs must be independent HTTPS Devnet
providers. Keep URLs and key material out of Git and shell logs. The process
uses the same bounded round timing settings as the V2 engine and defaults to
requiring a viewer before opening a new round.

For the V4 pilot, set `ENGINE_LEAD_SLOTS=140`. Startup rejects a smaller
value before opening the engine database. The browser stops new bet clicks
80 slots before the start slot, and the unbound sponsor requires at least
50 slots at its own quote. Opening transaction latency and RPC processing
consume some of the 60-slot nominal gap between round creation and the
browser cutoff, so the displayed BETTING phase is not itself a promise that
a new click can still land. The one-shot “Bet next round” queue is available
after the safe click window closes. Check the logged `leadSlots` at startup;
the V2 default of 50 slots is not suitable for this V4 pilot.

For a supervised rehearsal, `ENGINE_MAX_ROUND_OPEN_ATTEMPTS_PER_RUN=3`
limits this process to three calls that can submit an opening transaction.
Each attempt is counted before the gateway call, even if its acknowledgement
is lost. Exhaustion prevents another opening send and new seed reservation;
it does not stop observing an already opened round, reveal, or settlement.
An unobserved final attempt remains prepared for inspection; do not restart
just to grant it replacement sends. The counter resets on process restart
and supplements the existing durable rolling 24-hour opening cap. It does
not replace that cap or authorize a wager. Omit the variable for ordinary
reviewed operation. The startup record includes the configured attempt bound.

Before any run, stop the V2 engine, confirm the lease is released, finish the
Devnet upgrade and IDL review, verify the final full ProgramData pin on both
providers, check the sponsor journal/backup and archival retention gates, and
record a rollback plan. The candidate closes its HTTP API and accepted sponsor
work before releasing the operator lease on shutdown. A failed config or
deployment check releases the lease and cannot expose a V4 route.
The candidate renews the operator lease throughout the RPC preflight and
rechecks it around HTTP bind. A renewal failure stops startup or shuts down
the serving process; it is not retried as a fresh lease in that process.

## One-shot rent close maintenance

After a reviewed V4 deployment, stop the candidate engine and keep its HTTP
routes offline. With the same private config and two independent Devnet RPC
URLs in the environment, run:

```sh
node --experimental-strip-types apps/engine/src/run-v4-close-maintenance.ts
```

The command acquires the sponsor journal lock, verifies the deployed
ProgramData and archival window, then makes one bounded pass. It retries a
saved signed close before proposing any new transaction. A `waiting` result
can mean an in-flight or not-yet-retainable bet; run a later pass after chain
state advances. A `submitted` or `submission_unknown` result remains a pending
journal liability until finality. Stop the command before running the next
one; the pending journal prevents an ordinary startup.

For a pending placement, cashout, or close after restart, use the same command
with `--recover`. This mode keeps admission closed, reviews the exact saved
signed bytes against both RPCs, and either records a finalized receipt or
rebroadcasts the same bytes. If a receipt cannot be established, it attempts
the checked archival absence proof. An unsigned reservation is never signed
again; `--recover` reports `needs_absence`. After blockhash expiry and when
both archives cover the saved floor, run `--prove-absence` to prove it never
landed. A too-early absence request reports `needs_absence` without changing
the journal. Both modes clear a recoverable halt only when every pending intent is
resolved and all durable absence transcripts replay. Provider disagreement,
pruned coverage, or another manual halt remains blocking. The command does
not start game rounds or install a recurring schedule. It cannot pass the
deployment gate while the live Devnet program is still V2.

If an archival scan fails after recording its exact placement, cashout, or
close "absence proof in progress" halt, the offline command can restart under
that halt and retry the same pending family. It can also clear that halt after
a proof committed but the process stopped before halt clearance, provided all
pending intents are gone and every saved transcript replays. If that proof
family has no pending intent but another family does, recovery restores the
general restart halt before inspecting the next liability. Other halt reasons
still require manual review. Recovery mode may start when the retention
monitor reports a warning or blocked window so it can inspect a
finalized receipt; this never opens placement admission or weakens an absence
proof's complete-history requirement. A pruned archive can leave an absent
intent unresolved.
