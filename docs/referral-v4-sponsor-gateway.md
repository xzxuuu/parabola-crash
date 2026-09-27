# V4 sponsor placement inspection (source only)

`apps/engine/src/referral-v4-sponsor-gateway.ts` inspects a delegate-signed,
sponsor-unsigned legacy transaction before any sponsor key can touch it. It is
not imported by the live V2 relay and has no RPC, signer, or broadcaster.

The inspector pins the genesis, complete finalized ProgramData hash, and exact
raw candidate IDL hash supplied by an independent release review. It checks
the candidate IDL's placement discriminator, ordered account ABI, and two
arguments. It then requires one `place_referral_play_bet_v4` instruction as
the transaction's final instruction, preceded by at most one compute-unit
limit and one compute-unit price instruction. The bounded two-signature fee
is derived from those exact bytes. It rejects extra programs, v0 lookup-table
messages, changed signer privileges, altered stake or multiplier cap, and
any noncanonical vault, round, PlayAccount, session, router, escrow, epoch,
binding, owner-volume, or PlayBetV4 PDA.

`reserveInspectedV4SponsorPlacement` binds the resulting exact message to a
single SQLite reservation. It compares the journal's genesis, program,
ProgramData, and sponsor to the inspected transaction; it also compares the
externally supplied chain quote's blockhash, exact-message network fee,
account identities, rent, and balance. The ledger locks campaign, day, float,
owner, rate, and wallet
limits before a future signer could sign. The journal now verifies every
required transaction signature when saving signed bytes and loading them
for exact retry.
An exact duplicate admission can return only while it remains unsigned, fresh,
and unhalted. Signed bytes are available only through `exactRetry` with a
current height and pending-time check; finalized intents cannot be re-admitted.
The halt after a restart still permits retrying the same signed bytes while
valid, so the receipt worker can resolve that existing transaction without
opening a new sponsorship reservation.

The quote object is **not** a chain proof. Its values must be produced by a
separately reviewed worker that verifies two canonical RPCs and a consistent
finalized account context immediately before signing. In particular, it must
verify the current campaign, immutable binding, funded System referrer,
PlaySession authorization and remaining limits, Play balance, round deadline
and risk capacity, sponsor balance, absent PlayBetV4, existing owner-volume
account state or its absence, rent-exempt quotes for 202 and 298 bytes, and
the blockhash's last valid height. A caller-created object with matching
strings must never authorize signing.

## Pending release work

- Wire a canonical dual-RPC quote producer to this inspector and journal in
  an isolated V4 route, with a reviewed deployment fingerprint and a single
  finite-balance sponsor wallet and journal across campaigns.
- Reinspect the exact message and recheck chain facts just before signing;
  persist fully verified signed bytes via `recordSigned` before broadcast.
  Rebroadcast only the same saved bytes while their blockhash is valid.
- Build finalized receipt and account-delta proof, including a way to resolve
  an unsigned reservation after a crash without assuming it was never sent.
  Ambiguous receipts must halt new sponsorship and retain the reservation.
- Reserve close fees before signing and verify the terminal account, rent
  payer, retention slot, finalized close, and exact sponsor rent credit.
- Complete the long-slot rent-return contract test on a host where the local
  validator can sustain the required account hash cache, then audit the full
  V4 path before Devnet promotion.

The current engine relay continues to reject V4 placements.
