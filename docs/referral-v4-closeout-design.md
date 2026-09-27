# Referral V4: wager cohorts, awards, and one-way closeout

**Source-only design and implementation, 27 September 2026. No paid V4 campaign is deployed or offered.** The V3 Devnet staging ELF and IDL remain unchanged. This document describes the new Anchor source path in `programs/crash_bankroll/src/lib.rs`; [the award design](referral-v4-awards-design.md) gives the exact allocation and claim rules. The V4 source and localnet tests do not establish readiness to handle public funds.

## Payable scope

Only wagers placed through the separate source-only `place_referral_bet_v4` or `place_referral_play_bet_v4` instructions enter a V4 campaign. A URL visit, deposit, legacy `place_bet`, or legacy Play Balance `place_play_bet` does not. Legacy instructions remain callable and do not touch V4 escrow counters. The UI must identify those wagers as ineligible; a paid offer covering both funding modes requires reviewed V4 routing and deployment. The Play Balance contract path exists in source, but no live V4 browser or relay route is enabled.

An on-chain `ReferralBinding` must have been created in a prior slot. At V4 placement, the program checks the binding owner and immutable referrer, the canonical active router, the current placement epoch, and escrow headroom. The referrer must be supplied as a read-only, nonexecutable, rent-funded, empty-data System wallet account matching the binding. The claim instruction later requires that recipient writable. Known house/program-account aliases, including the escrow source, are rejected. This prevents a wager from knowingly creating a positive award to a reserved readonly program address or to its own payment source. A recipient can later alter its account status or drain its balance; the minimum award is therefore at least the zero-data rent floor, and a paid launch still needs an explicit recipient registration and recovery policy for residual liveness risk.

A V4 wager stores the escrow, placement epoch, player, and referrer in its own `BetV4` PDA. The owner/epoch attribution cannot be changed by later cashout, settlement, refund, campaign close, or Bet rent recovery. V4 placement remains a direct wallet transaction; its separate client and engine path is not yet available to players.

## Cohorts and backing

Epochs are **placement cohorts**: a wager remains in the epoch where it was placed even if it settles after accrual closes. An epoch account is opened by any payer before its first wager. During Funding only epoch 0 can be opened before the start slot; during Active only the current or next epoch can be opened. Empty epochs never need publication. This avoids an unbounded sequence of empty accounts during closeout and removes admin absence as an epoch-opening bottleneck.

At placement, the escrow locks a provisional `ceil(stake × volume_bps / 10_000)` reserve, bounded by `max_epoch_award`. The increase in the epoch's locked maximum moves escrow funds from `available` to `potential_locked`. A missing binding, recipient, epoch, campaign, or reserve causes the V4 bet to fail atomically. A player may explicitly choose a legacy, nonpayable wager afterward. No V4 referral obligation is attached to a wager that fails placement.

For each player who makes a V4 wager in an epoch, placement creates a permanent `OwnerEpochVolumeV4` PDA keyed by escrow, epoch index, and player. It saves immutable owner/referrer identity, pending stake, settled stake, owner-earned protocol fees, open bet count, award amount, and finalization/claim status. The first wager funds its rent; later wagers in that epoch reuse it. The epoch tracks the sum of pending and settled stake, fee accrual, owner count, open bet count, gross provisional reserve, locked maximum, and pool. Placement checks that `settled_volume + pending_stake + new_stake <= u64::MAX` for the epoch and owner before accepting the bet. Terminal settlement converts pending stake to settled stake in both accounts and adds the losing bet's protocol fee to both; refund removes pending stake and provisional reserve without creating payable volume or fees. This prevalidation keeps an accepted bet from becoming impossible to settle because its referral volume counter overflows.

After the epoch ends, its finality delay passes, and all its bets have settled or refunded, anyone may publish the exact program-computed pool:

```
pool = min(floor(epoch_settled_stake × volume_bps / 10_000),
           floor(epoch_earned_fees × fee_allocation_bps / 10_000),
           max_epoch_award, locked_max)
```

`epoch_earned_fees` covers only losing V4 cohort wagers. It is an accrued-fee ceiling, not proof that those fees were collected into the promotion escrow. The escrow is funded separately by its immutable promotion funder; neither the bankroll nor another campaign backs claims. The publish instruction rejects a supplied `expected_pool` that differs from this calculation. It no longer accepts an admin-supplied evidence digest. Instead it saves `summary_hash = SHA256("PARABOLA_REFERRAL_V4_SUMMARY_V1" || escrow || epoch_index || end_slot || policy_hash || settled_volume || earned_fees || locked_max || pool || owner_count)`, with integers encoded little-endian. This is a reproducible on-chain summary commitment, not an independent archive attestation.

Publication moves the exact pool to `epoch_pool_locked` and returns only the mathematical excess to `available`. It decrements the escrow's count of populated, unpublished epochs. No admin can select a different pool or skip an epoch that received V4 wagers.

## Award and claim liability

