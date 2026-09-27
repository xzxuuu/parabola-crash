# Referral settled-volume campaign V2

**Status, 26 September 2026:** invite links and signed wallet messages track
Devnet activity. Monetary rewards remain **disabled**. A separate on-chain
escrow, immutable binding, epoch awards, and permissionless claim worker now
exist in source and local tests, but are not deployed to the live Devnet
program. There is no public commission offer or Mainnet payout. See the
[payout operations runbook](referral-payout-operations.md) for activation and
recovery gates.

## Eligibility

An invitee opts in for a *payable* campaign through a one-time on-chain
`ReferralBinding` account, signed by that wallet. Its saved referrer is
immutable; its on-chain slot must be strictly before each eligible wager's
placement slot. The wallet pays the binding account rent and network fee. A
handle resolves to the same wallet as a full-address `/?ref=` link. A URL
visit alone never binds a wallet. The earlier off-chain message binding
remains useful for nonpayable Devnet activity tracking but is not a monetary
eligibility proof.

Eligible volume is the actual stake of a **finalized, successfully settled**
Bet or PlayBet in a revealed Crash round. Wallet-funded and Play Balance
wagers use the same rule. Both winning and losing settled wagers count;
cancelled rounds, timeout refunds, unresolved bets, deposits, withdrawals,
and LP stakes count as zero. A browser-reported bet signature is not a
settlement proof. The verifier must derive the owner, vault, round, stake,
settled status, and bet PDA from the configured on-chain program rather than
accepting client-supplied amounts or referral identities.

Deposit rewards were rejected because the same SOL can be withdrawn and
cycled through wallets. Settled wagering is real game activity, but volume
alone does not prove a separate person or operator revenue. Linked-wallet
and wash wagering still require review.

## Economic rule

The closed pilot computes an **epoch-wide, pro-rata pool**. For one finalized
slot interval, let `V` be eligible referred settled stake, `F` be protocol
fees actually collected in that interval, and `E` be protocol fees accrued by
all losing settled wagers in that same interval. The vault's immutable fee
rate is applied with integer floor division to each loss, matching the
contract. All three amounts come from verified chain state or events. The
tentative integer rule is:

```
pool = min(floor(V × volume_rate), floor(F × fee_allocation),
           floor(E × fee_allocation),
           conservatively_proven_prefunded_escrow_budget, epoch_cap)
invitee_award = min(floor(pool × invitee_volume / V),
                    remaining_per_invitee_cap)
```

The `V = 0` case produces no award. A collection of fees accrued in an earlier
epoch cannot enlarge this epoch's pool beyond fees earned here; collecting
too little in the current interval can still reduce its pool. Each nonzero
invitee award is credited to their immutable referrer. Integer division rounds down; any residual and
cap-clipped amount stays in the promotion budget. An award below the
policy's immutable `min_award_lamports` remains unallocated too; individual
award accounts and transaction fees can cost more than tiny commissions.
There is no automatic redistribution. The campaign policy fixes epoch slots,
rates, minimum award, and caps before the period opens. The ledger verifies
that prefunding existed by the epoch end and subtracts all finalized surplus
withdrawals conservatively when their exact historical slots are unavailable;
the public campaign remains closed until a complete finalized index proves
every settlement in that interval. Publish the exact epoch boundary,
fee-collection proofs, earned-fee calculation, volume snapshot, caps, and
late-proof rule before enabling rewards. No reward accrues merely because a deposit arrived or a bet
was placed.

This design avoids making a particular referrer's payout depend on whether
their own invitee lost: winning and losing settled wagers both add eligible
volume. The current contract accrues a protocol fee only on losing stakes,
so a reward pool cannot be inferred from total wager volume, expected house
edge, pending fee accrual, or staker profit. A program fee must first be
collected and a separately budgeted promotion amount funded into the
`ReferralEscrow` PDA by the vault's configured fee recipient. Player balance,
unsettled stakes, staker NAV, the house vault, and the operator bond are not
promotion funds. PARA is unnecessary for the referral system. An invite never
changes game odds, inclusion order, or cashout priority.

Candidates, reviewed awards, and payments are distinct states. A human-reviewed
candidate stays `pending` in the ledger until its matching on-chain award PDA
is finalized and reconciled. `pending`, `approved`, `rejected`, and `paid` must
never be collapsed into a single “earnings” figure. Pending values are not
withdrawable. On-chain approval creates an award PDA and reserves its exact
amount. Anyone may then claim it for
the immutable referrer, including while new approvals are paused. A paid
record requires a finalized claim transaction and a claimed award PDA.
The account remains as a replay tombstone. SQLite review state alone is not
proof of custody or payment.

## Proof coverage

The current Invite activity tracker uses browser-submitted, confirmed
wallet-bet signatures. A closed tab can omit a wager, and a reported bet can
still be unsettled. Its volume is therefore **reported activity**, not
campaign-eligible settled volume or payable commission. A missing signature
can be submitted manually to repair that activity counter only.

The closed campaign needs a durable finalized-chain indexer for both Bet and
PlayBet settlements. The current bounded verifier replays finalized produced
blocks from a published start slot rather than relying on currently open Bet
accounts. It must checkpoint or replay on restart,
reconcile account and transaction facts, and prevent duplicate credit by
program, network, bet PDA, and settlement instruction identity. Current bet
accounts can be closed for rent, so scanning current accounts alone cannot
reconstruct lifetime history. RPC gaps, retries, and reorgs must not create
extra awards. Its completeness claim still depends on the archival RPC's
block coverage; an independent provider and persistent reconciliation are
required before public rewards. Fee collection likewise needs independently
checked vault-to-fee-recipient proof for each epoch. The operator may pause
new accrual while preserving all recorded proofs and obligations.

A signed dashboard may show the referrer their own joined wallets, reported
bets, finalized settled bets and volume, closed-epoch pool allocation,
review states, and verified paid SOL. It must distinguish all those facts and
must not expose invitee addresses, private identity data, or another
referrer's records. No public endpoint should create, approve, or pay awards.

## Abuse and launch gates

- The same-wallet self-referral check is insufficient. Review wallet
  clusters, recycled funding, abnormal play, duplicate identities, and
  operator accounts under clear, appealable eligibility terms.
- Set age, jurisdiction, consent, responsible-gambling, and marketing rules
  before a real-value campaign. Review must not hold a player's deposited
  principal or ordinary winnings hostage.
- Independently audit settlement and refund exclusion, the closed-epoch
  calculation, fee-collection proofs, cap and rounding order, treasury
  custody, unique payouts, pause and recovery, and indexer replay.
- Keep the Devnet reward status **off** until the reviewed escrow build is
  deployed, its ProgramData and IDL are pinned, the index and claim path pass
  target-cluster testing, and campaign terms are published. Mainnet needs
  separate legal and operational approval; this document is no promise of
  launch.

The [Dutch gambling authority's bonus guidance](https://kansspelautoriteit.nl/eisen-bonussen)
treats bonuses and loyalty programs as advertising and restricts play-linked
incentives. Its [affiliate guidance](https://kansspelautoriteit.nl/prioriteit-geven-aan-de-periferie)
holds the operator responsible for affiliate advertising. These are
jurisdiction-specific launch constraints, not a conclusion that a campaign
is permitted elsewhere.
