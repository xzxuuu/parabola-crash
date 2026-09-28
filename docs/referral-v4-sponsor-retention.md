# V4 sponsor archive retention monitor

The source-only V4 sponsor can release an ambiguous placement reservation only
after checking finalized blocks on two independent RPCs through its saved
blockhash expiry. That check needs both providers to retain every block from
the intent's pre-signing finalized floor. The monitor samples how close the
shallower provider is to pruning that floor. It does not sign, send, release a
reservation, or change the journal.

## Run

Use the existing owner-only Devnet files
`target/devnet/private-rpc-url.txt` and
`target/devnet/private-audit-rpc-url.txt` with separate HTTPS provider hosts:

```sh
node --experimental-strip-types scripts/monitor-v4-sponsor-retention.mjs
node --experimental-strip-types scripts/monitor-v4-sponsor-retention.mjs \
  --journal /absolute/path/to/v4-sponsor.sqlite
node --experimental-strip-types scripts/monitor-v4-sponsor-retention.mjs \
  --journal /absolute/path/to/v4-sponsor.sqlite \
  --award-journal /absolute/path/to/v4-award.sqlite
```

The second form opens an existing owner-only V4 sponsor journal read-only. It
checks the saved Devnet genesis/program identity and measures the oldest
`reserved_unsigned` or `signed` placement, close, and cashout pre-signing
floors. A pending action with no saved floor blocks the check. The monitor
cannot reconcile a transaction or establish its absence; use the checked
[close recovery](referral-v4-close-recovery.md) path after expiry.
The [cashout recovery](referral-v4-cashout-recovery.md) path has the same
checked expiry requirement. A healthy retention reading does not release a
pending reservation; its exact archived blocks still need a successful proof.
The third form also checks the separate referral-award journal and its
owner-only signature witness. It includes any pending award's pre-signing
floor, including a valid one-entry witness-ahead crash gap. That gap blocks the
monitor until the [award recovery](referral-v4-award-keeper-operations.md)
imports and resolves the exact signature. Missing or mismatched witness data
makes the read-only check unavailable. Use both journal flags whenever award
delivery is enabled; `awardJournalChecked: false` means award exposure was not
measured. An award journal with a recorded halt also blocks the combined
check, even when its pending floor is still retained.
The first form checks only provider retention and reports `journalChecked: false`; its null pending
fields mean **unknown**, not zero pending intents. The provider-only form
reports `journal_not_checked` and exits with a warning even if both RPCs look
healthy. Never substitute it for a journal-aware operational check.

The JSON status is `healthy`, `warning`, or `blocked`. The exit codes are 0,
2, and 1 respectively; 3 means provider or journal evidence was unavailable.
The monitor suppresses RPC/library errors because they can contain credentials.
It reports the lower finalized head, the greater first-available block, and
the slot margin to the oldest pending floor. When retention is healthy, it also
compares both providers' produced-block lists over the latest 32 common
finalized slots and the newest produced block's hash, parent, previous hash,
and height. A missing or disagreeing sample exits nonzero. The same bounded
header check runs at V4 runtime startup and every retention refresh; failure
pauses new sponsor placements. Its warning threshold is 50,000 slots. A
pending legacy intent with no saved floor, a floor already pruned by
either provider, a provider window shorter than the 1,024-slot proof scan, or
substantially divergent finalized heads blocks the check. `pendingCloseCount`,
`pendingCashoutCount`, and their oldest floor fields are null without a journal; pending counts
include unsigned as well as signed intents.
`pendingAwardCount` and `oldestPendingAwardFloor` are null without the award
journal. A missing award pre-signing floor or witness gap blocks the combined
check. Both journals are opened read-only; the monitor never imports or
broadcasts a signature.

`getFirstAvailableBlock` is a retention hint, not a guarantee that every
intermediate block exists. A matching recent header is likewise a sample, not
a check of all transaction contents or historical coverage. A healthy result
is **not** an absence proof, an
archive SLA, or permission to release a reservation. The actual absence flow
still checks each produced block on both providers and persists a replayable
transcript. Run the monitor regularly during any future sponsor campaign, alert
on nonzero exit codes, and arrange independent archived block ingestion and
off-host journal backups before a provider prunes needed history. Scheduling,
alert routing, archive retention commitments, and an operational response plan
are release work, not implemented by this source-only CLI.
