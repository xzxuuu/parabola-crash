# V4 sponsor journal backup

> Current Devnet status: the deployed V4 pilot has an existing sponsor journal.
> Local encrypted backup, restore, replay, retention, and deployment checks passed
> on 29 September 2026. The archive and key remain on the same host; off-host
> custody and scheduled operation are still pending. Older V2/source-only
> rehearsal statements below are historical. Recheck health before operation.

`backupV4SponsorJournal` creates a consistent local SQLite snapshot using
Node's [online backup API](https://nodejs.org/download/release/latest-v24.x/docs/api/sqlite.html#sqlitebackupsource-db-path-options).
It reads the source database without changing journal state and includes
committed WAL pages. The new snapshot is staged in a private directory,
checked with SQLite `quick_check`, and checked for a unique journal identity,
pending placement, close, and cashout counts, and complete absence transcript
row counts for all three actions. A throwaway
copy is then opened with the journal's exact saved identity and limits so that
startup row validation and every durable absence-transcript replay must pass
before the backup is published. The final
hard link fails if the requested backup path already exists; it never
overwrites an earlier snapshot. The result includes a SHA-256 of the complete
backup file.

The local encrypted wrapper uses a separate 32-byte random key file,
AES-256-GCM with a fresh nonce, and a versioned header. It stages the complete
encrypted file in a private directory and hard-links it into place only after
encryption finishes; an existing archive is never overwritten. Restore
authenticates the ciphertext, then uses the validated SQLite backup path to
publish a new owner-only journal file. Keep the key separate from the archive.

For a source-only V4 journal, use an owner-only directory and choose **new**
output paths:

```sh
node --experimental-strip-types scripts/backup-v4-sponsor-journal.mjs \
  keygen /private/directory/v4-backup-key.bin
node --experimental-strip-types scripts/backup-v4-sponsor-journal.mjs \
  backup /absolute/path/to/v4-sponsor.sqlite \
  /private/directory/new-v4-sponsor-backup.pbe \
  /private/directory/v4-backup-key.bin
node --experimental-strip-types scripts/backup-v4-sponsor-journal.mjs \
  restore /private/directory/new-v4-sponsor-backup.pbe \
  /private/directory/restored-v4-sponsor.sqlite \
  /private/directory/v4-backup-key.bin
```

The source, key, encrypted archive, and restored journal must be owner-only;
the output directory must also be owner-only. The tool reports plaintext
snapshot and encrypted archive SHA-256 hashes without exposing key material.
Store the key independently and test restore from a copied archive before
depending on it. Copying only the SQLite main file with `cp` while a WAL is
active can omit committed journal changes; use the online backup utility.

The local replay does **not** prove that two RPC providers supplied truthful
historical blocks. On restore, instantiate the journal with the exact saved
identity and limits, verify the backup hash, rerun
all three durable absence auditors for every `proven_absent` placement, close,
or cashout, and
reconcile every pending placement, close, and cashout intent before clearing a halt.
For a cashout with no finalized receipt after expiry, use the checked
[cashout absence recovery](referral-v4-cashout-recovery.md) path. A backup
alone does not prove absence.
The `clearHaltAfterReconciliation` method now replays every absence transcript
itself inside its SQLite writer transaction. Production recovery must still
check the other placement and close receipts and provider state before calling
it.

This backup tool is not connected to the live V2 engine, not scheduled, and
does not copy the encrypted archive off-host. It cannot substitute for
continuous finalized-block ingestion before an RPC provider prunes history.
No paid V4 route is enabled by taking a snapshot.

## One-command local cycle

For each future scheduled run, the source-only wrapper chooses a new archive
name and invokes the checked backup, restore, retention, and live-code cycle:

```sh
V4_SPONSOR_EXPECTED_PROGRAMDATA_SHA256=<exact-full-deployed-ProgramData-hash> \
node scripts/run-v4-sponsor-backup-cycle.mjs \
  /absolute/path/to/v4-sponsor.sqlite \
  /private/archive/directory \
  /private/path/to/v4-backup-key.bin
```

The archive directory must already exist and be owner-only. The wrapper
publishes a new `.pbe` file each run, never overwrites an earlier archive, and
reports a nonzero exit if any check fails. Its JSON includes the archive path
when an encrypted file was already published, even if a later check failed;
preserve and inspect that file. The wrapper hashes the final encrypted file
again after the restore drill and requires it to match the publisher's digest.
An exclusive `.v4-sponsor-backup-cycle.lock` directory prevents overlapping
runs in the same archive directory. It contains an owner-only `owner.json`
with the process ID and start time. A normal run removes the lock after its
child exits. A terminated run leaves it in place; inspect that process and any
published archive before manually removing a stale lock. Never remove a lock
while its process or child is still running.
A run writes an owner-only `.v4-sponsor-backup-status.json` atomically in the
archive directory. It records `running` before the backup child starts and
`healthy` or `failed` after the child closes and the archive digest is checked.
The status contains no key or RPC URL. A scheduler can invoke the read-only
local check with a maximum age chosen for its cadence:

```sh
node scripts/check-v4-sponsor-backup-health.mjs \
  /private/archive/directory 7200
```

Exit 0 means the latest run completed within that many seconds and its local
encrypted archive still has the recorded digest. Exit 1 means a missing,
running, failed, overdue, or damaged run, or a remaining lock; route every
nonzero exit to an operator. This check does not assess off-host custody or
continuous archival RPC coverage. The one-command cycle itself should also
alert on a nonzero exit; freshness catches a missed scheduler invocation.
A disposable empty journal pinned to the live
V2 ProgramData passed this full local cycle against the configured Devnet RPCs
on 27 September 2026. That proves the wrapper and local restore path, not V4
custody, off-host recovery, or continuous archival block coverage.

An external scheduler can invoke this one-shot command and alert on a nonzero
exit. No scheduler or alert recipient is configured yet. The live Devnet V4 pilot
has a sponsor journal and currently uses supervised local backup cycles. Do not treat local archives alone as
off-host backups; store encrypted copies and the key under separate custody
before a paid campaign.
