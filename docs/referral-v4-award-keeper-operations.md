# Source-only V4 referral award keeper

The award keeper prepares and submits referral epoch actions using a dedicated
finite-balance fee payer. It is not part of the live V2 engine or the default
package scripts. The live Devnet program and served IDL are still V2. Do not
run the sender against Devnet until the V4 candidate, independent review,
archival recovery, backup, and rollout gates in the
[release handoff](v4-release-handoff-2026-09-27.md) are complete.

## Custody and setup

- Use a fee payer that differs from both the game operator and sponsor. Keep
  only enough SOL for fees in it. Store its Solana keypair JSON in an owner-only
  file in an owner-only directory.
- Give the award journal its own owner-only directory. Never share the sponsor
  journal path or copy an award journal into a second active worker.
- Set `ENGINE_V4_CONFIG_PATH` to the private, pinned V4 engine config;
  `ENGINE_OPERATOR_KEYPAIR` to the existing game operator key;
  `ENGINE_V4_AWARD_KEEPER_KEYPAIR` to the dedicated award payer key;
  `ENGINE_V4_AWARD_JOURNAL_PATH` to a new absolute SQLite path; and
  `ENGINE_RPC_URL` and `ENGINE_V4_AUDIT_RPC_URL` to independent HTTPS Devnet
  endpoints. The optional `ENGINE_V4_AWARD_POLL_MS` is 5,000–300,000 ms and
  defaults to 30,000 ms. Keep endpoint credentials and private keys out of
  the repository and command history.
- Create the journal once with
  `node --experimental-strip-types apps/engine/src/run-v4-award-keeper.ts --bootstrap`.
  Bootstrap binds the journal to the program, Devnet genesis, full deployed
  ProgramData digest, candidate IDL digest, escrow, and payer. It does not
  broadcast a transaction. It also creates an owner-only
  `.signature-witness.json` beside the journal. A normal run refuses a missing
  or mismatched journal or witness. Earlier source-only journals without a
  witness require manual review; the worker does not invent one on startup.

After the release gates are met, run one epoch with `--once <epoch-index>` or
start the supervised `--loop` mode. On each historical sweep the loop checks
the newest epoch first, then walks older epochs in batches of at most eight
checks with a one-second catch-up delay between idle batches. It sleeps for
the configured poll interval after an action or when caught up. The loop saves
its historical cursor in the same private award journal after each batch, so
a restart resumes an incomplete sweep. A completed sweep wraps to epoch zero
and checks older epochs again. The cursor is only a scheduling hint; a saved
signature and witness still determine what may be signed or recovered. The
sender resumes an unresolved signature before preparing another action, and
stops with a nonzero exit on a halt or RPC disagreement. Both providers must
report the exact pinned V4 deployment. The planner verifies finalized escrow,
epoch, and complete owner scans before constructing one action. The sender
rechecks the action ABI, signs with its own payer, saves the exact signed bytes
to SQLite, and only then broadcasts. Before signing, it also saves an agreed
finalized produced-block slot, height, and hash as the starting point for a
future bounded archive scan. A timeout preserves that signature for an
exact-byte retry on restart. A legacy pending award without this pre-signing
floor cannot restart into a new send.
Before inserting each signed attempt into SQLite, the sender durably advances
the separate witness with a chained digest and the full latest signed bytes.
It broadcasts only after SQLite commits and the two records agree. A crash
between those writes leaves the witness ahead and halts on restart. Preserve
the witness and its full signed bytes for independent review.

## Recovery boundaries

For the exact one-entry witness-ahead crash gap, first keep the worker stopped
and preserve copies of the journal and witness. Run `--recover-witness` with
the original payer, deployment pin, journal, witness, and independent RPCs.
This imports the witnessed signed transaction into SQLite as pending after
checking its chain prefix, signature, and instruction ABI. It does not
broadcast. The journal remains halted. Resolve its signature using
`--reconcile <signature>` if two finalized receipts agree, or
`--recover <signature>` after both archives cover blockhash expiry. Missing,
malformed, more-than-one-ahead, or unrelated halted state cannot be imported.
Do not treat a missing RPC status as proof of absence.

