# V4 referrals with popup-free Play Balance

**Source-only implementation and remaining release plan, 27 September 2026.**
The contract now has a separate `PlayBetV4` path, and the source engine has
mixed direct/Play settlement adapters and a dual-provider receipt archive.
These are not wired into the live V2 gateway or relay. Parabola's main play
experience uses a prefunded `PlayAccount` and scoped session key, so a paid
campaign cannot promise rewards for Play Balance volume until exact-version
routing, integration, operations, and independent review are complete.

## Contract path

The source has a separate `PlayBetV4` PDA and four game instructions: place,
request cashout, settle, and refund. A fifth instruction closes a terminal bet after
the existing retention period and returns account rent to its saved sponsor.
Keep the V2 `PlayBet` account and entrypoints intact so open V2 positions
remain settleable across a coordinated upgrade.

At placement, validate the existing `PlaySession` delegate, expiry, stake and
cumulative limits, as V2 does. The player identity is always `PlayAccount.owner`,
not the delegate or fee sponsor. Require that owner's immutable
`ReferralBinding` from a strictly earlier slot, the exact active V4 router and
campaign, the placement epoch, and the funded System-wallet referrer. Use the
same canonical `OwnerEpochVolumeV4` PDA as direct V4 wagers. The sponsor pays
first-wager owner-PDA rent and `PlayBetV4` rent; it never receives a referral
award. The player must see this sponsored route and any referral terms when
authorizing a session. The delegated key must remain unable to withdraw the
Play Balance or change the binding.
The owner-volume PDA is permanent, whereas PlayBetV4 rent is reclaimable only
after retention. The V4 relay must quote **both** rents on an owner's first
wager in each epoch, reserve its sponsor balance for them, and cap unique-owner
rent spend. A small minimum wager alone does not bound Sybil-created owner
accounts. The campaign operator needs an explicit subsidy and recovery policy
before this path can be enabled publicly. The required limits and durable
reservation rules are in [the V4 sponsor rent policy](referral-v4-sponsor-rent-policy.md).

Move stake from `PlayAccount.balance` into the bankroll vault and reserve the
maximum payout and referral liability in **one instruction**. If campaign
budget, owner-count, session, or risk checks fail, no stake moves. The server
must not silently resubmit the wager through an untagged legacy instruction.
It may offer a clearly labeled non-eligible wager for the player to choose.

Cashout records the slot where the signed request lands on-chain, using the
same multiplier schedule as direct V4 and V2 Play Balance. Settlement after
reveal credits a win back into the player's `PlayAccount`; a loss adds that
bet's protocol fee to both epoch and owner V4 counters. A cancelled-round
refund credits the PlayAccount and removes the referral pending stake and
reserve without creating volume. The exact escrow conservation invariant and
owner-award formula must be identical for direct and Play Balance V4 wagers.

## Engine and archive

The source-only mixed settlement planner scans both legacy and V4 bet kinds,
checks the outstanding count, and prepares version-specific terminal
instructions. A source-only sender now durably journals one signed batch
before transport and reuses its exact bytes after ambiguous sends. It is not
connected to the live controller and has no archival resolution for expired
unknown attempts. A production gateway still needs operator integration,
transaction recovery, and a coordinated
four-generation scan before a new round opens. It must keep V2 settlement
available until every pre-upgrade V2 bet is terminal. A V4 Play Balance
session may sign placement and cashout without another Phantom popup, but the
V2 relay's sponsor limits do not cover V4 permanent owner rent. V4 sponsorship
stays disabled until its separate limits and durable accounting pass review.
Network inclusion still determines the cashout quote.
The [V4 cashout inspector](../apps/engine/src/referral-v4-cashout-inspector.ts)
now checks a delegate-signed, sponsor-unsigned request against the exact
candidate IDL, account PDAs, signer flags, and bounded fee policy. It is
source-only. A [dual-RPC chain quote](../apps/engine/src/referral-v4-cashout-quote.ts)
also checks code, PlayBet and session state, sponsor fee capacity, blockhash,
and remaining flight slots. Durable cashout fee accounting in the same
sponsor journal, an exact-byte sender, and receipt reconciliation still need
to be connected before the popup-free V4 cashout route can be offered.
The [cashout latency plan](v4-cashout-fast-path.md) explains why the full
dual-RPC quote must be prepared before the click.

The V4 archive must parse both direct and PlayBalance placement and terminal
instructions and reconcile their combined volume/fees to the **same**
`OwnerEpochVolumeV4` and `ReferralEpochV4` accounts. A closed PlayBetV4 must
remain auditable from durable signed receipts. A dropped or contradictory
receipt fails the external replay; it cannot change an on-chain award.

## Tests and release gate

The mixed direct/Play localnet test now covers owner attribution, a win, a
loss, cancellation, cashout authority and cutoff, session revocation/expiry,
publication, and claim. Focused V2 Play Balance and direct V4 regressions
pass against the rebuilt localnet program. A post-retention sponsor rent credit
is still unverified: the local validator on this macOS host panics while
warping past 216,000 slots. The Devnet-key ELF and IDL are staged only; live
gateway, relay, and UI routing are not implemented for V4.

- Exercise a referred Play Balance win, loss, cancelled round, cashout cutoff,
  session expiry/revocation, sponsor rent return, and a mixed direct/Play
  owner in one epoch. Verify exact owner and epoch counters after each terminal
  instruction and one finalization/claim per owner.
- Reject mismatched owner, referrer, campaign, epoch, delegate, sponsor,
  rent payer, and player balance accounts. Reject fallback that would make an
  apparently eligible wager nonpayable.
- Simulate relayer restart after placement and after reveal. Verify every bet
  becomes terminal without another user signature and the archive still
  reconciles after Bet rent recovery.
- Load-test epoch owner-account initialization, compute units, RPC scanning,
  keeper lag, fee sponsor spend including permanent owner-PDA rent, and
  long-campaign archive recovery with the
  exact binary and IDL proposed for deployment.

Until those checks, public UI and terms should say that invite activity has
no payout. Source-only tests do not make Play Balance wagers eligible on Devnet.
