# Crash Bankroll program

This Anchor program holds SOL in the `vault` PDA and issues accounting shares to
stakers. It accepts player wagers, records wallet-signed cashout requests, and
settles after a publicly verifiable seed reveal and future-slot hash capture.

The default program ID in this repository is an **insecure localnet fixture**.
Its keypair is intentionally tracked under `tests/fixtures` for reproducible
local validator tests. Never deploy or fund this key on a public network.
`cargo build-sbf --features devnet` embeds a separate devnet ID whose private
key is stored under ignored `target/devnet`. The devnet setup script keeps that
binary out of `target/deploy`, preserving the default localnet build. Any
real-money deployment needs a new controlled program key, upgrade authority
policy, and independent security review.

## Accounts and PDA seeds

| Account | Seeds | Purpose |
| --- | --- | --- |
| `Vault` | `['vault']` | SOL custody, shares, liabilities, bond, chain head |
| `ExitGuard` | `['exit_guard', vault pubkey]` | Next round's earliest slot after LP exit window |
| `Position` | `['position', staker pubkey]` | LP shares |
| `Round` | `['round', round ID as LE u64]` | Commitment, entropy, revealed seed, result |
| `Bet` | `['bet', round pubkey, player pubkey, nonce as LE u64]` | Stake, maximum payout, signed cashout, settlement |
| `ReferralBinding` | `['referral_binding', owner pubkey]` | One-time wallet-signed referrer and binding slot |
| `ReferralEscrow` | `['referral_escrow', SHA256(UTF8('PARABOLA_REFERRAL_CAMPAIGN_V1:' + campaign ID))]` | Separate SOL promotion budget and liabilities |
| `ReferralEpoch` | `['referral_epoch', escrow pubkey, epoch index as LE u64]` | Admin-attested finalized index digest and pool limit |
| `ReferralOwnerTotal` | `['referral_owner', escrow pubkey, invitee owner pubkey]` | Cumulative per-invitee cap |
| `ReferralAward` | `['referral_award', escrow pubkey, epoch index as LE u64, invitee owner pubkey]` | Exact approved claim and permanent replay tombstone |

`initialize_vault(operator, fee_recipient, first_seed_commitment, protocol_fee_bps)`
creates the global vault. The admin must sign as the program's current
Upgradeable Loader ProgramData upgrade authority. The instruction requires the
ProgramData account derived from the deployed program ID, and Anchor checks
that account's loader ownership and type. Any other initializer fails.
Immutable programs without an upgrade authority cannot initialize with this
build. The operator funds a bond with `fund_operator_bond(amount)`. The protocol
fee cannot exceed 50 basis points of a *losing stake*.

The admin also calls `initialize_exit_guard` once. A fresh vault can open its
first round immediately. An existing vault being upgraded receives a 50-slot
exit window. The guard may be created while an older round is active; its final
settlement or refund starts a new window. `open_round`, `settle_bet`, and
`refund_bet` require the guard, so an absent guard fails closed.

For local verification, run `npm run test:contract`. The wrapper restores the
public fixture program key, builds the program and tracked IDL, then starts a
fresh upgradeable local validator with the test wallet as upgrade authority.
It selects unused RPC and faucet ports and stops only its own validator. The
integration test rejects an unauthorized initializer and checks the captured
entropy against the exact `end_slot + 1` SlotHashes entry.

The referral escrow and on-chain binding are **source and localnet only**. They
are not in the current Devnet binary or the checked-in public IDL. Run
`CONTRACT_TEST_FILE=tests/contract-referral.localnet.test.mjs
CONTRACT_TEST_USE_GENESIS_MINT=1 bash scripts/test-contract.sh` to build a
generated IDL under ignored `target/idl` and exercise the new path. Do not
expose monetary rewards in the app until a new binary, IDL, indexer, and
escrow readiness proof are all deployed and independently verified.

### Referral promotion escrow (pending Devnet upgrade)

