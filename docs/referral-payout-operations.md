# Referral payout operations

**Status, 27 September 2026:** The on-chain escrow, immutable binding, and
closed-epoch payout path are implemented in staged V3 source. They are not
part of the deployed Devnet program, and there is no public reward offer.
V3's pause/withdraw rules do not protect pending placement liabilities, so
**V3 paid funding, activation, surplus withdrawal, publication, and approval
are disabled in the Devnet operator**, even if its receipt index is complete.
The Devnet engine also refuses to advertise a public V3 reward campaign, and
its campaign CLI rejects Devnet paid actions; the index is a nonpayable proof
pilot only.
The operator's V3 payout lifecycle below is localnet test infrastructure;
the [V4 closeout path](referral-v4-closeout-design.md) is implemented in
source and localnet tests but remains undeployed and unwired to paid operation.
Do not infer an earned or claimable balance from the Invite
page's reported bet activity. See [Devnet upgrade
readiness](devnet-upgrade-readiness-2026-09-27.md).

## Who does what

| Actor | Action | Authority and custody |
| --- | --- | --- |
| Invitee | Opens `/?ref=<code>` and chooses to bind a wallet once | The wallet signs the binding transaction; a URL visit alone does nothing. The immutable on-chain address and slot decide payable attribution. |
| Fee recipient | Collects accrued protocol fees from the game vault | The pool is capped by verified earned and collected fees. The fee-recipient wallet can hold other SOL, so funding provenance also needs operator review. Expected edge, deposits, and staker NAV are not a funding source. |
| Campaign funder | Transfers SOL into a separate program escrow | The transfer must be finalized and recorded. A funded campaign cannot spend player balance or the house bankroll. |
| Finalized-chain replay | Replays placements, settlements, refunds, fee collections, and bindings from two archival RPCs | The V3 placement index persists finalized block and placement receipts from the first slot **after** the exact reviewed ProgramData deployment slot. Missing or disagreeing coverage fails closed. This does not fix V3's payout-liability design. |
| Reviewer and campaign admin | Reviews eligible allocations and publishes closed epochs and awards | These remain trusted roles: the program does not calculate referred volume by itself. Publish their keys and approval policy. |
| Any relayer | Claims an approved award | The program sends the exact amount to the immutable referrer address once. The referrer does not need to race a game round or sign a claim. |

## Accounting rule

For a closed slot interval, count stakes from finalized, successfully settled
Crash bets placed **after** the invitee's on-chain binding slot. Both winning
and losing settlements count. Unsettled, cancelled, refunded, deposit, and LP
transactions count as zero. Reject the invitee's own address as referrer.

The epoch pool is the smallest of the configured volume percentage, configured
share of fees actually collected, configured share of fees accrued by that
epoch's losing settlements, available prefunded escrow principal, and epoch
cap. The accrued-fee check covers all settled players and applies the vault's
immutable fee rate to each losing stake with the contract's integer rounding.
Because anyone can trigger collection of already accrued vault fees, the
earned-fee cap prevents an old fee balance from enlarging a later epoch's pool.
Collection timing can still lower an epoch's pool. Divide the pool pro rata by
each invitee's eligible settled stake, using integer floor division. Apply the
remaining per-invitee campaign cap and
the immutable minimum award. Residual dust remains unallocated in escrow. A
rejected award does not become another player's award. No reward is linked to
an individual wager's win or loss, and the invitee's cashout odds never change.

The minimum award must be chosen **before** a campaign opens. An award PDA,
owner cap PDA, epoch PDA, transaction fees, and binding PDA all have real SOL
rent or fee costs. The admin pays award-side account rent separately from the
promotion escrow; the invitee pays the one-time binding transaction. Display
only amounts that have reached an actual review or payment state. A rate on
volume is a maximum pool input, not a promise of that rate for every referral.
At the local validator's current rent schedule, the escrow, epoch, owner cap,
award, and binding accounts require 0.00274224, 0.00162168, 0.00145464,
0.00207408, and 0.00145464 SOL respectively. These are account deposits,
not campaign earnings; query the target cluster's rent again before setting
its minimum award.

## Activation sequence

1. Review and test the exact source and generated IDL, then deploy to a
   distinct controlled program key or carefully upgrade a paused Devnet
   program. Verify finalized ProgramData bytes, upgrade authority, genesis
   hash, and the matching web/engine ABI before enabling a binding control.
2. Define a campaign ID and immutable, canonical policy: program, vault,
   start slot, epoch length, rates, fee and budget caps, per-invitee cap,
   minimum award, and escrow address. Publish the policy and its on-chain hash
   before `startsAtSlot`. Check that the campaign starts with no bet left from
   an earlier period that could settle into its first epoch.
   The current policy hash uses V2 serialization for the earned-fee cap. A
   previously initialized V1 campaign ID cannot be silently reused for this
   changed rule; initialize a fresh campaign ID and escrow instead.
