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

The user authorized a supervised Brave/Phantom trial and will perform wallet
approvals and wager/cashout clicks. The proposed trial is one 0.01 test-SOL
wager, which can lose, and earns no referral reward. No agent wallet operation
or wager was performed during the code changes.

Fresh pre-run checks agreed on the pinned deployment and paired archival
sample. The vault was inactive/unpaused, required no rotation, and held zero
unsettled stakes/reserved payout, with active round 665 and next round 666.
Both databases passed integrity checks; local round 665 was revealed and
settlement-complete. The sponsor journal had no halt or pending placement,
close, or cashout. Nine confirmed opens were in the rolling day; the default
cap of 48 need not be raised. Paired operator/sponsor balances agreed and passed
reserve checks. A fresh encrypted backup passed restore, replay, retention,
archive digest, and deployed-code checks. Off-host custody remains open.

## Validation and limits

- Full web suite: **220 passed**; full engine suite: **499 passed**.
- Fairness suite: **4 passed**; both typechecks and production build passed.
- Current source references: **189 passed**; immutable V4 bundle passed.
- Production browser QA verified mobile Enter/Tab/Escape, focus return, narrow
  layout, named Guide sections, and disconnected wallet recovery.
- Live npm audit matched its existing two moderate advisories across fourteen
  affected packages. Those findings remain unfixed.
- Independent internal review found no additional blocker in recovery,
  cashout readiness, or rehearsal budget. No contract/IDL/binary changed.

These checks do not close the Phantom cashout P0. Live evidence still requires
an early ready ticket, positive on-chain `requestedBps`, and automatic
settlement checked on both providers. Complete stage/inclusion p95/p99,
authenticated navigation, independent binary/economics review, sustained
settlement, and off-host recovery remain unverified.
