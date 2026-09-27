# V4 sponsor placement receipt gate (source only)

`apps/engine/src/referral-v4-sponsor-receipt.ts` reconciles one signed
`place_referral_play_bet_v4` reservation before the sponsor ledger books its
actual cost. It is not imported by the live V2 relay and has no signer or send
capability. It requires two independent canonical RPC endpoints, the same
genesis hash as the journal, and `finalized` transaction and signature-status
responses from both. The endpoint-independence policy is tied to the journal's
pinned genesis: a canonical Devnet journal cannot select the weaker localnet
rule by passing a caller-controlled network label. Both Devnet endpoint URLs
must use HTTPS.

The gate reconstructs the journal's saved, fully signed legacy transaction. It
checks its exact message, both signatures, fee payer, the sole Crash placement
instruction, allowed bounded compute instructions, account metas, and canonical
owner, epoch, and bet PDAs. Both RPCs must return the same finalized signature,
slot, execution result, fee, and selected pre/post lamport balances. A
successful receipt must show the sponsor paying exactly the network fee plus
the new OwnerEpochVolumeV4 and PlayBetV4 account rent; the amounts may not exceed
the reserved caps. A failed receipt must show only the network fee charged and
no account rent movement. The gate then calls `recordFinalizedSuccess` or
`recordFinalizedFailure` itself. A plain caller-created proof object is not a
substitute for this path.

For success, each RPC must also still expose finalized program-owned PlayBetV4
and OwnerEpochVolumeV4 accounts. Their discriminators, sizes, immutable owner,
referrer, epoch, delegate, rent payer, stake, target, and placement slot must
match the signed transaction and receipt. The current account balances must
still cover their recorded rent. The current upgradeable ProgramData bytes must
match the journal's reviewed SHA-256 pin, and its last deployment slot must be
**strictly before** the transaction slot. This rejects a later upgrade and the
ambiguous same-slot upgrade case. These checks do not replace an independent
review of the pinned binary or guarantee a third-party RPC is honest.

An unsigned reservation after restart has no saved signature. The worker halts
and retains it; absence from a signature lookup cannot prove that an
in-memory signed transaction was never broadcast. For a signed reservation,
both missing receipts before blockhash expiry produce `pending`. Missing
history after possible expiry, a finalized status without a complete receipt,
disagreeing providers, invalid account state, or a closed PlayBetV4 produce a
halt and retain the commitment. The worker never equates an expired blockhash
with proof that no transaction landed. It does not clear the journal halt
automatically; an operator can call `clearHaltAfterReconciliation` only after
all pending reservations have been proven and recorded.

Historical pruning imposes a hard limit: a current account scan cannot prove
the old rent payer or exact post-transaction data after the PlayBetV4 is
closed, and an unsigned reservation cannot be enumerated by signature. Before
operating a sponsor at scale, add a checkpointed archival block/transaction
index with two independent, complete coverage proofs and a reviewed method for
resolving unsigned and expired intents. The current source component
deliberately cannot free those reservations. Account reads can also reflect
later gameplay changes; the gate compares immutable fields and obtains the
lamport *movement* from the original finalized transaction metadata.

Focused tests cover successful and failed finalized receipts, restart recovery
from saved bytes, pending and pruned history, unsigned reservations, provider
disagreement, account closure, changed rent payer, changed ProgramData, and a
Devnet journal attempting to select the localnet endpoint policy or an HTTP
primary RPC.
