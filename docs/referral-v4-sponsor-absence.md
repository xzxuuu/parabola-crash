# V4 sponsor no-inclusion recovery (source only)

`apps/engine/src/referral-v4-sponsor-absence.ts` checks whether a pending V4
sponsor placement could have landed before its saved blockhash expired. It has
no signer, broadcaster, or live V2 import. The proof starts by halting new
sponsor admission, then reads two distinct HTTPS Devnet RPC hosts. A provider
error, disagreement, pruned block, or incomplete transaction stays unresolved.

## Finalized lower bound

New placement quotes save a produced, dual-RPC matched finalized block's
slot, block height, and hash **before** the sponsor signs. The absence scan
uses this block as its lower anchor and inspects the anchor itself, then every
produced finalized block through the first one whose height is greater than
the saved `lastValidBlockHeight`. Each block must link to the prior block by
parent slot and hash, and both providers must return matching full transaction
lists, including failed transactions. This keeps a usual blockhash lifetime
inside the 1,024-slot bound even when V4 was deployed long ago. If the floor
has been pruned or differs from the journal, the reservation remains held.

The lower bound relies on the future sponsor signer being exclusive to this
journal and producing no signature for an intent before its checkpoint is
saved. The source lifecycle reserves and records that checkpoint before it
offers bytes to an external signer. A future production signer must enforce
the same ordering and persist signed bytes before broadcast. The source-only
checker cannot establish how an unintegrated or compromised key was used.

Older rows without a saved finalized floor still scan from the pinned
ProgramData deployment block, including that block. A processed quote slot
may be on a dropped fork and cannot substitute for a finalized lower bound.
If deployment-to-expiry is more than 1,024 later slots or early history is
pruned, those rows remain unresolved.

## What counts as absence

The verifier checks canonical Devnet genesis, the exact full ProgramData hash
and upgradeable-loader link, the produced-slot lists, block hashes, parent
links, block heights, transaction signatures, resolved account keys,
instructions, fees, and results. A saved signed signature in any checked
block prevents absence. Any transaction whose resolved keys contain both the
sponsor and V4 program also prevents absence, even if V4 is invoked by CPI or
the transaction failed. This may hold a benign unrelated sponsor transaction;
it cannot turn that transaction into false proof of absence. A parsed JSON
message hash is never treated as the raw saved transaction-message hash.
Nested JSON object keys are canonicalized before hashing because the two
providers can return identical parsed transaction metadata in a different
field order. Arrays and values remain ordered and exact. A changed value still
causes provider disagreement.

`proveV4SponsorPlacementAbsent` returns a frozen proof branded to the exact
in-process ledger object and full pending row. A copied object, different
journal instance, row change, or proof reuse is rejected.
`resolveProvenAbsentV4SponsorPlacement` checks that brand again and compares
the full row under `BEGIN IMMEDIATE`. It commits `proven_absent`, exact zero
fee/rent costs, the block-stream digest, terminal slot/height, and the checked
normalized block transcript atomically. The transcript includes each checked
transaction's normalized shape, sponsor/program classification, and a per-block
hash. A 128 MiB bound rejects an oversized interval before any reservation is
released. `auditDurableV4SponsorAbsenceTranscript` replays the saved blocks and
all commitments read-only after a process restart; a corrupt, missing, or
incomplete transcript fails the check.
The intent key remains burned; rate and unique-owner history remain, while
the unspent fee and rent reservations leave the monetary caps. The journal
stays halted until all pending intents have been reconciled and an explicit
recovery step clears it. A restart retains the durable resolution but not an
in-process proof capability. The source-only
`clearV4SponsorHaltAfterAbsenceAudit` entrypoint replays every released absence
transcript under one SQLite writer lock before clearing the halt. Production
recovery must use that boundary along with its other receipt and provider
checks. The lower-level ledger halt-clear method also performs this replay
directly and cannot accept a caller-supplied no-op audit. Its other receipt
and provider checks still need independent review. The local
[backup procedure](referral-v4-sponsor-backup.md) copies the transcript with
the journal before pruning makes RPC replay unavailable.

This is a dual-provider archival observation, not a cryptographic Solana
non-inclusion proof. Distinct hostnames do not establish independent backend
ownership. A saved transcript proves internal consistency with the journal; it
cannot prove that the historical RPC responses were truthful after both
providers prune those blocks. Back up the journal and its transcript together,
and retain independent archive evidence. Production still needs selected
providers with monitored full history, an exclusive sponsor signer/sender,
incident procedures, and independent review of this transition before paid
referrals can be enabled. The read-only provider check and its limits are in
[`referral-v4-sponsor-provider-preflight.md`](referral-v4-sponsor-provider-preflight.md).

Focused tests include late reservations with the deployment history pruned,
legacy rows without a floor, a false floor, a possible placement in the
deployment block, failed transactions, CPI, a saved signature, copied and
cross-ledger proofs, a changed row, exact zero-cost release, and proof reuse:

```sh
node --test --experimental-strip-types apps/engine/test/referral-v4-sponsor-absence.test.ts
npm run typecheck -w @crash/engine
```

An opt-in, read-only parser smoke can exercise the full absence checker over a
short interval of current finalized Devnet blocks from both configured RPCs:

```sh
node --experimental-strip-types scripts/smoke-v4-sponsor-absence-parser.mjs
```

It uses an in-memory synthetic unsigned intent with an artificial short
expiry and the **currently deployed V2** ProgramData pin. It creates no wallet
signature, sends no transaction, and releases no real reservation. A passing
smoke demonstrates that the parser accepts those sampled real blocks; it does
not validate a V4 deployment or prove production archival continuity.