The escrow policy fixes `min_award_lamports`, `per_owner_epoch_cap`, and `max_owners_per_epoch` on initialization, with `minimum >= Rent::minimum_balance(0)`, `minimum <= owner cap <= max_epoch_award`, and a bounded owner count. For owner `i`, anyone may finalize once from its canonical permanent PDA:

```
raw_i       = epoch_volume == 0 ? 0 : floor(pool × owner_volume_i / epoch_volume)
owner_fee_i = floor(owner_earned_fees_i × fee_allocation_bps / 10_000)
clipped_i   = min(raw_i, per_owner_epoch_cap, owner_fee_i)
award_i     = clipped_i < min_award_lamports ? 0 : clipped_i
```

An owner with only winning or refunded V4 bets has zero owner-earned fees and therefore no award, even if the cohort pool is positive. The owner fee cap prevents that owner from taking a pro-rata share funded solely by other players' losing fees. It does not prevent a person from using many wallets or referring their own wallets; a paid campaign still needs reviewed anti-abuse terms and controls. The cohort-wide pool and owner-specific cap use checked integer arithmetic; no admin supplies player volume, recipient, or award amount.

Positive finalization moves the award from `epoch_pool_locked` to `award_reserved`. Zero finalization still writes a permanent tombstone and increments the finalized-owner count. Anyone may claim a positive award, including after closeout, but the program sends SOL only to the referrer saved at first wager placement. A claimed status blocks replay. Once every real owner has a finalization tombstone, anyone may release the epoch's remaining pool (floor dust, clipped excess, and amounts below the minimum) to `available`. The release can run once; it cannot touch `award_reserved`.

After every transition, the escrow must satisfy:

```
total_funded = available + potential_locked + epoch_pool_locked
             + award_reserved + total_paid + total_withdrawn
```

Actual escrow lamports must cover rent plus the four unspent buckets. `withdraw_referral_surplus_v4` transfers only `available` to the immutable promotion funder, so an unpaid award remains backed even if the funder withdraws the entire surplus. There is no expiry or admin sweep of a pending claim.

## Campaign phases and exits

`Funding → Active → Closing → Closed` is the normal path. An admin can cancel an unactivated Funding campaign directly to Closed before or after its start slot, only when every liability counter is zero. After a missed start, anyone can also expire it permissionlessly under the same zero-liability check. Its funded principal then becomes withdrawable to the original promotion funder. Activation requires a funded escrow and ready epoch 0 before the start slot; the router accepts only one active V4 campaign at a time.

`close_referral_accrual_v4` is admin-only and one-way. It unlinks the router, preventing new tagged wagers. Bets placed before it, including earlier in the same slot, retain their immutable cohort rights and can settle/refund afterward. There is no pause-and-resume that could retroactively change eligibility. A new promotion needs a new campaign ID and funding.

`finish_referral_closeout_v4` is permissionless and requires Closing plus zero open wager, unpublished populated-epoch, and provisional-liability counters. It marks Closed even if some owners are not yet finalized or claimed; their pool or award reserves stay locked and usable by the permissionless award/claim instructions. `withdraw_referral_surplus_v4` is permissionless but can send only to the saved promotion funder and only from `available`. A lost admin key therefore does not block deterministic closeout or delivery of surplus after accrual has already closed. The initial one-way `close_referral_accrual_v4` itself remains admin policy discretion.

## Migration and launch gates

The isolated `BetV4`, escrow, epoch, router, and owner accounts preserve V2/V3 Bet/PlayBet layouts and existing close handlers. An in-place layout extension of legacy Bet/PlayBet would strand even settled old accounts that still need their rent reclaimed. Existing V3 bindings may be read under V4 only after the V4 placement checks pass. Historic legacy wagers cannot be made payable retrospectively. A separate program ID or full migrated entrypoint is needed if public terms are to cover every wager rather than only explicit V4 direct-SOL wagers.

This source path is **not a public paid-referral launch**. Before activation, the engine must independently discover, settle, and refund all four bet generations; the archive/indexer must replay V4 placements and outcomes from finalized providers; the UI must route eligible wagers and display permanent owner/award status; deployment bytes and IDL must be pinned and reviewed; and the final contract must receive independent economic and adversarial audits. The [Play Balance V4 plan](referral-v4-play-balance-plan.md) covers the implemented source-only popup-free route and its remaining sponsorship and recovery gates. The revised admin/funder model still needs a tested [mainnet custody path](v4-custody-migration.md) with a production governance controller. Referrer registration/recovery, fee provenance, Sybil/self-referral policy, exact keeper and first-wager account-rent costs, and consumer-facing terms remain open product decisions. Do not treat passing localnet accounting tests as authorization to deploy or market paid rewards.

The one-way close remains the simpler liability boundary. A resumable pause would require immutable transition history, slot-order proofs, rules for each paused interval, and reserve behavior across reopening. V4 uses a new campaign for a new accrual period.
