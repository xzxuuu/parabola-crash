# V4 Play Balance sponsor rent policy

**Source-only design, 27 September 2026.** No V4 Play placement route is enabled by
this document. The existing V2 Play relay and signed `PlaySession` authorize wager
stake and cumulative wager volume; they do not authorize a separate player rent
charge. The V4 contract currently makes the `sponsor` sign and fund account rent.
Do not debit a player's `PlayAccount.balance` for rent under the V2 session.

## Liability and launch boundary

`place_referral_play_bet_v4` initializes two sponsor-funded accounts:

- `OwnerEpochVolumeV4` on the owner's first V4 wager in an epoch. Its account
  size is `8 + OwnerEpochVolumeV4::INIT_SPACE` (202 bytes currently). It has no
  close route, so this rent is a permanent sponsor expense.
- `PlayBetV4` for every owner/round pair. Its size is
  `8 + PlayBetV4::INIT_SPACE` (298 bytes currently). The sponsor gets rent back
  only after the bet is terminal, 216,000 further slots have passed, and
  `close_referral_play_bet_v4` has succeeded. Treat this rent as committed
  capital until an on-chain close receipt confirms its return.

An epoch can have up to 1,024 unique owners, and a campaign can span many
epochs. The 0.01 SOL minimum wager does not cover sponsor rent or guarantee
recovery from house earnings. Campaign referral escrow secures awards; it does
not reimburse the fee sponsor. A signed sponsor transaction is voluntary, but
an automatic relayer needs a hard budget before it signs.

The live V2 relay must continue to reject V4 instructions. Do not advertise
V4 referred Play Balance capability or silently resubmit a rejected V4 bet as
an untagged V2 wager. A separate versioned V4 gateway should remain disabled
until the checks below are implemented and tested against the exact deployed
ProgramData hash, IDL, and genesis hash.

## Exact sponsorship quote

For each proposed V4 placement, load the canonical accounts and slot in one
consistent RPC context. Verify the wallet-signed binding, active campaign,
epoch, Play balance and session, round, instruction bytes and ordered metas.
The owner-volume PDA is derived from `(escrow, epoch index, PlayAccount.owner)`;
the PlayBetV4 PDA is derived from `(round, PlayAccount.owner)`. A valid existing
owner-volume receipt avoids a new rent charge. An absent receipt requires the
full owner-volume rent quote. Any unexpected owner, discriminator, size, or
pre-funded System PDA fails closed. PlayBetV4 must be absent.

Obtain the rent-exempt lamports for 202 and 298 bytes from the pinned cluster,
using the current rent sysvar/RPC quote. Require the independent audit RPC to
agree on the genesis, relevant account state, and rent quote. Reject an
unavailable or disagreeing quote rather than using a cached estimate. Add the
bounded two-signature transaction fee and priority fee from the exact
transaction inspected by the relay policy. Never sign browser-supplied extra
instructions or a transaction with an unexpected sponsor, delegate, writable
account, or program ID.

The conservative reservation for one placement is:

```text
new_owner_rent = owner_volume_absent ? rent(202) : 0
temporary_bet_rent = rent(298)
maximum_fee = bounded network fee + bounded priority fee
new_permanent_spend = new_owner_rent + maximum_fee
new_outstanding_float = temporary_bet_rent
```

The relayer must recheck the chain immediately before signing. A concurrent
direct V4 wager may create the owner receipt first; the reservation may then
overestimate sponsor cost, which is safe. Reconcile actual cost only from a
finalized transaction receipt and sponsor pre/post balances. Do not infer a
refund from a missing account or an unconfirmed signature.

## Hard limits and durable journal

Use an isolated, low-balance sponsor wallet. Do not share its key with the
vault admin, operator, or promotion funder. Do not automatically refill it.
Its funded balance provides an independent ceiling if the software policy
fails. Configure explicit, nonzero ceilings for:

1. Permanent spend per campaign and rolling day: first-owner rent plus all
   transaction fees, including failed transaction fees.
2. Outstanding PlayBetV4 rent across all rounds until close is finalized.
3. New owners per epoch and per referrer, below the contract's maximum.
4. Actions per owner and per referrer per time window, with a global rate cap.
5. Minimum remaining sponsor SOL after every reservation, covering already
   signed transactions and an operational fee reserve.

Address and IP limits are only abuse signals, not Sybil guarantees. The
financial ceilings and finite hot-wallet balance are the binding controls.
Treat every signed placement as a full rent commitment, even if broadcast
status is unknown.

