# V2 Devnet cutover snapshot

The local snapshot is an **owner-only recovery point**, not a completed V4
rollback plan. It is stored under ignored `target/devnet`, outside Git. It
contains private signing keys and RPC credentials; never add or upload its
directory to the private GitHub repository. It has no off-host copy.

From the repository root, create a fresh snapshot while the current V2
ProgramData and served IDL still match their pinned hashes:

```sh
node scripts/snapshot-devnet-v2.mjs --run
```

The command checks canonical Devnet, the admin and program keys, exact V2
ProgramData and ELF bytes, the served IDL, the engine pin, and owner-only input
permissions. It uses SQLite's online backup API so committed WAL pages are in
the saved database. It publishes only after a `quick_check` and a complete
SHA-256 manifest, using a new directory each time. It prints the private path
and manifest digest; save those in the cutover record.

Verify a published copy without modifying it:

```sh
node scripts/snapshot-devnet-v2.mjs --verify \
  /absolute/path/to/backup-pre-v4-... \
  <manifest-sha256-from-creation>
```

Verification requires the exact manifest hash, checks all 14 saved files and
permissions, compares the ELF to the saved full ProgramData account, and
restores the SQLite file into a private temporary directory for an integrity
check. A wrong manifest hash fails. On 28 September 2026, the snapshot at
finalized slot **505065327** passed; its manifest SHA-256 is
`d531ed178338e9500d11755969798fa967e971b98e50164903fa8a688a81a1af`.
The saved database had 581 rounds through round 580, matching the live
database at verification.
On 28 September, a newer local snapshot at finalized slot **505148851** also
passed offline verification of all 14 files and the SQLite restore. Its
manifest SHA-256 is
`38fdb7b9a16b067984bd239c194c3dd8e055f3de72297b5fcb0852eee6eebc86`.
It remains under ignored, owner-only `target/devnet`; do not commit or upload
the snapshot because it contains private signing keys and RPC credentials.

Take another snapshot after the V2 engine is stopped and the vault is paused
and drained. Reverting the ELF later does not undo V4 on-chain transactions.
Restoring an old engine database after V4 sends could discard their journal or
receipt history and cause unsafe retries. A coordinated rollback must first
reconcile all V4 operator and sponsor intents, verify account compatibility,
then use the exact reviewed program, engine, IDL, and database state together.
The separate V4 sponsor journal requires its own encrypted backup and restore
drill.