Only matching finalized receipts from both providers resolve a pending
signature automatically. A finalized execution error or conflicting receipts
halts the journal. If both finalized block heights pass the transaction's last
valid height without a receipt, the journal halts. Run `--reconcile <signature>`
if both providers later report the same finalized receipt. Otherwise run
`--recover <signature>` to scan both providers' complete finalized produced
blocks from the saved pre-signing floor through blockhash expiry. A missing,
pruned, malformed, or disagreeing block, an included signature, a changed
deployment, or a scan that cannot reach expiry leaves the journal halted.
Successful absence recovery persists the checked block transcript and proof,
replays them before clearing the halt, and replays every recovered absence on
each restart. This is an internal commitment check; archival truth still
depends on independent providers and their retention.
Do not upgrade the program while an award signature is unresolved: recovery
requires the journal's exact deployed ProgramData pin to remain current.
During award delivery, run the [retention monitor](referral-v4-sponsor-retention.md)
with both `--journal` and `--award-journal`. It includes pending awards and
the witness-only crash gap when measuring the shallower provider's archive
margin. An unchecked or unhealthy reading is not permission to sign a new
award.

Never delete the journal, clear its halt, reuse the payer with another award
sender, or sign a replacement manually. Preserve a failed scan for review.

## Local encrypted backup

Use a separate award backup key and new output paths in owner-only directories:

```sh
node --experimental-strip-types scripts/backup-v4-award-journal.mjs \
  keygen /private/award-backup-key.bin
node --experimental-strip-types scripts/backup-v4-award-journal.mjs \
  backup /private/award.sqlite /private/archive/award-001.pbe \
  /private/award-backup-key.bin
node --experimental-strip-types scripts/backup-v4-award-journal.mjs \
  restore /private/archive/award-001.pbe /private/restore/award.sqlite \
  /private/award-backup-key.bin
```

The source-only tool uses SQLite's online backup API, validates the snapshot
and a throwaway restore, checks every signed award row, replays every durable
absence proof, then encrypts with AES-256-GCM. It publishes only complete
owner-only files and refuses to overwrite an archive or restore target.
Backup checks that the independent signature witness matches the snapshot.
Restore deliberately does not recreate or include that witness. The sender
will not open the restored journal until a separately preserved current
witness matches every signed attempt.

For a single supervised local cycle, stop the award keeper first and prepare
**separate** owner-only directories for journal archives and witness
checkpoints. Run:

```sh
node --experimental-strip-types scripts/run-v4-award-local-cycle.mjs \
  /private/award.sqlite /private/award-archives \
  /private/award-witness-checkpoints /private/award-backup-key.bin
```

The cycle takes the same exclusive worker lock as the award sender. It chooses
new immutable names, encrypts the journal and complete witness separately,
authenticates a disposable restore of both, and checks the witness chain
against every restored signed attempt. It returns the two filenames, SHA-256
digests, and witness sequence/head without exposing signed bytes or keys.
If it fails after publishing one artifact, preserve that artifact for review;
the command does not report a healthy pair or remove a published file. A
missing witness or running signer causes failure. Use a separate backup key
from the sponsor journal. This local pair is **not** an off-host continuity
record, a schedule, or permission to resume from an older snapshot.

Run a read-only health check after each cycle and before using a local pair:

```sh
node --experimental-strip-types scripts/check-v4-award-backup-health.mjs \
  /private/award.sqlite /private/award-archives \
  /private/award-witness-checkpoints /private/award-backup-key.bin 86400
```

The final argument is the maximum age in seconds. This check chooses the
newest named artifact from **both** directories, rejects an incomplete pair,
authenticates and restores the pair into a disposable copy, and requires its
complete signed-attempt chain to equal the current journal and witness. It
exits nonzero on stale, missing, changed, or unrestorable state. Run it while
the award keeper is quiescent to avoid a transient witness change during the
check. Healthy local output does not establish off-host custody, historical
RPC coverage, or safe recovery after losing the current witness.

Keep the key separate from encrypted archives. The restore command checks
authentication and journal integrity; it does **not** establish that the
archive contains the latest signature. A restored older snapshot could omit
an award signed after that snapshot. The local witness detects this when it
survives, but copying a stale journal and stale witness together can still
conceal later signatures. Never let a restored journal authorize new signing
until an independently held, current continuity record and all later
signatures have been reconciled. Off-host witness custody and replication,
scheduled backups, and alerting remain open release gates.

Review the exact source pins in the
[independent review request](v4-sponsor-independent-review-request-2026-09-27.md).
