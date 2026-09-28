# V4 Devnet archival provider evidence, 27 September 2026

The sponsor's checked-absence recovery needs **full finalized blocks and all
their transactions** from each intent's saved pre-signing floor through its
blockhash expiry. A recent successful RPC sample is useful, but it does not
establish a future retention period or continuous coverage. Neither provider
has supplied a Devnet-specific written commitment for that exact requirement.

## Public provider statements reviewed

- [Alchemy's Solana Devnet page](https://www.alchemy.com/rpc/solana-devnet)
  advertises private RPC endpoints with archive data. It does not state a
  guaranteed Devnet `getBlock` retention period, a gap-free full-transaction
  block archive, or advance notice before pruning.
- [Alchemy's Solana API FAQ](https://www.alchemy.com/docs/solana-api-faq)
  describes historical block and transaction methods, but does not turn their
  Devnet availability into a retention commitment.
- [Alchemy's Account Archive](https://www.alchemy.com/docs/solana/account-archive)
  is about historical **account state**. Its never-pruned statement cannot be
  used as evidence that the ordinary Devnet `getBlock` endpoint retains every
  transaction needed for an absence proof.
- [Helius's archival-system announcement](https://www.helius.dev/blog/introducing-gettransactionsforaddress)
  describes archival RPC methods including `getBlock` across plans. Its
  historical-data examples and [block demo](https://demo.helius.dev/archival-blocks)
  concern Mainnet and do not specify a Devnet block-retention guarantee.

The two configured endpoints had distinct provider hosts and returned the
same sampled finalized ProgramData and blocks in the read-only capability
preflight. At finalized slot 504927108, the retention monitor sampled an
agreed recent finalized header and reported a 1,294,958-slot common lookback.
These are point-in-time observations. They do not prove that the providers use
independent archival backends, retain every intermediate block, or will keep
this lookback available after a prolonged outage.

A new provider-only read at finalized slot **504933827** on 28 September
reported first available blocks **116113408** and **503645613**. The two
providers agreed on full parsed-block digests at slots **504933827** and
**504932803**, with finalized head skew of four slots, and still reported
the exact live V2 ProgramData. The shallower provider's boundary continues
to advance. This sample adds current compatibility evidence, not a continuous
coverage or future-retention guarantee.

At finalized head **505137525** on 28 September, another read-only
provider-only preflight reported a two-slot head skew and first available
blocks **116113408** and **504057270**. Both providers agreed on the live V2
ProgramData and full parsed-block digests at slots **505137525** (12
transactions) and **505136501** (18 transactions). The shallower boundary was
1,080,255 slots behind the sampled head and had advanced since the prior
sample. This establishes point-in-time API compatibility only; it cannot
establish gap-free coverage between samples or future retention.

## Evidence required to clear this gate

Ask each provider to confirm, in writing, for its **specific configured Devnet
endpoint and plan**:

1. The minimum available age of finalized `getBlocks` and full `getBlock`
   responses, including failed and versioned transactions, and whether the
   archive can contain gaps within that range.
2. How `getFirstAvailableBlock` relates to the full block archive, and whether
   the provider gives notice before reducing Devnet history.
3. Whether its Devnet archive is operated independently of the other provider's
   storage and upstream block source.
4. The incident and recovery path when a required slot is missing or the two
   providers disagree.

If the answers cannot cover the sponsor's longest possible unresolved intent,
use a separately retained, continuously checked finalized-block archive with
off-host recovery before paid V4 routing. Until then, the journal's retention
and recent-header monitors pause new placements on weak evidence, but they do
not authorize releasing an uncertain sponsor reservation.
