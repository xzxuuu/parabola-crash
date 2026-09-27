# V4 sponsor placement lifecycle V1 (source only)

`apps/engine/src/referral-v4-sponsor-lifecycle.ts` joins the reviewed dual-RPC
placement quote, the one-sponsor SQLite journal, and the finalized receipt
checker. `referral-v4-sponsor-sender.ts` adds an injectable, source-only send
boundary for already persisted bytes. Neither module holds a sponsor key or is
imported by the live V2 relay. Their current network policy is canonical
Devnet.

## Sequence

1. A trusted server caller builds the exact delegate-signed, sponsor-unsigned
   legacy transaction and passes configured, independent HTTPS RPC providers
   to `prepareV4SponsorPlacementV1`. The function copies candidate inputs,
   checks the full deployment pin and current chain state through both RPCs,
   records a dual-agreed produced finalized block as the pre-signing scan
   floor,
   refuses an existing intent for that campaign/round/owner, and commits one
   journal reservation before any sponsor signing.
2. `sponsorSignableV4TransactionV1` returns a copy of only the inspected
   transaction. The in-process capability is lost on restart; an unsigned
   journal reservation remains halted for archival reconciliation and cannot
   be signed again.
3. An external sponsor signer may sign those bytes. The caller passes its
   output to `persistSignedV4SponsorPlacementV1`. The coordinator verifies the
   exact message and both signatures, obtains a fresh dual-RPC quote for the
   same message, compares all economic and identity fields against the
   reservation, and requires the fresh finalized floor to be monotonic. A
   newer floor is allowed, but the earliest pre-signing floor stays in the
   journal; a regressed floor or a changed hash at the same slot halts the
   attempt. It then checks the fresh sponsor balance against **all** pending
   placement and close-fee commitments plus the wallet reserve, then durably
   saves signed bytes with a fresh checked block height. The commitment check
   and journal persistence run under one SQLite write transaction. Any failure after a
   signed candidate reaches this function halts the journal; the reservation
   stays held. Only saved bytes may enter a future send worker.
4. `reconcileV4SponsorPlacementV1` applies finalized success or failure to
   the journal only after the receipt checker verifies both canonical RPCs,
   the saved message/signatures, code pin, rent accounts, and exact sponsor
   balance delta. A missing, pruned, or disputed receipt never releases the
   reservation.
5. `reviewExactV4SponsorRetryV1` first runs receipt reconciliation. If the
   receipt remains pending, it checks a fresh dual-RPC processed height,
   blockhash validity, and the full linked ProgramData account at finalized
   **and** processed commitment. It then returns a copy of the originally
   persisted signed transaction. It cannot create a new blockhash or retry an
   unsigned reservation. Expiry, code change, incomplete RPC evidence, or
   journal drift halts retry while retaining the intent. Placement and close
   absence scans pause both kinds of exact retry while they inspect finalized
   history. A journal halted for any reason other than its specific restart
   reconciliation state cannot retry without manual recovery; the original
   halt reason is retained.
6. `sendPersistedV4SponsorPlacementV1` uses that receipt-first review for both
   initial send and retry. It passes a copy of only the saved signed bytes to a
   trusted server-owned transport with preflight enabled and no transport
   retries. A returned signature must equal the saved signature. A timeout is
   reported as `submission_unknown`, keeps the full reservation, and can only
   be retried after another receipt and blockhash review. A successful send is
   still pending until a finalized receipt is checked.

On a persistent sponsor journal, the local signer and both send and absence
helpers require an active `V4SponsorWorkerLock.runExclusive` operation for
that exact journal. A held file lock without the active async operation does
not authorize these actions. A placement or close absence proof must be
resolved in the same operation that scanned both archival providers; carrying
the proof into another operation cannot release its reservation. The
source-only `V4SponsorSerialWorker` coordinates those steps. In-memory test
fixtures can call the helpers without a worker.

The returned retry bytes are an authorization boundary for the source-only
sender, not a claim that inclusion is guaranteed. Chain state can advance
after any RPC read. The on-chain round and campaign checks remain
authoritative at execution. A future signer and production sender must use
server-owned provider configuration and persist-before-send ordering; they
must never accept a quote, RPC object, or retry transaction supplied by a
browser.

## Verification and remaining gates

`node --test --experimental-strip-types
apps/engine/test/referral-v4-sponsor-lifecycle.test.ts` covers exact reservation,
duplicate rejection, copied signer input, changed signed message, post-sign
cutoff and balance drift, later and regressed finalized floors, unsigned and
signed restart paths, exact saved-byte retry, ambiguous send, signature
mismatch, expiry, and a
changed ProgramData account while both finalized receipts are absent.

No V4 signer or transport is connected to the live app. The earliest floor is a durable lower
bound for a bounded absence scan, provided the finalized block history remains
complete; it does not prove absence alone. The source-only archive transition
commits a normalized checked-block transcript with the released intent and
replays it before a reviewed recovery halt clear. Provider coverage and the
release transition still need independent review and end-to-end tests. These source checks do not
activate paid referrals or change the live Devnet V2 route.
