# Instant Play V2: on-chain sessions and referral acquisition rewards

Status: **Deployed on Devnet for test SOL, unaudited.** The current V2 timing
upgrade finalized at slot `504468708` in program
`9gVRGtjJ6kcP7d86Xy9ZdfCNqnKyz79PEANBmbqZogcB`. The 689,920-byte ELF
matches the local Devnet build at SHA-256
`5d0ebc121af6b9bb7f9cc0db44189bd6e293c47d45b649d9cbd425bdfefecbbd`;
the full finalized ProgramData fingerprint is
`ebefa5f8bb2f808e482008de0e934dae74155bc0feb9b48ed87e820b42ea3f03`.
The ABI and tracked/served V2 IDL are unchanged from the earlier V2 deployment
at slot `504423576`. A disposable Devnet wallet funded a 0.01 test-SOL
PlayAccount, revoked its
session, and withdrew the available balance. Local-validator tests cover
session betting, cashout, and settlement; a Phantom end-to-end V2 bet and
cashout has not yet been observed on Devnet.

## Decision

The player chose on-chain inclusion slots as the cashout authority. A click may
be signed without a wallet popup, but the transaction must still execute before
the contract's deadline. The interface must show `sending`, `recorded on-chain`,
and `missed/expired` separately. It must never label a local click as a win.

