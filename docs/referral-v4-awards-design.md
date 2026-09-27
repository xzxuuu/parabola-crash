# Referral V4: deterministic awards and claims

**Source design and launch gates, 27 September 2026. No paid V4 campaign is deployed or ready.**
This extends [the V4 cohort and closeout design](referral-v4-closeout-design.md).
The Rust source now contains the owner aggregate and permissionless publication,
finalization, claim, and remainder-release instructions described below.
The source-only V4 settlement adapter and placement archive are not wired to the
live game or a paid campaign. The final binary, IDL, exact ProgramData pin,
independent economic/security audit, keeper operations, and complete settled-fee
archive must be reviewed before any V4 public offer is activated.

## The proof that cannot be postponed

The current epoch records only aggregate settled volume. `BetV4` can be
closed after settlement, so a later instruction cannot derive one player's
historical volume from the epoch or from still-open Bet accounts. An
admin-supplied owner volume or Merkle root would allow a false allocation on
chain; detecting it later would not recover an already claimed payment.

The source creates a permanent, canonical `OwnerEpochVolumeV4` PDA for each player who
places a tagged wager in a placement cohort. Suggested seeds are
`["referral_owner_epoch_v4", escrow, epoch_index_le, player]`. Only a successful
`place_referral_bet_v4` may initialize it, with the player funding its rent.
At first placement, it sets immutable `escrow`, `epoch`, `owner`, and `referrer`
from the checked `ReferralBinding`, and increment `epoch.owner_count` once.
Later placements in that cohort require those fields to match. The source also
saves the referrer in `BetV4`, so each bet's immutable attribution survives
binding account availability and is easy to audit. There is no owner-volume
close path; this permanent account is also the claim tombstone.

The owner PDA needs at least `pending_stake: u128`,
`settled_volume: u128`, `earned_fees: u128`, `open_bets: u64`,
`award_amount: u64`, a status
(`Open`, `FinalizedZero`, `FinalizedPayable`, `Claimed`), and a bump. The epoch
needs `pending_stake: u128`, `owner_count: u64`,
`finalized_owner_count: u64`, and `unallocated_released: bool`. Every V4
placement adds the stake to both pending counters and increments both open
counts. A normal V4 settlement moves that stake from pending to settled in
**both** owner and epoch accounts, adds a loss-derived protocol fee to both
`earned_fees` counters only when the wager loses, then decrements both open counts. A
cancelled-round refund subtracts pending stake and decrements open counts,
without adding volume. These updates occur in the same atomic instruction as
the game's terminal payout. `close_referral_bet_v4` remains rent recovery
only. Its existing `bet.settled` gate is useful, but terminal owner accounting
must already be complete before the Bet closes.

At placement, prevalidate that the epoch's `settled_volume + pending_stake +
new_stake` fits `u64::MAX`; apply the same check to the owner. This is a very
high lifetime-volume ceiling for one cohort, but it provides a precise
arithmetic guarantee: later settlement only converts reserved pending stake
to settled stake and cannot fail from aggregate overflow. The cohort must
reject a further *referral-tagged* placement when the bound is reached. The
existing `u128` fields can remain, with this explicit upper bound. The
published volume then converts safely to `u64`, and multiplying a `u64` pool
by a `u64` owner volume fits checked `u128` arithmetic. If the bound is not
acceptable, use reviewed 256-bit multiplication and division instead; never
use a wrapping product or a floating-point entitlement.

This induction must hold after every instruction:

```
epoch.pending_stake  = sum(owner.pending_stake)
epoch.settled_volume = sum(owner.settled_volume)
epoch.earned_fees    = sum(owner.earned_fees)
epoch.open_bets      = sum(owner.open_bets)
```

There is no on-chain iteration over owners. The equality follows because a
Bet can change only its canonical owner PDA and the cohort epoch in the same
successful transaction. Include the owner PDA as a required, constrained
account in placement, settlement, and refund. Check it against `bet.player`,
`bet.epoch`, `bet.referrer`, and the exact PDA seeds. It must not be an
optional client-supplied bookkeeping account.

## Pool and exact entitlement

Keep the current cohort rule, with `V` as the epoch's nonrefunded settled
stake and `F` as protocol fees recorded for its losing V4 bets:

```
pool = min(floor(V * volume_bps / 10_000),
           floor(F * fee_allocation_bps / 10_000),
           max_epoch_award, locked_max)