`bind_referrer(referrer)` costs one wallet-approved transaction and creates an
immutable `ReferralBinding` PDA. It stores `Clock.slot`, the invitee wallet, and
the referrer. The signer pays its account rent. Neither a URL visit nor an
off-chain signature creates a payable binding. To count a wager, the finalized
indexer must verify the binding existed **before the wager placement slot**.
The program checks binding owner/referrer equality when an award is approved
and that the binding predates the published epoch end. Historical wager proof
and binding-before-placement remain an indexer and admin responsibility.

The vault admin creates a `ReferralEscrow` for the domain-separated SHA-256
campaign ID above and an
immutable policy hash, future start slot, epoch length, minimum award,
per-invitee cap, epoch pool cap, and lifetime funding cap. It starts paused.
`fund_referral_escrow(amount)` transfers real SOL from the vault's configured
fee recipient into this separate PDA; only that recipient can sign funding.
The house vault is not an account in funding, approval, or claims. The escrow
counts only transfers through its funding instruction; unsolicited lamports
cannot be credited as campaign budget. Funding, reservations, payments, and
surplus withdrawals obey
`total_funded = available + reserved + total_paid + total_withdrawn`.
The program also checks that physical escrow lamports always cover rent plus
`available + reserved`.

While active, the admin publishes each completed epoch in order, including
zero-pool epochs. Each `ReferralEpoch` records the independently reproducible
evidence digest and an admin-attested pool at most the immutable epoch cap.
Publication requires `Clock.slot > epoch_end + 32`; this slot delay alone does
not prove finalized-chain completeness. Admin-signed
`approve_referral_award(epoch_index, owner, referrer, settled_volume_lamports,
amount)` creates one persistent award PDA per invitee and epoch. The program
requires an exact on-chain binding, a positive volume, the immutable minimum
award, remaining per-invitee and epoch caps, and available funded SOL. It moves
`amount` from available to reserved. The award hash is computed on chain as:

```
SHA256(
  ASCII("PARABOLA_REFERRAL_AWARD_V1") || campaign_id_hash[32] || policy_hash[32] ||
  epoch_index_le_u64 || owner_pubkey[32] || referrer_pubkey[32] ||
  settled_volume_le_u64 || amount_le_u64 || epoch_evidence_digest[32]
)
```

Anyone can call `claim_referral_award` and pay its transaction fee. It sends
the exact reserved amount to the immutable referrer address, marks the award
claimed, and retains the account as a replay tombstone. Pausing the campaign
never blocks existing claims. After pausing, the admin can authorize only the
unreserved surplus to return to the immutable vault fee recipient that funded
the campaign; the rent floor and approved claims stay
locked. Program upgrades remain a governance trust assumption and can change
these rules, so a production escrow needs controlled upgrade authority.

The admin pays `ReferralEpoch`, `ReferralOwnerTotal`, and `ReferralAward` PDA
rent from its own wallet, not promotion escrow. At the current localnet rent
schedule their data sizes/rent are respectively 105 bytes/1,621,680 lamports,
81 bytes/1,454,640 lamports, and 170 bytes/2,074,080 lamports. The wallet
pays 1,454,640 lamports for its 81-byte binding. Escrow itself is 266 bytes
and 2,742,240 lamports, admin paid. The example pilot sets a 5,000,000-lamport
minimum award so permanent award/owner proof rent does not exceed the payout.
These amounts must be measured again on the target cluster before setting a
real campaign policy. Small calculated amounts below the minimum are not
claimable; the published policy must state how they remain in the budget.

Before a program release, also run `npm run test:contract:executable-recipient`
as a separate local validator gate. It places Bets from funded signers,
redeploys their addresses as executable accounts, and verifies that a positive
settlement, a timeout refund, and Bet rent reach each saved player address.
The wrapper uses the generated localnet IDL and a genesis-funded test wallet;
it does not update the checked-in IDL for the deployed Devnet program.

## Round lifecycle