Persist a SQLite journal bound to genesis hash, program ID, ProgramData hash,
campaign, and sponsor. Reserve all budget dimensions in one `BEGIN IMMEDIATE`
transaction **before** signing. Use a unique intent key `(campaign, round,
owner, action)` as well as the signed message digest. Persist the exact signed
bytes and signature before broadcasting. Retrying may rebroadcast only those
same bytes; a new blockhash for an uncertain intent must fail closed until
inclusion or expiry is proved. On finalized failure, retain the actual network
fee as permanent spend and release unspent rent only after receipt verification.
On finalized success, reconcile sponsor balance changes and account rent, and
keep PlayBetV4 rent in the outstanding-float ledger until a verified close.
Restart, RPC errors, provider disagreement, or a missing journal row must
disable new sponsorship until the journal and chain reconcile.

The close worker may mark temporary rent recovered only when the terminal
PlayBetV4 account, saved `rent_payer`, retention slot, close transaction, and
sponsor balance increase are verified at finality. The account's settlement
does not release the float budget. `npm run test:contract:v4-rent` now passes:
a real localnet-settled PlayBetV4 snapshot, run with its exact compiled SBF
binary in LiteSVM, rejected an early close and wrong recipient, then credited
the saved sponsor the exact 2,964,960 lamports at the 216,000-slot boundary.
The full Agave validator restart/warp still panics on this macOS host's file
limit. An optional LiteSVM run also passed with the exact staged Devnet-key
ELF (SHA-256 `e8ad8cc923cff7f47ceb2aa852d292114c31cf93eb49e6b5d492d4521fd0ffd8`).
It proved the localnet snapshot referenced the round-0 PDA, then changed only
its round key and PDA bump to the candidate program's canonical addresses.
The candidate close instruction rejected an early close and wrong recipient,
then returned the same 2,964,960 lamports at the retention slot. Run the
optional check by supplying `CONTRACT_TEST_CANDIDATE_ELF` (absolute path),
`CONTRACT_TEST_CANDIDATE_SHA256`, and `CONTRACT_TEST_CANDIDATE_PROGRAM_ID`
together with the settled snapshot path to
`tests/contract-v4-rent-litesvm.test.mjs`. This is instruction execution over
a rebased localnet account snapshot, not a candidate-key placement and
settlement lifecycle, a full validator warp, or a production close-worker test.
The stronger reviewed-bundle drill now also places and settles a PlayBetV4
under the candidate's own program ID on an ephemeral local validator, then
runs its exact settled bytes and exact candidate ELF through the same LiteSVM
retention test. Both phases passed on 28 September 2026. Reproduce with:

```sh
CONTRACT_TEST_REVIEW_BUNDLE=1 CONTRACT_TEST_SKIP_BUILD=1 \
  CONTRACT_TEST_LITESVM_RENT=1 CONTRACT_TEST_TICKS_PER_SLOT=8 \
  CONTRACT_TEST_FILE=tests/contract-referral-play-v4.localnet.test.mjs \
  bash scripts/test-contract.sh
```

This is still a localnet and LiteSVM check; a funded Devnet sponsor and a
reviewed close worker need a separate end-to-end rehearsal after deployment.

### Source-only journal now available

The exact legacy placement parser and reservation binding are described in
`docs/referral-v4-sponsor-gateway.md`. They are also source only and do not
issue a sponsor signature or send a transaction.

`apps/engine/src/referral-v4-sponsor-ledger.ts` implements deterministic
admission and accounting in a separate SQLite file. It is **not imported by the
live V2 relay** and has no RPC, private key, signing, or broadcast capability.
One journal is scoped to one sponsor and an explicit set of campaigns. Its
rolling-day permanent cap, PlayBet float cap, action limits, and minimum wallet
reserve are global across those campaigns; each campaign has its own lifetime
permanent cap. A sponsor must not use a second journal path for a different
campaign. A distinct sponsor wallet per journal is an operational release gate.

The reservation stores the exact inspected message digest and its blockhash
expiry, quote slot, observed sponsor balance, first-owner rent, PlayBet rent,
maximum fee, and unique `(campaign, round, owner, action)` intent. The signed
transaction, digest, and sponsor signature are persisted before broadcast.
New placements may also store a three-part finalized checkpoint captured
before signing: slot, block height, and blockhash. The journal requires all
three fields to be canonical and earlier than the observed placement context.
Legacy reservations have NULL checkpoint fields after the additive schema
migration; retrying one cannot attach a newly observed checkpoint to make its
historical scan appear complete.
The journal verifies the sponsor signature against the reserved message. A
retry returns only the same saved bytes. It rejects a changed blockhash under
the same intent. A crash with an unsigned reservation, a restart with any
unfinalized intent, or an explicit RPC/provider disagreement halts new
admission until a separately audited chain reconciliation resolves it. A
pending intent also causes a durable halt when the next verified block height
passes its saved last-valid height or its admission is at least 120 seconds old.
Ordinary pending intents within that window still count against every cap and
may coexist. A saved signed transaction is checked against its stored message
digest and first signature before exact-byte retry.