3. Initialize the separate escrow, fund it from the configured collected-fee
   recipient, and independently verify the finalized funding transfer and
   live escrow balance. A local SQLite funding receipt is not custody proof.
4. Start the archival finalized-chain indexer at the on-chain V3 ProgramData
   deployment slot **plus one**, which must be no later than campaign start.
   An upgrade slot can contain successful pre-upgrade placements before the
   upgrade transaction, so the whole slot is excluded conservatively.
   Persist its cursor and signature receipts, replay on restart, and require
   all transaction and account reads to succeed. Compare independent RPC
   sources before treating an interval as complete.
5. For each closed epoch, reconcile **all** successful settlements, including
   unbound players, and **all** fee collections against the indexed signatures.
   Publish the interval, finalized-through slot, evidence digest, volume,
   fees collected, fees earned from that interval's losses,
   pool, exclusions, rounding, and candidate awards. Stop if a receipt is
   missing, duplicated, on another fork, or in an overlapping epoch.
6. Review abuse and eligibility under published terms. `review` replays the
   finalized epoch from two independent RPC origins and writes reviewer
   metadata to a **pending** candidate; it does not promise or reserve SOL.
   Publish the closed epoch on-chain, then run the operator's guarded `approve`
   for each reviewed candidate. After the award PDA is finalized, run the
   engine's `approve` to reconcile it into the ledger. Let an independent
   relayer submit claims; verify finalized claim receipts before the
   dashboard says **paid**.

`apps/engine/scripts/referral-campaign.ts` creates the immutable policy and
records finalized funding, fee, and settlement receipts; it closes epochs,
records independent reviews, and reconciles on-chain approval and payment in
the local ledger without signing transactions. Its `review ID EPOCH OWNER
REVIEWER` command requires `ENGINE_REFERRAL_AUDIT_RPC_URL` at a separate RPC
origin. The reviewer must match when `approve ID EPOCH OWNER REVIEWER` is run
after the finalized award appears. A reviewed candidate remains `pending`
until then. Do not edit the SQLite status directly to bypass review.
For the **nonpayable V3 pilot**, `index-catchup ID [FINALIZED_END_SLOT]`
advances the durable placement index by at most 2,000 finalized slots per
invocation and reports whether the requested interval is complete. Set
`ENGINE_REFERRAL_INDEX_ACTIVATION_SLOT` to the verified ProgramData deployment
slot **plus one** and configure `ENGINE_REFERRAL_AUDIT_RPC_URL` as a second RPC
connection (a separate archival provider on Devnet); the upgrade slot itself
can contain pre-upgrade placements. On localnet, also pin the exact deployed
ProgramData hash with `ENGINE_REFERRAL_INDEX_LOCALNET_PIN_SHA256`. Re-run catch-up until
`complete` is true before closing or reviewing an epoch. Index coverage is
proof infrastructure only and does not enable paid V3 rewards on Devnet.
`scripts/referral-operator.mjs` submits the corresponding escrow and award
instructions. Its `status`, `init`, `collect-fees`, `fund`, `activate`, `pause`,
`withdraw`, `publish`, and `approve` actions preview by default; only `--run`
signs one transaction. Set `REFERRAL_RPC_URL`, `REFERRAL_CAMPAIGN_DB`, and
`REFERRAL_IDL_SHA256` to the reviewed target. A submission also requires the
matching owner-only `REFERRAL_ADMIN_KEYPAIR` or
`REFERRAL_FEE_RECIPIENT_KEYPAIR`, and Devnet requires
`REFERRAL_PROGRAMDATA_SHA256`. Localnet publication and approval require
`REFERRAL_INDEX_ACTIVATION_SLOT` equal to the on-chain ProgramData deployment
slot **plus one** and `REFERRAL_AUDIT_RPC_URL` for the second replay connection.
On Devnet, that URL must use a separate archival provider. The operator opens
the existing campaign SQLite database for index writes during those
previews, advances at most 2,000 finalized slots per pass, and refuses to
publish or approve until coverage reaches the epoch end and the replayed
`V3_ARCHIVAL` evidence digest matches the closed ledger row. Re-run the
preview to advance a long index; a partial pass does not authorize a
transaction. Keep the preview,
reviewer decision, and finalized signature with the published campaign record.
On Devnet, V3 `fund`, `activate`, `withdraw`, `publish`, and `approve` are
disabled even for a preview, because the V3 liability rules are unsuitable
for paid rewards. Its `status`, emergency `pause`, and separate vault
`collect-fees` action remain available. The engine also rejects a public V3
campaign on Devnet and blocks proof-writing reward actions there.
The localnet pilot API and proof-writing CLI select the log-independent
V3 receipt verifier only after the exact deployed V3 ELF is recognized and
`ENGINE_REFERRAL_CAMPAIGN_IDL_SHA256` matches the served V3 IDL. Localnet proof
actions additionally require `ENGINE_REFERRALS_ALLOW_LOCALNET=1` and may set
`ENGINE_REFERRAL_CAMPAIGN_IDL_PATH` to an absolute staged V3 IDL path while the
served Devnet IDL remains V2. Devnet rejects that override. The guarded
operator checks the generated V3 ABI, including its program-checked settlement
payout argument, against its exact deployed binary before it previews an action.

