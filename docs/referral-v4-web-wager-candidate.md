# V4 web wager candidate (source only)

`apps/web/src/lib/referral-v4-wager-candidate.ts` prepares the exact Anchor
instruction for a wallet-funded `place_referral_bet_v4` or a sponsored Play
Balance `place_referral_play_bet_v4`. It is not imported by the game page,
cannot issue the private `VerifiedWagerRoutes` brand, and neither signs nor
submits a transaction. The current site therefore still offers standard V2
wagers only.

The caller supplies independently reviewed pins for the full finalized
ProgramData account, raw V4 IDL, cluster genesis, campaign, and policy. The
builder runs the finalized route preflight itself, then checks the same full
ProgramData hash and reads the relevant vault, round, campaign, epoch,
binding, recipient, owner volume, player
position, and (for Play Balance) play and session accounts in a newer single
processed RPC snapshot. It checks the engine's round witness against the
on-chain commitment and slots; available betting slots; campaign cohort and
budget; escrow and vault solvency; maximum payout and operator bond; and
Play Balance/session limits. The wallet candidate checks principal and account
rent, excluding transaction fees. The Play Balance candidate relies on the
separate durable sponsor ledger for sponsor fee and rent reservations.

The result includes `observedSlot` and an exclusive `validBeforeSlot`.
Future callers must recheck the processed slot immediately before signing and
must not use a candidate after the deadline. A successful preflight is only
a point-in-time account check: a concurrent wager, program upgrade, network
fork, or slot advance can cause the on-chain transaction to fail. The smart
contract remains the final authority for all constraints. The candidate
still needs exact transaction inspection, a reviewed V4 relay, finalized
receipt recovery, and a release gate before it can be connected to the game.

The V4 route uses separate `bet_v4` and `play_bet_v4` PDAs. During a future
migration, a player can have both a legacy V2 PlayBet and a V4 PlayBetV4 in
the same round. The game must scan, show, and settle both generations and
prevent accidental duplicate bet selection. Checking only one PDA cannot
establish that the player has no position.

The older `target/devnet/staging-v4/crash_bankroll.devnet.json` candidate IDL
does not contain the Play Balance V4 placement route. The updated staged
governance candidate is under `target/devnet/staging-v4-governance/`; release
review must pin one exact deployment-specific IDL and matching ProgramData.
