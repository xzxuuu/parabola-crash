# Referral campaign pause semantics

**Status: design decision for the staged referral ABI. No paid Devnet campaign is live.**

The later [V4 terminal closeout proposal](referral-v4-closeout-design.md)
uses a program-recorded placement tag and one-way close instead of a
resumable accrual pause. Its same-slot rule and placement-cohort accounting
would require a new policy and proof domain; this page still describes the
staged V3 gap and its verifier-only alternatives.

## What the current source does

`ReferralEscrow.active` is one mutable boolean. The admin can set it to either
value at any slot. The program requires `active = true` to publish an epoch or
approve an award. It allows an already approved award to be claimed while
paused, and allows the admin to withdraw unreserved surplus while paused.

The campaign index currently checks that an immutable on-chain referrer
binding predates the bet placement, and assigns a settled bet to the epoch
containing its settlement slot. It does **not** prove that the escrow was
active when the bet was placed. A bet placed during a pause can therefore be
included in a reviewed epoch after the admin resumes the campaign. A current
`active = true` account read cannot establish the historical state at
placement. The epoch evidence digest covers finalized blocks, but its current
eligibility calculation does not include a historical status proof.

There are two coherent rules. They must not be mixed in copy or accounting:

| Rule | Effect of pause | Evidence and tradeoff |
| --- | --- | --- |
| **Approval pause only** | Wagers placed while paused may remain eligible. New epoch publication and award approval stop until resumption; existing claims continue. | This matches the current contract and indexer, subject to other campaign gates. It is simple, but a hidden public offer during a pause does not tell an invitee whether the later admin review will reward that wager. A pause cannot terminate new eligibility. |
| **Placement-time eligibility** | A wager is eligible only if the escrow was active strictly before its placement and had not been paused at placement. A pause in a later slot does not disqualify that wager; it may settle after the pause. Same-slot changes make the placement ineligible. | This gives a useful stop boundary and preserves the terms visible to players at placement. It needs an immutable historical status record and an independent proof before a payable award. |

## Recommended launch rule

Use **placement-time eligibility**. A pause should stop *new* eligible
placements at the pause slot, including placements in the same slot. An
activation should begin eligibility in the following slot. If several status
changes occur in one slot, no placement in that slot qualifies. A placement
made in an earlier active slot can qualify after it settles, even if the
campaign is paused by then. The bet still needs a binding finalized before
placement and must satisfy the settled-volume, fee, funding, cap, and review
rules. An invite click, wallet deposit, or unsettled bet earns nothing.

Before deploying the staged referral ABI, add an append-only
`ReferralStatusChange` account for each successful admin activation or pause.
Its PDA should derive from the escrow and a strictly increasing transition
index. It should store the escrow, index, active value, and `Clock.slot`;
`ReferralEscrow` should store the total transition count. Do not allow a
no-op transition. Initial state is inactive. The permanent accounts avoid
reconstructing campaign status from an unbounded range of transaction logs
and prevent a later resume from erasing a pause. They cost rent per status
change, which should be infrequent.

For each epoch closure and operator approval, independently fetch the
finalized escrow transition count and every indexed status PDA from two
independent RPC providers. Check the program owner, discriminator, PDA seeds
and bump, exact index sequence, campaign escrow, nondecreasing slots, and
alternating state. Missing accounts, provider disagreement, or a changed
program fingerprint must fail closed. For each referred wager, take the last
transition with `effective_slot < placement_slot`. Require it to be active,
and reject a placement if **any** transition has
`effective_slot = placement_slot`. This conservative one-slot boundary avoids
relying on within-slot transaction order. A status transition after
placement cannot retroactively change its eligibility.

Include the verified transition sequence and each eligible placement's
status interval in a versioned epoch evidence digest. Recheck it in the
independent operator before publishing or approving an award. Bump the policy
and digest domains when changing this rule; an old digest must never be
accepted under new semantics. The program still cannot reconstruct closed
Bet accounts by itself: the admin's epoch and award attestations remain a
trust boundary, and independent replay is the off-chain control.

The current `active` flag can continue to halt new epoch publication and
approval during a pause. Claims already reserved on-chain remain callable.
After resumption, the operator may close a past epoch and approve a wager
placed before the pause, but must exclude wagers placed in the paused
interval. The UI should label verified settled volume as **provisional**;
only an on-chain reserved award is claimable. A paused campaign should state
that approvals are suspended and show any claimable awards. Do not promise a
bonus from URL visits or from playing during a pause.

Unreserved funds can currently be withdrawn while paused, including funds
that an unclosed epoch might otherwise need. Before a public paid campaign,
the withdrawal policy should protect every eligible pre-pause epoch until it
has been closed and its awards reserved or explicitly rejected with a public
reason. An operational promise alone is weaker than an on-chain liability
reserve. Do not market provisional volume as an owed SOL balance under the
current withdrawal rule.

## Alternatives and verification cost

A no-contract-change implementation could replay every finalized program
status instruction from campaign initialization through each placement,
including successful CPI outcomes. It would need complete archival history
from independent providers and precise transaction ordering. Missing or
truncated invocation logs can make a CPI outcome ambiguous, so the replay
must fail closed. That increases closure latency and RPC dependence as the
campaign ages. The append-only status accounts are the safer choice while
the V3 ABI is still staged, provided the account design and rent are audited.

At minimum, local-validator and independent-replay tests should cover:

- Activate, place, pause, then settle: the placement stays eligible.
- Pause, place, resume, then settle: the placement stays ineligible.
- Place in an activation or pause slot: the placement is ineligible.
- Multiple changes in one slot, a missing or forged status PDA, RPC
  disagreement, and a changed executable: closure fails closed.
- Approval while paused fails; an already approved claim succeeds; resumption
  allows a valid pre-pause award without reviving paused placements.
- A surplus withdrawal cannot silently turn provisional eligible volume into
  an advertised payable balance.

**Release gate:** keep paid rewards disabled until this semantics is selected,
implemented consistently in the program, indexer, operator, tests, public
terms, and Invite page, then byte-verified on the target cluster.
