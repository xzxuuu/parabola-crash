# V4 sponsor journal backup (source only)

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