The journal recognizes a terminal `proven_absent` row for a separately
verified finalized-chain absence result. Its recorded proof digest, terminal
slot, and terminal block height must be present; the terminal height must
exceed the saved blockhash validity height. Such a row preserves the intent
key, action history, and any saved signature for audit, while its owner rent,
PlayBet rent, fee, and wallet commitment are zero. A partial or corrupted
checkpoint or absence row fails row validation, including on restart. The
journal does not expose a public unchecked release method: the independent
archive verifier must perform the full proof check and atomic transition.

Finalized placement success records actual owner rent, PlayBet rent, fee, and
the sponsor balance delta. Finalized failure charges the verified fee only.
Settlement and refund leave PlayBet float committed. The source-only
[close-fee quote and receipt gate](referral-v4-close-fee-proof.md) now reserves
the exact close fee in the same journal before a future signature. Its
dual-RPC finalized receipt check charges a failed close fee without releasing
rent, and releases float only after the terminal account, rent payer,
retention slot, exact saved close message, account absence, and sponsor
balance credit are verified. It has no signer, broadcaster, or live route.

The focused ledger suite covers cross-campaign global caps, rolling-day
boundary, rate and unique-owner ceilings, two SQLite connections, exact-byte
retry, restart recovery halt, finalized failure, and close-only float release.
The [dual-RPC quote producer](referral-v4-dual-rpc-quote.md) and
[finalized receipt gate](referral-v4-sponsor-receipt.md) add source-only
chain-read checks and focused adversarial tests. The source-only
[placement lifecycle](referral-v4-sponsor-lifecycle.md) now joins those checks
to the journal with exact signed-byte persistence and receipt-first retry.
The [close-fee gate](referral-v4-close-fee-proof.md) reserves fees before a
future close signature and checks both finalized receipts before rent release.
The placement lifecycle now has a source-only, injected sender for saved bytes;
it is not connected to a production signer, transport, or live route. The source-only
[absence gate](referral-v4-sponsor-absence.md) now commits its normalized
checked-block transcript atomically with a `proven_absent` transition and can
replay it after restart. Selected independent archival RPC providers, archive
backups and recovery drills, independent review of the finalized-floor and
proven-absence transition, and end-to-end close-worker testing remain release
gates.

Before wiring the journal to any V4 signer, integrate and independently
review: (1) the source-only exact V4 instruction inspection and dual-RPC quote
with the real selected providers; (2) the finalized receipt gate, complete
archival coverage, and a safe resolution of unsigned or expired reservations;
(3) the source-only durable close-fee reservation and verified finality proof
with a reviewed future signer/close worker and real provider coverage; (4) a single
sponsor journal path and isolated finite-balance sponsor wallet across every
active campaign; and (5) exact deployed ProgramData/IDL/genesis pins plus an
end-to-end retention/rent-return test of the release candidate and close
worker. Until then, V4 Play sponsorship remains disabled.

When a limit is reached, return an explicit “referred Play sponsorship is
unavailable” result. The player may choose a clearly labeled V2 wager without
referral rewards; the relay must not make that choice for them.

## Tests required before enabling the V4 route

- First owner/epoch placement reserves `rent(202) + rent(298) + fee`; another
  round for the same owner/epoch reserves only `rent(298) + fee`. A new epoch
  reserves owner rent again. A direct V4 wager that already created the owner
  receipt causes no owner-rent reservation for the following Play wager.
- Many fresh owner wallets reach each financial and owner-count ceiling. The
  next request receives no sponsor signature and cannot alter Play Balance,
  vault exposure, or referral counters. Test the rolling-day boundary and a
  campaign spanning multiple epochs.
- Concurrent distinct requests and duplicate requests cannot make aggregate
  reserved spend or float exceed a cap. One intent with a changed blockhash
  cannot be signed while its first signature has unknown status.
- A successful placement commits permanent owner rent and outstanding bet
  rent. A failed placement charges only the verified transaction fee. An RPC
  timeout, conflicting providers, or missing receipt holds the full
  reservation and stops new signing.
- Settlement, refund, account closure, and expiry do not prematurely release
  temporary rent. Only a finalized close to the saved sponsor releases float;
  wrong rent payer, early close, and missing balance delta leave it reserved.
- Restart with pending signatures reconstructs identical reservations from
  the journal and chain. Genesis, ProgramData, campaign, sponsor, rent quote,
  account owner, or account discriminator disagreement disables sponsorship.
- The V2 relay continues accepting only its exact V2 instructions and budgets;
  the disabled V4 capability does not affect old PlayBet settlement or rent
  recovery. A rejected V4 route never silently becomes a V2 bet.

## Future player-funded option

If the product chooses to pass these costs to players, add a separate
wallet-signed V4 rent authorization with campaign, delegate, expiry,
per-placement maximum, cumulative maximum, and used amount. Placement must
require that authorization and make an atomic, exact rent charge visible in
the UI. Preserve the V2 PlaySession account and entrypoints. This requires a
new V4 account and placement ABI, a fresh candidate build/IDL, and consent
tests; it cannot be inferred from the existing V2 wager allowance.
