# V4 development and read-only check — 29 September 2026

This is an internal engineering check of an **unaudited Devnet test-SOL
pilot**, not an independent audit or real-SOL release approval. Paid referral
routing and awards remain disabled. A link or deposit earns no reward.

## Checkout and operational evidence

Work started from clean `main` at `525a5f2`, matching the private repository's
remote `main`. Neither the local website nor the Devnet engine responded at
the start of this check. No round-opening engine, wager, cashout, deposit,
withdrawal, invite binding, or award claim was run during this work.

Fresh read-only checks on the two configured independent Devnet RPCs found:

- Canonical Devnet genesis, matching finalized ProgramData bytes, deployment
  slot `505220354`, and full account SHA-256
  `979cd44392d3e73d3fea446ddc4dada8ccc640005aa93356bfb44ff25dd61e3d`.
- Matching recent and historical produced-slot lists and sampled full-block
  evidence. This samples provider capability; it does not establish continuous
  archival coverage or provider truthfulness.
- Matching vault bytes: inactive, unpaused, no seed rotation required, active
  round ID 665, next round ID 666, zero unsettled stakes and reserved payout,
  and a 0.25 test-SOL operator bond.
- Matching round 665 accounts: revealed, no stakes, no outstanding bets, and
  no reserved payout. Retained cancelled round 654 also matched, with zero
  outstanding bets.
- The private sponsor journal passed SQLite `quick_check`, had no halt, and
  had no pending placement, cashout, or close intents. No journal was reset or
  reconciled by this check.

The local encrypted backup was initially about 8.6 hours old, beyond the
existing two-hour health bound. A new local backup cycle passed encryption,
throwaway restore, transcript replay, retention, archive digest, and live-code
checks, followed by a healthy freshness check. The archive and key remain on
this host; encrypted off-host custody and supervised scheduling remain open.

These results are point-in-time evidence. Recheck them and the user's intent
before another engine run. The default engine npm commands and
`scripts/start-devnet-engine.sh` still execute the legacy V2 entry point.
Current V4 operations use the separately reviewed
[candidate configuration](v4-engine-candidate-config.md).

## Cashout diagnosis and changes

An early browser ticket offer can arrive after a PlayBet is visible at
`processed`, while its placement receipt is not yet finalized. The receipt
reconciler previously treated agreeing processed/confirmed signature statuses
with two missing finalized receipts as an ambiguity and halted the sponsor.
A deterministic regression reproduced that failure.

The reconciler now returns `pending` only when both nonfinal successful
statuses agree on inclusion slot and confirmation level, their contexts are
valid, the slot follows the journal's observed slot, both finalized receipts
are absent, and both finalized heights remain within the saved blockhash
lifetime. The exact signed bytes, signature, journal state, and full sponsor
reservation remain held. No ticket is issued until the existing dual-provider
finalized receipt and deployment checks pass. Missing/conflicting statuses,
finalized status without a receipt, provider failure, and expiry still fail
closed. No ambiguous transaction gains a new blockhash or replacement bytes;
the post-expiry dual-archival absence proof is unchanged.

The referral cashout candidate reader also now samples its processed tip
after the account response, using the same bounded freshness helper as the
unbound path. The previous parallel read could finish its tip before the
newer account bank. Regressions reproduce that ordering failure and retain
the existing three-slot age limit and three-attempt bound. This does not
enable paid referral play.

The engine emits fixed-label elapsed-time records for quote stages and
ticket offers, including policy rejection and unavailable-provider paths.
Archival-floor provider failures identify only the method, `primary`/`audit`,
and an allowlisted error class. Timing records contain no account addresses,
signed transaction bytes, seed material, private paths, or RPC credentials.

## Read-only timing sample

Eight sequential samples of `scripts/probe-v4-cashout-rpc.mjs` produced:

