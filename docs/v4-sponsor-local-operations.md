# V4 sponsor local operations runbook (staged)

This runbook is for a future dedicated V4 sponsor host. The live Devnet game
is V2; there is no production V4 sponsor journal, key, signer, or scheduled
worker to operate today. Do not point these commands at the live V2 engine.

## One journal, one signer

Keep one owner-only SQLite journal for exactly one finite-balance sponsor key
across all campaigns. The signer and sender must use only journal-approved
exact bytes, and a send acknowledgment is never a finalized receipt. A
restart with an unresolved placement or close keeps admissions halted until
receipt reconciliation or checked archival absence. Never manually change a
pending row or clear a halt to regain availability.

The source-only `V4SponsorWorkerLock` acquires a second SQLite write lock at
`<journal>.worker-lock.sqlite`. It rejects public directories, symlinks, and
hard-linked journal or lock files, and holds the lock until explicit close or
process death. A second process cannot acquire it while the first worker is
alive; after a crash, the journal's pending-intent startup halt still requires
receipt or checked-absence reconciliation. Cross-process contention and crash
release passed local tests. This lock is **not yet required by a live sponsor
gateway**. The future signer, senders, and absence workers must all run under
the same held lock; never use the class as evidence that unguarded call sites
are safe.
The lock now also queues up to 32 asynchronous actions in one process and
refuses to close while an action is active or waiting. Each action rechecks
the journal and lock file identities before it starts; an accidentally
replaced file fails the check. The lock also offers `drainAndClose()` for
graceful shutdown: it rejects new
actions, waits for already accepted queue entries, then releases the SQLite
lock. The source-only runtime's `shutdown()` stops new admission before using
that path. A forced process death still relies on restart reconciliation.
The source-only `V4SponsorSerialWorker` holds
one queue entry across placement quote, signing, persistence, and send, or
across a close or checked absence scan. Its transport checks ownership again
immediately before broadcast. A focused test exercised a placement send and
queued exact retry using a persistent journal. Direct calls to the underlying
signer, sender, and absence helpers now fail on a persistent journal unless
the caller is inside that lock's active serialized async operation. A delayed
callback cannot reuse an operation after it has finished, and nested
operations fail rather than deadlocking. Placement and close absence proofs
for a persistent journal can release a reservation only within the same
serialized operation that scanned both archival providers. The eventual gateway must expose
only this coordinated path and be independently reviewed for bypasses.

A source-only local Devnet signer now reads a Solana keypair JSON
from an owner-only regular file in an owner-only directory. It checks that the
key matches the journal sponsor, requires the held worker lock for that exact
journal, accepts only a prepared in-process placement capability or an exact
reserved close message, and returns sponsor-signed bytes for immediate durable
persistence. The placement path preserves the delegate signature and message;
the close path rechecks the sole close instruction and its saved PlayBet and
rent payer. It never broadcasts. Focused tests covered a released lock, broad
key permissions, wrong sponsor key, changed close message, exact signatures,
and persistence. Keep the lock held through persistence and send;
the current live engine does not use this adapter. A JS file key is suitable
only for the Devnet rehearsal and does not provide hardware custody.

## Local private files

Prepare separate owner-only directories for the journal, the backup key, and
encrypted archives. The encrypted backup script refuses a directory accessible
to group or other users. Generate one 32-byte random key with the
[`keygen` command](referral-v4-sponsor-backup.md) and keep it separate from
archive copies. Losing this key makes encrypted backups unrecoverable; storing
it with the archives defeats the separation.

Use a unique destination filename for every backup. Run the `backup` command
while the journal is active; it uses SQLite's online backup API and includes
committed WAL pages. Record both the plaintext snapshot SHA-256 and encrypted
archive SHA-256 in an operations log without logging RPC URLs or key contents.
Do not schedule or ship archives until key custody, storage quotas, and the
retention period have been reviewed.

Perform a restore drill into a new owner-only path with `restore`. The command
authenticates the encrypted archive, validates a throwaway SQLite copy with
its saved policy, and replays every placement, close, and cashout absence transcript.
Before any recovered journal is used by a signer, compare its saved genesis,
program ID, ProgramData pin, sponsor address, and limits to the intended
production configuration, then reconcile every pending receipt on-chain.
A successfully decrypted file alone is not authorization to clear a halt.

For a single local cycle on an **existing** V4 sponsor journal, use a fresh
archive filename each time and the exact reviewed, currently deployed V4
ProgramData hash:

```sh
V4_SPONSOR_EXPECTED_PROGRAMDATA_SHA256=<reviewed-deployed-v4-hash> \
node --experimental-strip-types scripts/run-v4-sponsor-local-cycle.mjs \
  /absolute/private/sponsor.sqlite \
  /absolute/private/archives/sponsor-YYYYMMDDTHHMMSS.pbe \
  /absolute/private/backup.key
```

The cycle checks the journal's saved code pin, creates an encrypted online
backup, authenticates and validates a temporary restore, runs the journal-aware
retention monitor, and compares live ProgramData and sampled finalized blocks
on both RPCs. It removes the temporary plaintext restore. It prints a compact
JSON result without paths, RPC URLs, or key contents. Save that JSON and alert
on a nonzero exit; an archive may still have been created if a later check
fails. `healthy: true` describes that one local sample and restore drill. It
does not certify a long-term archive or approve sponsor routing. The command
does not schedule itself or ship an off-host copy.

## Archive coverage and alerts

The [read-only retention monitor](referral-v4-sponsor-retention.md) accepts the
actual V4 journal path. Run it regularly against two independently operated
archival RPCs. Exit 0 is a current sample only; exit 2 needs investigation
before the saved floor approaches pruning, exit 1 blocks recovery, and exit 3
means evidence was unavailable. A run without `--journal` always warns and
cannot serve as the production check. Alert on every nonzero exit and keep
admissions halted whenever a pending intent cannot be reconciled.

Before enabling paid routing, establish a provider retention commitment or
continuous, durable dual-observed finalized block ingestion. Test a range
beyond the 1,024-slot absence scan, including full parsed transactions and
failed transactions, and monitor gaps and provider disagreement. The existing
read-only capability preflight samples only a short interval; it is not a
continuous archive. Off-host encrypted archive transfer, independent key
storage, retention enforcement, scheduling, alert routing, and restore drills
on a separate host remain operational release gates.
