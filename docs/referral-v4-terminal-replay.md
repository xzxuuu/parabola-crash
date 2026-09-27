# V4 terminal replay journal (source only)

`SourceOnlyReferralV4Archive` builds a local, durable receipt journal from two
independent finalized RPC providers. `ensureThrough(slot)` scans at most 2,000
slots per call and must be called repeatedly, starting at the exact
post-deployment activation slot, while both providers still retain the entire
next window. This code is not connected to the live V2/V3 engine, the referral
operator, any award approval, or a signer. No V4 paid campaign is deployed.

For every window, the index compares both providers' genesis and produced-slot
lists. It compares the full block parent/hash and every transaction's signed
message shape and success status for each produced block. It records the
verified produced-slot window, block receipt digest, and all program-touching
signed messages in SQLite. It checks each new produced block against the
previous verified parent and blockhash, even across arbitrarily many skipped
slots. A finalized empty window can advance without waiting for a future
produced block. Round openers and V4 placements get additional canonical
instruction, PDA, signer, attribution, account-layout, and slot checks.

`replayPublishedEpoch(escrow, epoch, publicationSlot)` requires a complete
journal from the epoch's first slot through publication, including slots
before the first archived bet. It verifies consecutive coverage windows,
produced-slot commitments, the archived parent chain, signed-message hashes,
and the receipt commitment for each block. It scans SQLite iterators rather
than fetching historical RPC blocks again. This removes the former 50,000-slot
replay limit: a 60,000-slot sparse placement-to-publication gap is covered by
the tests, including a database restart and subsequent pruning at both RPCs.
Replay still checks both providers' **current** genesis, ProgramData bytes and
deployment slot against the reviewed pin, and current permanent escrow,
epoch, owner, and vault accounts. If both providers retain the latest block
checkpoint, it compares them again; if only one retains it, it compares that
provider's full block receipt against the earlier dual-observed SQLite copy.
When both have pruned it, the journal is the remaining evidence. The journal namespace changed to
`PARABOLA_REFERRAL_V4_ARCHIVE_V3_TERMINAL_JOURNAL` so an old placement-only
index must rescan from activation; it cannot be upgraded into a terminal
proof after history has been pruned.

For each epoch placement, replay confirms the archived signed placement,
one successful settlement or refund, and the preceding revealed or cancelled
Round instruction. A settlement's checked `expected_payout` is the durable
winning/losing receipt. A refund contributes no volume or earned fee. A
zero-payout settlement contributes `floor(stake × vault_protocol_fee_bps /
10,000)` to earned fees. The proof rejects duplicate terminals,
cancellation mismatch, wrong ordering, and missing or wrong publication.

It independently calculates epoch and per-owner settled stake, refunded
stake, earned protocol fees, zero pending/open counts, gross referral reserve,
locked maximum, pool, and the on-chain summary hash. The epoch and permanent
owner accounts must reconcile exactly. The
`PARABOLA_REFERRAL_V4_TERMINAL_REPLAY_V2_JOURNAL` digest commits to placement
coverage, checked block receipts, terminal actions, owner totals, and
publication. It is separate from the program summary hash and V3 digest.

## Operating limits and trust boundary

- **Index before pruning.** If either RPC loses any window before it has been
  journaled, `ensureThrough` fails closed. No checkpoint or digest can infer
  transactions that neither provider still serves. A new index also needs
  the deployment block to establish its initial anchor.
- **Preserve the journal.** After both providers prune old blocks, replay
  necessarily relies on the previously dual-observed SQLite archive. Internal
  digests and window checks catch ordinary corruption or omissions; an
  adversary who can rewrite the entire database and its commitments could
  forge it. This is **not** a cryptographic Solana inclusion proof. Paid
  operation needs durable backups, restricted writes, monitored indexing lag,
  and preferably independent checkpoint publication or separate archival
  operators. Provider IDs in the constructor do not themselves prove backend
  independence.
- **Prove operational throughput.** The current index reads full finalized
  blocks from two RPCs. Before paid use, measure sustained and peak catch-up
  against actual slot production and provider limits, monitor the gap to each
  provider's first available block, and rehearse outage recovery. A correct
  journal that falls behind pruning cannot reconstruct the missed interval.
- **Keep the current program pin.** The current finalized ProgramData must
  still match the reviewed bytes and exact deployment slot when replay runs.
  A program upgrade invalidates this source-reviewed proof path until
  re-reviewed and repinned. Current published epoch and permanent owner
  counters must also be available from both providers.
- **Bounded cohort memory.** Replay accepts at most 100,000 placement receipts
  per epoch. It streams windows and blocks but holds the bounded cohort's
  placement and terminal maps in memory. A larger valid cohort requires a
  separately reviewed partitioned or streaming accumulator design; it does
  not receive a partial approval.
- **Semantics beyond this journal.** Successful checked payout arguments rely
  on the exact pinned V4 program behavior. Replay does not independently
  recalculate each crash point and cashout slot from seed/request receipts, or
  prove that accrued vault fees reached the separately prefunded promotion
  escrow. A replay digest is an audit artifact, never authority to pay a
  different on-chain amount.

The slot-length liveness blocker is removed **for a continuously operated,
complete journal**. Paid activation remains blocked on live integration,
independent security and economic review, operational archive/backup design,
the 100,000-placement bound, and the other launch conditions in the V4 design
documents. No contract ABI change is required for the journal itself.

Focused tests cover settled and refunded cohorts, multiple owners, closed
Bet accounts, missing and duplicate terminal receipts, cancellation mismatch,
wrong pool and owner counters, provider disagreement at ingestion and at a
retained checkpoint, one-provider checkpoint pruning/tampering, long sparse
gaps, database restart, old-history pruning,
unindexed pruning, deleted coverage windows, altered signed messages, changed
ProgramData, and wrong genesis. Run:

```sh
node --test --experimental-strip-types apps/engine/test/referral-v4-archive.test.ts
npm run typecheck -w @crash/engine
```