The historical bounded four-page lookup for a closed Bet address could be
exhausted by unrelated signatures or pruned RPC history; the localnet operator
now requires the durable placement index and its distinct digest. A successful V3 settlement carries
a program-checked payout argument so the amount remains provable if event
logs are truncated and the Bet account has been closed. The V3 verifier now
consumes this receipt without relying on logs; it remains gated behind an
exact deployed binary and IDL pin.
The Devnet upload and bytecode verification helpers default to the preserved
V2 ELF. For a staged V3 cutover, set `DEVNET_CANDIDATE_ELF` to the reviewed V3
file, `DEVNET_CANDIDATE_SHA256` to its independently recorded SHA-256,
`DEVNET_CANDIDATE_IDL` and `DEVNET_CANDIDATE_IDL_SHA256` to the reviewed
generated ABI for the read-only upgrade preflight, and `DEVNET_BUFFER_KEYPAIR`
to a fresh owner-only buffer key. First verify the
buffer, then extend and upgrade the paused, drained program, then verify its
finalized ProgramData and recompute both engine ProgramData pins. Never sync
the served V3 IDL or expose the binding control before that final proof.

After the reviewed referral ABI is deployed and its exact ProgramData hash is
pinned, an operator can dry-run `scripts/claim-referral-awards.mjs --escrow
<PDA>` against `REFERRAL_RPC_URL`. Add `--run` with
`REFERRAL_CLAIM_PAYER=<owner-only-keypair-file>` and
`REFERRAL_IDL_SHA256=<reviewed-generated-IDL-hash>` to pay transaction fees and claim
all approved, unclaimed awards; `--award <PDA>` targets one award and `--watch`
keeps scanning. Devnet also requires `REFERRAL_PROGRAMDATA_SHA256` to match
the finalized deployed bytes. The worker verifies the immutable award PDA,
the escrow reserve, the target cluster, and finalized account state. It never
marks the local campaign database paid by itself; the proof verifier must
reconcile the finalized claim transaction and claimed award account.
If the chosen generated IDL still carries the local fixture address, set
`REFERRAL_PROGRAM_ID` to the verified Devnet program address explicitly.

There is no safe shortcut from a signed URL visit, a browser-submitted bet
signature, a `getProgramAccounts` snapshot, or a nonempty database epoch row to
a payable award. Bet accounts can be closed. A complete historical replay is
required for the published campaign interval.

## Failure and recovery rules

- Stop advertising new rewards and stop approvals if the indexer loses
  finalized history, a provider disagrees, the deployed bytecode changes,
  fee proof is missing, or escrow falls below reserved awards plus rent. Keep
  already approved claims available while the campaign is paused. The current
  escrow pause flag is **not** a historical wager-eligibility boundary: after
  reactivation, settled wagers from a paused interval can still enter a later
  reviewed epoch. Add immutable on-chain status history and placement-slot
  exclusion before a public paid campaign; see
  [pause semantics](referral-pause-semantics.md).
- Never label a sent transaction as paid before finality. A timeout or unknown
  signature can be retried only after reading the award PDA and chain history;
  the one-time claim marker prevents double payment.
- Surplus withdrawal currently requires a paused campaign and cannot take
  already reserved award principal or account rent. It **can** remove funding
  that an unsettled pre-pause wager might later need. Treat this as a launch
  blocker. A terminal closeout should drain exposure, reserve every eligible
  closed epoch's full pool, finish review, and release only unawarded surplus.
- Back up the indexer checkpoint and proof database consistently. Rebuild a
  damaged database from finalized history before reopening; a missing local
  row is not evidence that a transaction never happened.

## Trust boundary and mainnet gate

The escrow enforces funding, exact recipient, caps, and one-time claims. The
campaign admin still chooses which finalized settlements and abuse decisions
become award approvals. An epoch digest makes that decision inspectable, but
the program does not prove completeness of an external RPC index. The public
site should state this plainly and expose the underlying transaction and
account references for independent review.

Before real-value use: independent program and economic audits; an archival
indexer with replay and independent RPC reconciliation; load testing with
realistic payout and account-rent costs; controlled upgrade and reviewer
authorities; jurisdiction-specific gambling, affiliate, and advertising
review; and published campaign terms and appeal policy. Devnet tests alone
do not satisfy those gates.
