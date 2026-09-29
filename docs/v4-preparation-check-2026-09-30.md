# V4 preparation and session check — 30 September 2026

Internal engineering work begun on 29 September and completed on 30 September
(Europe/Amsterdam) on the **unaudited Devnet test-SOL pilot**,
continuing from clean `main` at `8e82133`. Read the
[previous supervised-trial result](v4-cashout-followup-2026-09-29.md) first.
Paid referral routing and awards remain disabled; a link or deposit earns no
reward. No engine, wager, cashout, wallet approval, deposit, withdrawal, invite
binding, or award claim was performed in this pass.

## Read-only operational and timing evidence

Independent finalized RPC reads matched the full deployed ProgramData pin and
vault bytes. The canonical vault decoder showed inactive/unpaused, no seed
rotation required, active round 668, next round 669, zero unsettled stakes,
and zero reserved payout. The sponsor journal passed SQLite `quick_check`,
with no halt and no pending placement, cashout, or close intent. The local
encrypted backup freshness/digest check passed within its existing two-hour
bound. Off-host custody remains open. The web server responded; the engine
remained stopped.

The read-only RPC probe now samples fresh processed blockhashes, parallel
slot/height reads, and validity of one exact sampled hash after those tips.
It reports the existing two-slot/two-height comparison results without
changing production checks. Probe-only automatic rate-limit retries are
disabled, so provider failure is reported as unavailable without printing
provider error bodies. It loads no key, signed intent, or journal and sends
no transaction.

Twelve sequential synthetic samples produced:

| Read stage | Sample median | Sample maximum |
| --- | ---: | ---: |
| Finalized ProgramData batch | 1.336 s | 3.513 s |
| Processed ProgramData batch | 1.387 s | 3.105 s |
| Fresh blockhash | 0.375 s | 0.745 s |
| Parallel processed tips/heights | 0.906 s | 1.848 s |
| Exact sampled-hash validity after tips | 0.461 s | 1.091 s |
| Whole synthetic read path | 6.562 s | 11.197 s |

The synthetic tip and validity comparisons passed all twelve samples.
Processed account contexts differed by at most three slots; tip and height
skew each reached two. These observations do not diagnose the historical
round-668 predicate. The sample excludes journal receipt reconciliation,
exact-message fees, browser candidate/signing work, ticket delivery, and
transaction inclusion. Sample p95 equals the maximum at this sample size;
this is not complete stage/inclusion p95/p99 evidence or release approval.

## Preparation boundaries

The unbound and disabled paid placement quote paths checked slot, height,
validity, and cutoff evidence before the finalized-floor proof. Delayed
archival reads could consume the existing margin, yet completion started a
new quote age window and left the candidate signable. Deterministic
regressions reproduced certification after the betting cutoff.

Both paths now recheck independent processed tips/heights after the floor,
preserving nonregression, provider skew, and the existing slot/height margins.
They then check the original candidate hash on both providers with the fresh
maximum `minContextSlot`. Later validity contexts must also satisfy the same
slot, session, and applicable epoch cutoffs. Quotes record their newest
observed slot. The saved expiry bound and pre-signing floor remain unchanged.
Rejection at preparation leaves no sponsor reservation or signature.

Cashout quotes also check a late validity response against the existing flight,
session, and cashout-cap boundaries. A valid hash alone cannot certify a quote
after its observed context has crossed those limits. These guards add fresh
reads or rejection; they do not widen admission margins, ticket lifetime,
provider tolerance, or the signed transaction's expiry.

Sender receipt review, full deployment checks, exact signed-byte retry, held
liabilities, and post-expiry archival absence recovery remain in place. These
fixes establish concrete preparation failures, not that they caused the
historical Phantom trial or that browser cashout now succeeds.

The existing journal expiry uses newer latest-hash heights as a conservative
upper bound for absence recovery. Exact-hash validity proves current validity;
that upper bound does not certify twenty remaining heights for an older
candidate hash. No expiry was renewed or recovery made earlier in this pass.
Authenticated original-hash expiry evidence remains a separate limitation.
RPC samples are non-atomic and never guarantee subsequent inclusion.

## Session and interface

Session lease checks observe current wallet adapter identity, connection, and
owner state before authorizing the first send, including before React cleanup
has run. Adapter swaps retire retained controllers even for the same owner.
Invalidation advances the generation and drops retained signer/flow state;
reconnecting cannot revive an old lease. Teardown detaches references before
callbacks and still disposes the key if flow cleanup fails. Notification
failures cannot prevent disposal. Exact-signature recovery after a possible
send remains unchanged. The key remains in memory only, within this tab.

Verify offers a focusable, selectable value when clipboard copying fails.
Bankroll uses named second-level sections and identifies its advisory engine
snapshot separately from confirmed account checks. Invite displays the full
permanent referrer address, associates approval text with its cost and wallet,
and protects handle state from late responses after a wallet change. Its
service-status read is bounded and can recover through the existing retry UI.
No binding or award capability was enabled.

Cashout, placement-API, and opt-in absence diagnostics use fixed reasons or
allowlisted error classes. Provider-controlled messages, names, stacks,
getters, and serialization objects cannot enter these outputs or replace a
processing/rejection result. Absence-proof predicates and transcripts were
not changed.

## Validation and remaining gates

Full suites passed **241 web tests** and **510 engine tests**. Both typechecks
and the optimized production build passed after source freeze. The web server
was stopped before replacing its build and restarted after success. Focused
tests reproduced stale quote certification and a first send after disconnect
against the previous implementations. Independent internal review found no
remaining blocker in the quote, live-scope, Invite, diagnostic, or probe diffs.
This is internal review, not independent audit approval. No contract, IDL, or
binary changed, so no deployment or contract-validator run was performed.

Fresh production-browser checks recalculated revealed round 668 and matched
its stored result; its account-copy control reported success. Bankroll exposed
named Vault Equity and Performance regions and reported unavailable engine
and performance evidence explicitly. At an observed 480 CSS-pixel viewport,
Invite and Guide had no horizontal overflow. Enter opened navigation and
focused its first link; Escape closed it and returned focus to the toggle.
Keyboard navigation reached Invite and Guide. Invite's read-only service retry
returned the unavailable state with Retry still usable; disconnected claim,
binding, and award actions remained unavailable. Clipboard-denial fallback,
authenticated navigation, and assistive-technology behavior were not exercised
in that browser check. The temporary QA tab was closed and viewport restored.

All 196 source pins and the immutable V4 review bundle checks passed. New
content matched no configured private RPC URL or private-key marker, and the
tracked private/runtime path guard passed after staging. This is a bounded
content/path check, not a general secret-scanner guarantee. At completion,
the production web server returned HTTP 200 and the engine still had no
listener. The RPC timing and operational snapshots above are point-in-time
evidence and must be refreshed before another round-opening run.

The real Brave/Phantom cashout P0 remains open. Required live evidence is still
an early ready ticket, on-chain `requestedBps > 0`, and automatic settlement
checked independently on both RPCs. Authenticated page/history navigation,
complete latency tails, sustained settlement, independent binary/economics
review, and off-host recovery remain unverified. A further supervised trial
must use fresh operational evidence and a bounded run, with the user making
wallet approvals and the wager/cashout decisions. A 0.01 test-SOL wager can
lose and earns no referral reward.