```

All multiplication and addition are checked integers. The current capped
fee and volume helpers avoid multiplying an unbounded `u128` counter before
the cap check. `F` is an accrued-fee ceiling, not proof that the fee
recipient has collected or transferred those exact lamports into the
promotion escrow; the escrow remains separately prefunded. `publish` may
run only after the cohort has ended, its finality delay passed, and
`epoch.open_bets == 0`. Record immutable `pool`, `V`, and the reviewed policy
for award calculation. The program can also store a domain-separated
`summary_hash = SHA256("PARABOLA_REFERRAL_V4_SUMMARY_V1" || escrow ||
epoch_index || epoch_end_slot || policy_hash || V || F || locked_max ||
pool || owner_count)` from these
on-chain values. This commitment is reproducible without trusting a
publisher; an independently produced archival digest remains an additional
audit attestation.

For owner `i` with `v_i = owner.settled_volume`, use:

```
raw_i   = V == 0 ? 0 : floor(pool * v_i / V)
fee_i   = floor(owner_earned_fees_i * fee_allocation_bps / 10_000)
capped_i = min(raw_i, fee_i, per_owner_epoch_cap)
award_i = capped_i < minimum_award ? 0 : capped_i
```

The campaign initialization ABI and policy hash must include
`per_owner_epoch_cap` and `minimum_award`, with the implemented checks
`Rent::minimum_balance(0) <= minimum_award <=
per_owner_epoch_cap <= max_epoch_award`. **For the first paid policy, set
`per_owner_epoch_cap = 10_000_000` lamports (0.01 SOL) and require the
epoch cap to be at least that amount.** This is a cap per referred player per
placement cohort, resetting when that player's next cohort begins. The
campaign-wide `budget_cap` remains a separate absolute ceiling on total
funding and payments. The UI and public terms should state: “A referred
wallet can earn its referrer at most 0.01 SOL for wagers placed in one
referral epoch. This limit resets each epoch; there is no lifetime
per-wallet cap. Actual awards may be lower or zero, and all awards share the
campaign's prefunded budget.” A lifetime cap cannot be silently inherited from V3 because
approving epochs in a different order would otherwise change awards. If a
lifetime limit is required, add an owner-campaign aggregate and enforce a
reviewed chronological finalization rule, including a bounded way to skip
epochs where that owner had no wagers. That is a separate ABI and liveness
review before launch.

Compute `fee_i` with a cap-aware checked helper before multiplying an
unbounded `u128` fee counter. The owner fee cap prevents a wallet that only
wins from receiving an award funded by other players' losses. Each owner's floor is computed
independently. There is **no second pass**
that redistributes rounding remainder, capped excess, or awards below the
minimum. Since owner volumes partition `V`, the sum of raw awards cannot
exceed `pool`; clipping and the threshold only reduce it. This makes each
claim calculable from two canonical accounts and prevents an owner from
changing another owner's entitlement. An owner with only refunded bets has
zero volume and a zero award, but still needs a one-time finalization marker
for the epoch's owner count.

The cap limits a single referred player. It does not stop one person from
using many wallets, or a referrer from referring linked wallets. The minimum
stake, rent cost, rate limits, and off-chain abuse review help operationally,
but neither an address nor an invite link proves unique human identity.

## Permissionless award and claim instructions

The source makes `open_referral_epoch_v4`, `publish_referral_epoch_v4`,
`finalize_owner_award_v4`, `claim_owner_award_v4`, and
`release_unallocated_epoch_v4` permissionless within their checked phases.
Publication takes an `expected_pool` assertion and computes the exact pool
and summary hash on-chain. An independent archival digest can be added in a
separate attestation instruction; it must never gate the mathematically
determined pool or claims.
Publishing still only accounts for finality under the program's slot rules;
the external digest is useful for review, not a substitute for on-chain
owner volume.

`finalize_owner_award_v4(epoch, owner)` is callable by anyone after
publication. It requires the canonical owner PDA, `owner.open_bets == 0`,
and status `Open`. The program computes `award_i` exactly from the immutable
published pool and volumes. For a positive award, it subtracts that amount
from `epoch.remaining_pool` and `escrow.epoch_pool_locked`, adds it to
`escrow.award_reserved`, stores the amount and marks `FinalizedPayable`.
For zero, it stores zero and marks `FinalizedZero`. Both paths increment
`epoch.finalized_owner_count` exactly once. No admin-chosen amount, recipient,
or volume is accepted. An event should contain the campaign, epoch, owner,
immutable referrer, volume, amount, and deterministic formula version.

`claim_owner_award_v4(epoch, owner)` is callable by anyone, including after
accrual is `Closing` or `Closed`. It requires `FinalizedPayable` and sends
exactly `owner.award_amount` from the escrow to the immutable stored
referrer pubkey. It subtracts `escrow.award_reserved`, adds `escrow.total_paid`,
and marks `Claimed` before the direct lamport transfer; Solana's atomic
transaction rollback restores all fields if any check or transfer fails.
There is no owner/referrer-supplied destination. Repeated claims fail because
the persistent owner PDA remains `Claimed`. A combined
`finalize_and_claim_owner_award_v4` can perform both transitions in one
instruction for a keeper or UI, using the same checks and tombstone.

Keep the escrow conservation invariant after *every* transition:

```
total_funded = available + potential_locked + epoch_pool_locked
             + award_reserved + total_paid + total_withdrawn
