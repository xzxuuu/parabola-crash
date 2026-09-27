# V4 sponsor close-fee reservation and rent proof

**Source only, 27 September 2026.** `apps/engine/src/referral-v4-close-proof.ts`
and `apps/engine/src/referral-v4-close-retry.ts` are not imported by the live
V2 relay. They have no signer or private key. The latter has an injectable
send boundary, but no production transport is attached. V4 Play sponsorship
and automated closes remain disabled.

## Before a future close signature

`reserveVerifiedV4CloseFee` accepts one exact legacy Solana message: the
sponsor is its sole signer and fee payer, and its sole instruction is
`close_referral_play_bet_v4` with the journaled PlayBetV4 and saved sponsor in
that order. It reads two independently configured RPC endpoints. On Devnet,
both must use HTTPS and distinct providers. Both must agree on genesis, the
full pinned ProgramData account and loader link, the terminal PlayBet account,
the sponsor System wallet, the exact transaction fee, current blockhash, and
last valid block height. Finalized account and blockhash slots and current
block heights must each agree within two slots or heights. The PlayBet must
have its canonical PDA, bump, ABI,
round, owner, stored `rent_payer`, settled flag, and recorded rent. Its
`settled_slot + 216,000` retention deadline must be reached in both finalized
snapshots. A routine wait for retention or a sponsor fee-budget denial leaves
the journal usable; mismatched or divergent evidence halts sponsorship.

The verified quote then calls `V4SponsorLedger.reserveCloseFee` in the **same
SQLite journal** as placement sponsorship. An attempt reserves its exact
message hash and maximum fee before a future signer can call
`recordSignedClose`. That fee counts against the global rolling-day cap, the
campaign lifetime cap, and the sponsor wallet minimum-reserve calculation.
`pendingWalletCommitmentLamports()` includes both uncertain placement rent
and fees and uncertain close fees. A changed message, blockhash, account,
quote, or attempt cannot silently replace a pending close. The signed bytes
and signature must be persisted before any broadcast; exact retry returns
only the saved bytes. A restart with a pending close halts new admission and
cannot sign an unsigned pre-crash reservation.

## After a future close transaction

`reconcileV4SponsorClose` derives the signature from persisted signed bytes.
Two independent RPCs must return the same finalized transaction, status,
message, signature, fee, sponsor and PlayBet balance changes, pinned program,
and current account outcome. A successful close must show the exact saved
PlayBet rent leaving the account, the account absent afterward, and the
sponsor receiving `rent - network_fee`. Only then does the journal release
outstanding PlayBet rent and record the close fee as permanent sponsor cost.
A finalized failed close charges its verified network fee and keeps the rent
outstanding; a later attempt can be quoted and reserved separately. Missing
history after possible blockhash expiry, provider disagreement, or altered
account state keeps the commitment held and halts sponsorship for manual
reconciliation. An unsigned pre-crash attempt cannot be resolved by a simple
signature lookup; it needs exhaustive archival reconciliation.

`reviewExactV4CloseRetryV1` checks finalized receipts before offering a
retry. If neither provider has a receipt, both must still recognize the
original blockhash at processed commitment, report close processed heads,
and return the exact pinned executable and ProgramData at finalized and
processed commitment. It returns only the signed transaction already saved
in the journal. Placement, close, and cashout absence scans pause exact placement
and close retries. `sendPersistedV4SponsorCloseV1` passes a copy of those
saved bytes to an injected server-owned transport with preflight enabled and
transport retries disabled. A timeout remains `submission_unknown` and keeps
the full fee and PlayBet rent commitments. A returned signature that differs
from the saved one halts the journal. These source-only checks do not provide
exclusive signer custody or prevent a separate process from starting an
absence scan between review and send; a production worker must enforce that
exclusion and undergo independent review.
The source-only local Devnet key adapter can sign the exact reserved close
message under a held worker lock and return it to `recordSignedClose` for
durable persistence. It rejects an altered message, wrong sponsor key, and
released lock. This does not yet supply the serial worker that keeps the lock
through subsequent send and absence operations.

The ledger's low-level `recordFinalizedClose` and
`recordFinalizedCloseFailure` methods are **internal receipt sinks**. They
accept structured proofs for deterministic accounting tests and must not be
called from a browser, operator assertion, or future signer route. The
read-only dual-RPC checker is the production entry for those state changes.

The focused close suite checks success, failed closes, exact fee and rent
accounting, wrong rent payer, provider receipt disagreement, restart,
receipt-first exact retry, code and blockhash drift, and ambiguous send.
It does not constitute a live network close-worker test. A future release
still needs a reviewed exclusive signer and worker route, complete archival
coverage and ambiguity resolution, a second provider with sufficient
retention, and independent program and economic review.
