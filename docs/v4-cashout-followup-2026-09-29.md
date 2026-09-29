# V4 cashout follow-up — 29 September 2026

Internal engineering work on an **unaudited Devnet test-SOL pilot**, not
independent audit approval. Paid referral routing and awards remain disabled;
a link or deposit earns no reward. Work continued from clean `main` at
`e4c3103` after the [development check](v4-development-check-2026-09-29.md).

## Recovery defects reproduced and fixed

Cashout reconciliation had the same early-finality conflict previously fixed
for placement: both RPCs could agree on successful processed/confirmed
inclusion while finalized receipts were absent. It now waits only for matching
nonfinal status, inclusion slot, valid contexts following the saved journal
observation, and finalized heights within the original expiry. Exact bytes,
signature, and fee reservation stay held. Finalized booking, provider checks,
conflict handling, and post-expiry archival proof are unchanged. Negative tests
cover missing/asymmetric evidence, slot/status/error conflicts, finalized
status without a receipt, invalid contexts, and expiry.

Saved-byte retry also sampled validity concurrently with tips, then required
the earlier validity bank to follow those later tips. It now reads both tips
first and requests validity of the original signed blockhash with their maximum
`minContextSlot`. Stale validity, skew, expiry, and changed deployment still
reject; only saved bytes can be sent. Both defects failed regressions before
the fixes.

## Browser signing and interface

A retained ready ticket no longer selects popup-free cashout before the
returning page's grant and slot checks finish, or while its signer is inactive.
Cashout readiness is separate from wagering allowance: a spent allowance can
still cash out its existing bet. A fresh rejected grant clears prior activation.
Tests prove no send or consumed click after rejection, one-shot recovery after
a valid grant, and pending ambiguity after a prior click. No ticket lifetime,
freshness bound, or admission margin changed.

Mobile navigation focuses its links when opened, handles Escape, and closes
after outside focus or interaction. Game offers Play Balance and Wallet
recovery without advertising disabled new wallet wagers. Recent rounds use a
native list and expansion state; the graph announces phase changes without
announcing every multiplier. Copy results have status announcements. Focus
and reduced-motion coverage improved. Guide and metadata use current control
names and test-SOL language; refunded landing results do not fabricate a crash.

## Bounded rehearsal

The optional `ENGINE_MAX_ROUND_OPEN_ATTEMPTS_PER_RUN` supplements the durable
rolling 24-hour cap. It counts before the gateway call, including a lost
acknowledgement. Exhaustion blocks opening sends and new seed reservation;
observed on-chain opens, reveal, and settlement can still complete. An
unobserved last attempt remains prepared for inspection. Restart resets the
counter; it does not replace the daily cap. See the
[candidate configuration](v4-engine-candidate-config.md).

The user authorized a supervised Brave/Phantom trial of one 0.01 test-SOL
wager, which can lose and earns no referral reward. The user performed the
wallet approval and queued the wager. The agent prepared the controls and
observed the result; it did not approve a wallet transaction or click a wager
or cashout.

Fresh pre-run checks agreed on the pinned deployment and paired archival
sample. The vault was inactive/unpaused, required no rotation, and held zero
unsettled stakes/reserved payout, with active round 665 and next round 666.
Both databases passed integrity checks; local round 665 was revealed and
settlement-complete. The sponsor journal had no halt or pending placement,
close, or cashout. Nine confirmed opens were in the rolling day; the default
cap of 48 need not be raised. Paired operator/sponsor balances agreed and passed
reserve checks. A fresh encrypted backup passed restore, replay, retention,
archive digest, and deployed-code checks. Off-host custody remains open.

## Supervised trial result and recovery

The bounded engine run consumed its three opening attempts for rounds
666–668 without raising the daily cap. Rounds 666 and 667 were empty. The
user enabled an in-memory play session and queued a 0.01 test-SOL wager for
round 668. The browser showed the signed attempt as uncertain and did not
repeat it. Sponsor review halted with incomplete saved-byte retry evidence.
The local error narrows the rejection to the processed tip/height or original
signed-blockhash validity guards, before the sender's transport call. It does
not identify the exact predicate or, by itself, prove transaction absence.
No cashout ticket or on-chain cashout was reached.

The signed bytes and full reservation were retained. After round 668 was
revealed and the opening budget exhausted, the engine was stopped. The
existing offline absence-proof path checked **150 matched complete finalized
blocks**, from the saved signing floor through a terminal block beyond the
original expiry, and durably recorded the transcript. Only then was the
placement resolved as proven absent. No new transaction bytes, blockhash,
rebroadcast, or replacement wager were used.

Post-recovery independent finalized reads agreed that the vault was inactive,
round 668 was revealed, and unsettled stakes, reserved payout, round stakes,
and outstanding bets were zero. The user's Play Balance was unchanged at
**0.0200 test-SOL**. This is a stake-balance observation; wallet authorization
and engine transactions can still incur Devnet network fees. The sponsor
journal had no pending attempt or halt, and a new encrypted backup passed
restore, transcript replay, retention, archive digest, and deployment-pin
checks. The engine remains stopped. The local production web server was
rebuilt and restarted for inspection.

## Placement retry diagnostics

The next trial can distinguish fixed rejection reasons for original expiry,
malformed values, regressed tips, provider height/slot skew, false or stale
blockhash validity, changed deployment, and journal admission. A
`v4_placement_retry_timing` observation measures each review phase and each
primary/audit RPC method. The observer cannot authorize retry or alter the
admission result. Receipt-first ordering, all comparison bounds, exact signed
bytes, and halt/recovery transitions remain unchanged.

Diagnostics use fixed labels and allowlisted error classes. Arbitrary RPC
messages, error-name objects/getters, addresses, endpoints, blockhashes,
signatures, journal keys, and signed bytes are excluded. Regression tests cover
malicious error names/messages, throwing name getters, object coercion and
serialization, failed observers, and preserved reservation/transport guards.
Independent internal review found and verified the object-name privacy fix.
These diagnostics were added after the trial, so they cannot recover its
missing per-predicate or per-phase measurements.

## Validation and limits

- Full web suite: **220 passed**; full engine suite: **502 passed**. The final
  diagnostic serialization hardening also passed its **19 focused tests** and
  engine typecheck after review.
- Fairness suite: **4 passed**; both typechecks and production build passed.
- Current source references: **189 passed**; immutable V4 bundle passed.
- Production browser QA verified mobile Enter/Tab/Escape, focus return, narrow
  layout, named Guide sections, and disconnected wallet recovery.
- Live Brave/Phantom showed session activation and the user's queued wager;
  placement failed before cashout. Authenticated navigation/cashout remains
  unverified. Spending-limit labels now state SOL, and the copy describes the
  retained same-tab key and its disposal conditions.
- Live npm audit matched its existing two moderate advisories across fourteen
  affected packages. Those findings remain unfixed.
- Independent internal review found no additional blocker in recovery,
  cashout readiness, or rehearsal budget. No contract/IDL/binary changed.

These checks do not close the Phantom cashout P0. The supervised trial exposed
a placement retry gate before reaching ticket preparation. Live evidence still
requires an early ready ticket, positive on-chain `requestedBps`, and automatic
settlement checked on both providers. Complete stage/inclusion p95/p99,
authenticated navigation, independent binary/economics review, sustained
settlement, and off-host recovery remain unverified.