```

The escrow's actual lamports must additionally cover rent plus all unspent
buckets. The bankroll vault cannot fund a reward transfer. The claimant
pays transaction fees; account rent is paid on first tagged placement by the
player or an explicitly budgeted sponsor, outside reward principal.

## Dust, closeout, and funds that remain owed

Add `release_unallocated_epoch_v4`, callable by anyone after publication
when `finalized_owner_count == owner_count`. Since a canonical owner PDA is
created only by a real tagged placement and can finalize only once, this
proves every owner has a computed award without iterating on-chain. The
instruction moves `epoch.remaining_pool` from `escrow.epoch_pool_locked` to
`escrow.available`, sets the remainder to zero, and permanently marks
`unallocated_released`. This remainder is only floor dust, clipped excess,
and subminimum amounts. It must not include positive finalized awards:
those have already moved to `award_reserved`.

The existing `finish_referral_closeout_v4` may still mark the campaign
`Closed` after all bets and epoch publications finish, even while owner
finalization and claims continue. `withdraw_referral_surplus_v4` may transfer
only `available` to the immutable promotion funder. Newly released
unallocated funds can become `available` after close, but approved unpaid
awards in `award_reserved` remain claimable. Do not close the escrow, epoch,
or owner tombstones while either `epoch_pool_locked` or `award_reserved` is
nonzero. Do not add an admin sweep of those buckets.

If an owner is never finalized, their epoch's remaining pool stays locked;
if an award is finalized but never claimed, its reserve stays locked. This
preserves the user's economic right without a hidden expiry. A paid campaign
needs a keeper budget and public monitoring for these obligations. Any future
claim deadline or forfeiture rule requires explicit upfront terms, a new
policy/ABI review, and a separate consumer and legal assessment. It cannot
be introduced by changing a server-side setting after wagers accrued.

## Cost, abuse, and release gates

- One permanent owner PDA is added per referred player per populated cohort.
  The first tagged wager in that cohort pays its rent and extra compute;
  later wagers reuse it. Estimate exact rent from the final serialized size
  and current cluster rent before presenting a bet quote. The placement
  referrer is read-only and must be a matching funded, nonexecutable System
  account; the claim destination is mutable and constrained to that immutable
  referrer. The minimum award is at least zero-data rent so a referrer that
  drained their account can still receive a positive claim. On a small wager,
  this one-time rent can be material. Prefer an explicitly capped operator
  rent sponsor outside the reward escrow, with a signer on first placement;
  otherwise show the player's exact first-wager rent before signing. Never
  debit the epoch pool or house bankroll for account creation. Budget keeper
  fees for one publication, one owner finalization and claim per owner, and
  one remainder release per cohort.
- A malicious actor can create many wallets and minimum-stake tagged bets to
  increase owner-account rent and finalization work. Set an explicit checked
  `max_owners_per_epoch` policy bound, monitor approach to it, and make the
  V4 placement fail atomically once reached. Legacy nonpayable play remains
  available only as a clearly labeled alternative. Never leave a successful
  game bet whose settlement requires creating a missing owner account.
- Zero-award owners still count toward `owner_count`; a permissionless keeper
  must finalize them so dust can be released. If keeper throughput cannot
  process the worst-case count, lower the bound before campaign activation.
  Do not promise prompt claims based solely on a happy-path localnet test.
- Test settlement and refund after terminal accrual close; mixed winners and
  losers; an owner spanning multiple rounds in one cohort; all-refund and
  zero-pool cohorts; several owners with floor dust; cap and minimum
  boundaries; duplicate finalization/claim; forged owner/referrer/epoch
  accounts; a closed Bet; epoch publication with a pending Bet; account/rent
  exhaustion; near-maximum counters; and every escrow conservation step.
  Property-test `sum(award_i) <= pool` and conservation over random
  place/settle/refund/finalize/claim/release sequences.

## Migration and interface boundary

This is a V4-only design. V3 `Bet`/`PlayBet` and their tentative
settlement-slot referral policy remain nonpayable. The V3 archival placement
index cannot be reused as a V4 eligibility oracle: `BetV4` has a different
PDA, placement-cohort semantics, referrer tag, and payout policy. Give V4
receipts, campaign policy, epoch evidence, and award events new versioned
hash domains. The engine must decode and settle/refund `BetV4`; its V4
indexer should independently replay placements and terminal outcomes, then
compare its totals with the owner and epoch PDAs. Analytics should read the
finalized on-chain owner account, not infer payable volume from invite clicks
or wallet deposits.

The Rust source includes `ReferralEscrowV4` owner cap/minimum/owner-count
policy, the owner aggregate, and the payout instructions. Before a paid
deployment, regenerate and pin the final IDL and full ProgramData bytes;
integrate and test the engine and UI; replay both placements and terminal
settlements from independent finalized block sources; audit the on-chain
arithmetic, rent and liveness; and fund a keeper for every owner, including
zero-award tombstones. The source-only V4 archive currently proves canonical
placements and successful `open_round` receipts after the exact post-upgrade
activation slot. It can verify these receipts if the Round and BetV4 accounts
later close. A Round opened in the upgrade slot or earlier is outside this
proof domain, so all pre-upgrade open rounds must drain before V4 paid
activation. Persistent escrow, epoch, binding, and owner accounts must remain
readable until the complete terminal-settlement archive exists. Increasing
an already initialized Anchor account's data size is
not an implicit migration. If any draft V4 accounts have been used on a live
cluster, deploy fresh campaign and account versions with an explicit
migration rather than reinterpreting old bytes. The paid path remains gated
until independent contract, arithmetic, liveness, and archival audits pass.