1. The operator calls `open_round(round_id, start_slot, duration_slots)` 10 to
   150 slots before `start_slot`. Duration is 10 to 300 slots. The upper lead
   bound stops a far-future self-bet from locking LP withdrawals indefinitely.
   The round copies the vault's `next_seed_commitment`. Only one round can be
   open at a time, and the ExitGuard deadline must have passed.
2. Players call `place_bet(nonce, stake, max_cashout_bps)` before `start_slot`.
   Stake is 0.01 to 10 SOL. The target ceiling is at least 10,103 bps and at
   most the multiplier reachable by that round's end slot (310,000 bps for a
   300-slot round). The crash point itself is capped at 1,000,000 bps.
   A round accepts at most 4,096 bets so permissionless settlement scans remain
   operationally bounded.
   The operator's bond must cover **all** outstanding maximum payouts.
3. During flight, a player calls `request_cashout` from their wallet. The
   program records `Clock.slot` and derives the requested multiplier from
   `elapsed = slot - start_slot`:

   `min(1_000_000, 10_000 + 100 × elapsed + 3 × elapsed²)` basis points.

   A request is possible for elapsed slots 1 through `duration_slots`. It must
   not exceed the wager's chosen ceiling. The on-chain inclusion slot, rather
   than browser click time, determines this multiplier.
4. **After** all valid cashout slots, anyone calls `capture_entropy` with the
   canonical SlotHashes sysvar. The program copies the hash for **exactly**
   `end_slot + 1`; it cannot be captured before that slot completes. Capture
   must happen no later than `end_slot + 1 + 450`. SlotHashes keeps up to 512
   entries, so this cutoff leaves a 62-slot retention margin. Missing or skipped
   target slots cannot be replaced with a later, operator-chosen slot. No
   participant, including the operator, can calculate the result during the
   valid cashout window unless
   they can predict or influence the future target slot hash.
5. After entropy capture, anyone who knows the seed calls `reveal_round(seed)`. The
   program requires `SHA256(seed) == seed_commitment`, computes and stores the
   crash point, stores the seed, and sets the next chain commitment to that
   seed. The chain is a reverse SHA-256 chain whose initial head is committed
   when the vault is initialized. Anyone calls `settle_bet` for each wager. A
   requested cashout wins when its multiplier is at most the crash point.
   Bets without a cashout request lose.
6. If no reveal is recorded by `end_slot + 1 + 450 + 160`, anyone can call
   `cancel_round` starting at `end_slot + 612`. The 160-slot grace period starts
   after the last valid capture slot, including when a hash was captured earlier.
   The operator forfeits the round's entire maximum payout reserve from the
   bonded amount. Anyone calls `refund_bet` for each wager:
   recorded cashout requests receive their requested payout from the slashed
   collateral, and bets without a request receive their stake. Opening another
   round then requires the admin to call `rotate_seed_chain` with a new public
   commitment.

## Outcome and house edge

All concatenations are raw bytes. `round_id` is little-endian `u64`.

```
digest = SHA256(ASCII("CRASH_V1") || seed[32] || end_plus_one_slot_hash[32] || round_id_le_u64)
x = first 52 digest bits, interpreted as an unsigned big-endian integer
raw_bps = floor(9_900 × 2^52 / (2^52 - x))
crash_bps = clamp(raw_bps, 10_000, 1_000_000)
```

For cashout targets above 1× and below the 100× cap, the idealized chance to
win is approximately `0.99 / target_multiplier`, before discrete hash and slot
effects. This produces about a 1% gross house edge. The protocol takes at most
0.5% of losing stakes; remaining realized profit or loss belongs to stakers.
These are expected values, not a promise of profit in any finite sample.

The shared verifier vector uses seed `07` repeated 32 bytes, slot hash `0b`
repeated 32 bytes, and round ID 42. Its commitment is
`4bb06f8e4e3a7715d201d573d0aa423762e55dabd61a2c02278fa56cc6d294e0`
and crash point is 24,648 bps.