Pump Terminal is a useful one-click UX reference. Its unauthenticated
`/trenches` page does not disclose the precise signer or custody design, so this
proposal does not assume Terminal uses session keys. Solana transaction
signatures authorize exact transaction bytes; a login-message signature alone
does not authorize later SOL wagers. See [Solana transaction signing](https://solana.com/docs/core/transactions/partial-signing).

## Player flow

1. Connect a wallet. Generate an ephemeral session key in browser memory.
2. Choose a deposit, a per-bet cap, a cumulative stake cap, and an expiry slot.
   One wallet-approved `fund_and_authorize_play` transaction transfers SOL to a
   per-player program-owned `PlayAccount` and registers the session public key.
3. Clicking **Bet** signs `place_play_bet` with the session key. Clicking
   **Cash out** signs `request_play_cashout` with the same key. Neither action
   asks Phantom again. A tightly scoped fee sponsor signs as fee payer after
   checking the partially signed transaction. The session private key never
   leaves the browser.
4. The contract calculates the cashout quote from the execution slot, not the
   browser clock or a WebSocket timestamp. After reveal, anyone may settle;
   a winning payout goes directly back to the PlayAccount. The balance can be
   reused for another round without a claim transaction.
5. Only the original wallet may withdraw available SOL, revoke a session, or
   authorize a replacement. A lost browser session cannot strand the balance.

The session is scoped to this Crash program and its configured vault. It cannot
withdraw, change a payout destination, stake in the house bankroll, add a
referrer, or grant itself permissions. Its expiry and cumulative stake cap limit
the damage if browser code is compromised. A fresh page load initially needs
wallet reauthorization because the prototype does not persist a secret key.

## On-chain boundaries

| Account | Holds / proves | Authority |
| --- | --- | --- |
| House Vault | Staker NAV, stakes in flight, bond, fees | Existing V1 rules |
| PlayAccount PDA | Player's **available** deposited SOL | Owner wallet for withdrawal; scoped session for wagering only |
| PlaySession PDA | Delegate, expiry, wager limits and usage | Owner wallet creates/revokes |
| PlayBet PDA | One V2 bet for an owner and round | Session or owner can request cashout; anyone can settle/refund |
| Promotion treasury | Separately budgeted referral awards | Campaign authority; never draws from player funds or LP NAV |

Player deposits are liabilities, not house earnings or LP stakes. The V1
`deposit` instruction buys bankroll shares; it must not be reused as a player
deposit. V1 Bet, Round, and Vault layouts remain compatible during migration.
The engine must discover and settle both V1 and V2 bets until V1 positions
clear. Program-owned PDAs can hold SOL without exposing a private key; only the
owning program can sign for them through the runtime. See [Solana PDA rules](https://solana.com/docs/core/pda).

## Fee sponsorship and latency

A sponsor may cover network fees while the session signs the game action. Both
signatures are still required. See [Solana fee abstraction](https://solana.com/docs/payments/send-payments/payment-processing/fee-abstraction).
The relayer must reject arbitrary client transactions, cap compute price and
units, enforce session and per-IP budgets, and check the live PlaySession before
paying fees. Its transaction policy lives in
`apps/engine/src/play-relay-policy.ts`, with transaction handling in
`apps/engine/src/play-relay.ts`. The relay is enabled only when its configured
program, genesis, and deployed ProgramData fingerprint match. Local-validator
tests cover the signed bet/cashout path. The fee sponsor needs a separate funded
key, budget monitoring, and independent operational review before real value.

Removing a Phantom popup removes user approval latency. It does **not** remove
RPC, leader, priority-fee, or block-inclusion latency. A clicked request can
miss the end slot or the player's chosen cap. The UI should optimistically show
the action being sent, then display the exact accepted slot and multiplier
from the Bet account. A network timeout is `unknown` until chain state is
checked; it is never silently treated as a win or a loss.

## The Aviator difference

The current outcome rule uses the exact `end_slot + 1` Solana slot hash, produced
after cashout has ended. The graph therefore cannot actually stop at an
unknown crash point during flight: it displays a rising **quote schedule** and
the result is revealed later. Session signing does not change that. See the
[fairness specification](fairness.md).

On the current Devnet deployment, that exact hash can be captured through
`end_slot + 451`. The operator then has 160 more slots to reveal; anyone can
first cancel an unrevealed round at `end_slot + 612`.

A true live-stop Aviator presentation needs a separate randomness and ordering
design. If an operator knows a precommitted result before players, it can
selectively delay or censor near-crash cashouts. If the result is public before
flight, players can exploit that knowledge. If a server accepts click times
instantly and sends later chain settlements, users must trust its ordering or
have enforceable signed receipts and dispute rules. These are distinct trust
models and should not be hidden behind the same "provably fair" label.

## Referral campaign rule

The referral campaign must **not** pay for a Play Balance deposit. A player
can withdraw and recycle that SOL across wallets. An eligible wager instead
needs a signed invite binding in a prior slot and a finalized, successfully
settled Bet or PlayBet on a revealed round. Cancelled and refunded wagers have
zero eligible volume. Both winning and losing settled wagers count as real
volume; a stake amount by itself does not represent house profit.

The current referral binding is off-chain and its bet totals include only
submitted wallet-bet proofs, which can be incomplete and include unsettled
bets. A gated, separate operator-run campaign is being adapted to use
finalized settlement proofs for both wallet and Play Balance wagers. Public
rewards remain **disabled**. Before activation it needs a durable event
indexer, enforceable custody of the promotion budget, anti-abuse controls,
and reviewed payout operations. Future activity should keep eligible settled
volume, pending review, approved, and paid amounts distinct; no volume figure
is an earned or withdrawable reward.

Real-value incentives remain disabled pending jurisdiction, age, advertising,
and promotion-terms review. For example, the [Dutch gambling authority's bonus
guidance](https://kansspelautoriteit.nl/eisen-bonussen) treats bonuses as
advertising, requires clear terms and express acceptance, restricts high-risk
play-linked incentives, and describes cases where original deposits must be
withdrawable. This is an example of a launch constraint, not a determination
that any particular campaign is compliant.

## Release gates

1. The Devnet upgrade, ELF/IDL verification, local-validator contract tests,
   relay bet/cashout tests, and disposable-wallet fund/revoke/withdraw check
   are complete. Finish a wallet-specific V2 wager/cashout check with Phantom
   and keep incident and recovery evidence with the deployment record.
2. Harden the relayer against a compromised browser delegate, denial of
   service, fee-budget exhaustion, and unavailable RPC. Add production fee-payer
   rotation, independent monitoring, and an alternate submission path.
3. Build durable finalized deposit indexing, enforceable promotion-fund
   custody, and a reviewed payout process before enabling referral awards.
4. Mainnet remains blocked on independent contract, economic, and randomness
   audits; stronger entropy and liveness design; exit and settlement capacity;
   controlled upgrade authority; and applicable gambling, token, and promotion
   review. No Devnet passing test is a Mainnet release decision.