| Read stage | Sample median | Sample maximum |
| --- | ---: | ---: |
| Finalized ProgramData batch | 1.466 s | 5.229 s |
| Processed ProgramData batch | 1.572 s | 4.758 s |
| Processed tips/heights | 0.884 s | 3.917 s |
| Whole synthetic read path | 5.253 s | 12.310 s |

Processed account-context skew reached nine slots, while the later processed
tips differed by at most two. The cashout quote's four-slot matching-account
context bound therefore remains necessary and can reject this provider state.
No context tolerance, ticket lifetime, or admission margin was widened.

This small synthetic sample includes program/floor reads but excludes real
browser candidate construction, placement finalization, exact-message fee
and validity checks, ticket delivery, sponsor signing, and transaction
inclusion. Its sample p95 equals the maximum; it is **not release-grade
p95/p99 evidence**. Measure those complete stages under the intended providers
and load before adjusting admission margins. The new timing records support
that future supervised diagnosis.

## Navigation and interface

A root-layout, wallet/network-scoped in-memory controller retains the exact
V4 signer and current one-shot flow across client-side site navigation and
browser back/forward. Returning to Game rereads deployment, grant, journal,
and position state. Queued bets remain route-local and disappear on departure;
returning does not place a wager or repeat a cashout click. Wallet, network,
and connection changes dispose retained resources and invalidate late async
work. Reloading or closing the tab still loses the key and requires wallet
reauthorization. The reload warning also applies while another site page is
visible. There is no background cashout or persisted browser signing key.

Independent code review also found two async scope gaps. A stale slot-read
failure now checks the refresh epoch before deactivating the retained signer.
V4 wallet actions and owner recovery check their scope before wallet approval
and immediately before the first broadcast, including when the scope changes
while signing is pending. After a send may have occurred, recovery continues
with the existing exact signature and bytes. Deferred-read, pending-signature,
and same-byte retry regressions cover these boundaries.

Verify, Bankroll, and Invite gain native form submission and explicit labels,
keyboard focus cues, and concise loading/error announcements. Invite offers
manual link copying when clipboard access fails. Bankroll performance reads
have a bounded timeout and retry control; unavailable data remains unavailable.
Long proof values and narrow performance grids wrap. Guide explains the tab
session lifecycle and preserves Devnet, custody, proof, and award limits.

## Validation

- Complete web suite: **217 passed**.
- Complete engine suite: **491 passed**.
- Web and engine typechecks passed.
- Optimized Next.js production build passed, with the web process stopped
  before the build and restarted only after success.
- The immutable V4 review bundle passed its artifact/source checks; the
  current review request passed all **189 source pins**. The original packet
  had 42 stale source pins at checkout; refreshing those identifies current
  review inputs and does not imply an independent audit.
- Production browser checks covered disconnected Game, Bankroll, Verify,
  Invite, and Guide, keyboard round verification and invalid amount feedback,
  and narrow layouts without horizontal overflow. Round 654 rendered as
  cancelled without a crash result; pressing Enter verified the revealed
  round 665 arithmetic. Browser history navigation worked while disconnected.
- Tracked private/runtime path checks and `git diff --check` passed.

Contract code, IDL, and candidate binary were unchanged, so no contract
deployment or new validator contract run was performed. Actual authenticated
history navigation, reload/disconnect disposal, assistive-technology behavior,
and Phantom cashout remain unverified by this read-only browser pass. The
production website is available locally for review; the Devnet engine remains
stopped.

## Remaining evidence

The real Brave/Phantom popup-free cashout P0 is still open. Local regressions
establish concrete failure modes and safe handling, not that these caused
round 653 or that the complete browser path now works. A new supervised trial
requires renewed user consent, fresh operational checks and backup, a bounded
engine run, and the user performing the wallet and wagering actions. A 0.01
test-SOL stake can be lost. Required evidence remains an early ready ticket,
on-chain `requestedBps > 0`, and automatic settlement checked on both RPCs.

Independent binary/economics review, sustained settlement operations,
complete latency evidence, and off-host recovery remain release gates.