## Vault accounting

`NAV = vault lamports - rent reserve - unsettled player stakes - accrued
protocol fees - operator bond`. Deposits mint shares at the predeposit NAV;
withdrawals burn shares at the prewithdrawal NAV. The updated source prices a
deposit as `floor(amount * (total_shares + 1) / (NAV + 1))` and a withdrawal as
`floor(shares * (NAV + 1) / (total_shares + 1))`. Callers sign a minimum output
for each operation. These virtual units and minimums protect against
near-empty-vault donation attacks and stale quotes. The Devnet program was
upgraded to this two-argument layout at slot 504362751; the matching IDL was
synced after finalized bytecode verification. Empty-share residual donations
can still make tiny later deposits round to zero and require a mainnet design fix.
Player stakes leave NAV unchanged until settlement. Losing stakes
increase NAV, minus the protocol fee. Winning payouts reduce NAV by the payout
minus the original stake.

Each wager reserves its **maximum possible payout**. A bet or withdrawal is
checked against `reserved_payout - unsettled_stakes <= 90% of NAV`; a wager
additionally requires operator bond at least as large as global
`reserved_payout`. Staking deposits and withdrawals are blocked whenever any
bet remains unsettled, including after reveal or cancellation. Otherwise,
publicly known pending outcomes would allow share traders to capture profit or
avoid losses before the NAV is updated. A new round cannot open until all
previous bets settle or refund, creating a clean accounting boundary. An
active round with no bets does not block staking. Fee collection
removes equal amounts from accrued fees and vault lamports; it cannot draw on
the stake, bond, or staker NAV accounts.

When the final bet settles or refunds, the program sets
`ExitGuard.next_round_earliest_slot = Clock.slot + 50`. LP withdrawals are
available during this slot window. The operator cannot bundle the final
settlement, next round opening, and a self-bet into one transaction to starve
LP exits. No clock-based rule can guarantee exit if the network stops producing
slots or transactions are censored.

### Upgrading an existing vault

The ExitGuard is a separate PDA. The existing Vault, Position, Round, and Bet
layouts do not change. For a non-disruptive upgrade, pause new rounds on the
old binary, finish outstanding settlements/refunds, deploy the new binary,
call `initialize_exit_guard` with the vault admin, wait until its recorded
deadline, and resume. If the binary must be upgraded during an active round,
initialize the guard immediately afterward; this is allowed while exposure is
open, and the final settlement/refund resets the deadline. Claims cannot use
the new binary until the guard exists. Do not restart a relayer against the
new binary without its ExitGuard account support.

All unresolved payouts, claims, and refunds can be cranked permissionlessly.
Bet accounts can be closed by their player after settlement; round accounts
remain as durable outcome proofs.

## Security and operating limits

- A validator can affect slot production and a transaction's inclusion slot.
  Slot-hash entropy and cashout timing are therefore subject to validator
  influence and network congestion. Mainnet release needs an independent
  assessment of this randomness source, validator threat model, and whether a
  VRF or stronger beacon is required.
- The target slot hash is produced after the cashout window, so the operator's
  private seed does not by itself reveal the result during flight. This closes
  the direct operator self-betting path that exists with start-slot entropy.
  Validator influence over slot production remains a serious randomness risk,
  and the operator controls the live graph feed and can degrade availability.
- This is a **sealed round**: cashout requests are provisional until the
  postflight entropy and seed reveal. The interface cannot truthfully display
  an authoritative midflight crash. Mainnet release needs review of this game
  design and clear player disclosure.
- A skipped or uncaptured target slot requires timeout cancellation, with the
  same bond penalty. Operations need redundant permissionless entropy cranks.
- Admin can pause new bets and rotate the chain after cancellation. Production
  deployment needs multisig governance, timelocks where appropriate, monitoring,
  and an external program audit.
- The program does not implement jurisdiction-specific gambling, AML, or user
  eligibility controls. These are separate launch requirements.
