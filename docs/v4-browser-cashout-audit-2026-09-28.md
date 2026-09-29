# V4 browser cashout audit — 28 September 2026

This is an internal Devnet review of the popup-free Play Balance path. It is
not an independent contract audit or a Mainnet release approval.

## Observed chain result

- The user's 0.01 Devnet SOL unbound wager in round 653 finalized at slot
  `505285120`, before start slot `505285147`.
- No cashout request was recorded. Two independent finalized RPC reads of the
  canonical PlayBet agreed on `requestedBps = 0`, `outcome = lost`, and a zero
  payout after the 2.1370× crash reveal.
- The engine logged two failed ticket quotes as an independent-provider or
  candidate-inspection error, then a cutoff error. The original generic error
  redacted the provider exception, so the exact failed stage cannot be
  established from this attempt. The browser never showed a ready popup-free
  cashout button. Do not treat this trial as a successful cashout test.

## Changes made after the trial

1. The browser begins ticket preparation when the canonical open bet is seen
   at `processed` commitment; it still requires a finalized read before
   releasing a terminal position. The sponsor independently requires a
   finalized placement receipt before it signs a cashout ticket.
2. A bet click uses the release identity pinned by the background watcher,
   avoiding a full ProgramData reload on the short click path. Live wager
   accounts are checked by the browser candidate, and the sponsor rechecks
   exact bytes and deployed code through two independent RPCs before signing.
3. The bet button closes 30 observed slots before the round's start slot.
   A preflight that nevertheless overruns the cutoff says explicitly that no
   transaction was sent.
4. The browser accepts up to eight slots of same-origin proxy transit lag for
   the unbound placement bank. The sponsor and program maintain their own
   checks. A bank nine slots old still fails the focused test.
5. Unexpected cashout quote provider exceptions now log only a controlled
   stage and error class. The browser-facing error remains generic so private
   RPC URLs and credentials cannot leak through it.
6. Existing Play Balance accounts now show `Reauthorize` first; initial
   `Fund & enable` is hidden once a balance exists. Expired or exhausted
   grants no longer display `Session Ready`.

The changes passed 184 web tests, 480 engine tests, web typecheck, and a
production web build. They have **not** passed a new live popup-free cashout
trial. Betting is paused at the user's request.

## Read-only follow-up — 29 September 2026

The two configured independent Devnet RPCs passed the existing read-only
archival preflight, including matching deployed ProgramData and recent and
historical finalized blocks. A new credential-redacting probe at
`scripts/probe-v4-cashout-rpc.mjs` sampled the main cashout quote read stages
without a bet, a signer, or a transaction. Over 12 sequential samples, the
finalized ProgramData batch had a 1.119 s median and 1.707 s sample p95;
the processed ProgramData batch had a 1.149 s median and 5.128 s sample p95.
These are small-sample observations, not release-grade p95 estimates. They
exclude browser candidate construction, exact-message fee and blockhash
checks, sponsor signing, and inclusion.

The processed account context gap between providers reached three slots in
the same 12 samples, even though their later processed tips differed by at
most one slot. The cashout quote now accepts up to four slots of context skew
**only when all account bytes, owner, executable flag, and lamports match**.
It still requires both processed contexts to follow the finalized deployment
context and later requires processed tips to agree within two slots. A focused
regression covers a three-slot acceptance, a five-slot rejection, and a
three-slot rejection when bet account bytes differ. Concurrent ProgramData
reads were tried and reverted after a separate six-sample probe showed no
latency gain and larger provider load.

The measured skew explains one possible intermittent quote rejection, but it
does not establish why round 653's two generic provider exceptions occurred.
The revised quote passed 482 engine tests and engine typecheck. The read-only
site is served locally while the betting engine remains stopped. No live
cashout was attempted during this follow-up. The P0 blocker remains.

## Timeout and retry follow-up — 29 September 2026

The browser previously aborted ticket offers after 12 seconds. The sponsor's
quote makes several sequential independent RPC reads, each with an eight
second HTTP bound, so the browser could abandon a valid quote while the
sponsor was still working. The offer transport now waits up to 24 seconds.
When a response arrives, the browser derives the usable window from the
server's 30-second click challenge and 20-second ticket lifetime, retaining
a two-second margin. A response carrying an old challenge still fails closed.
The click itself remains single-use, with its four-second acknowledgement
deadline and on-chain status recovery unchanged.

Direct provider reads in the quote now log a fixed method label,
`primary` or `audit`, and an allowlisted error class. The HTTP gateway also
restricts logged error names. A regression injects an exception whose name
contains a private URL
and confirms that neither the operator log nor the browser response leaks it.

A deterministic controller test shows a transient V4 settlement provider
timeout clearing on the next poll without restarting. This does not yet
demonstrate recovery of a live signed transaction under provider failure.
The changes passed 185 web tests, 484 engine tests, both typechecks, and an
optimized production web build. The site was restored for read-only review;
the betting engine is still stopped. No new wager or cashout was made.

## Ticket retry and expiry race follow-up — 29 September 2026

An identical browser retry previously constructed a new delegate-signed
candidate, which caused the sponsor to run another full independent RPC quote
and supersede the older response. The browser now retains the signed candidate
for up to 30 seconds after an offer transport failure. It retries the exact
bytes after two seconds; the sponsor shares an identical pending quote or
returns its still-usable ticket. This does not extend the ticket lifetime or
the on-chain cashout window. If the candidate ages out, the browser constructs
a fresh one. A changed candidate still supersedes the old quote.

An expiry race was also fixed in the sponsor pool. Pruning an old ticket could
erase the generation marker while its replacement quote was pending, causing
the replacement to fail as superseded. Pruning now preserves that marker until
the pending quote finishes. Ticket issue still checks the journaled placement,
exact signed transaction hash, and current capacity; clicks remain single use.
The UI reports a temporary ticket failure as a retry and clears it when a
ready ticket arrives. The wallet-approved cashout path remains available.

Deterministic tests cover the browser's scheduled retry with the same bytes,
referral and unbound flow recovery from an initial offer timeout, duplicate sponsor offers,
expiry during renewal, and changed-candidate supersession. The complete run
passed 187 web tests, 484 engine tests, both typechecks, and an optimized
production web build. These are local tests only. There has still been no
successful live popup-free cashout, and betting remains paused.

## Supervised browser retry — 29 September 2026

The user authorized one additional 0.01 Devnet SOL browser cashout trial.
Before opening rounds, both independent RPCs agreed on the reviewed V4
ProgramData and sampled recent and historical finalized blocks. The local
sponsor backup passed encryption, restore, replay, retention, and live-code
checks. The operator and sponsor had enough Devnet test SOL for a bounded
attempt. Round 659 opened while the user reauthorized the tab and settled
empty. Rounds 660 and 661 were also missed during the betting window. The
engine was stopped after round 661 revealed and settled. No new cashout was
tested.

The user reported that Place bet was disabled. Brave showed a Ready session
with 0.01 SOL allowance, but the game panel instead said `Resolve the previous
placement first` and `Bet submission is uncertain`. The engine had rejected
a late round-660 placement before recording a sponsor intent (`unbound betting
round is ineligible`). The existing HTTP 409 contained an exact `attempt:
{ kind: "none" }` after the ingress work had finished, but the browser discarded
that proof and kept its attempted flow indefinitely. Both independent finalized
RPC reads found the Round accounts and no canonical PlayBet for rounds 660 or
661. Both read the owner's PlayAccount balance as 20,000,000 lamports; no
0.01 SOL wager was spent in these two rounds.

The browser now treats only that exact completed 409 with `attempt.kind = none`
as a terminal pre-journal rejection. It clears the attempted flow and tells
the player that no bet was sent. A timeout, malformed response, `processing`,
or any journaled state remains uncertain and cannot be retried blindly. The
HTTP contract is covered by engine and browser tests; the web suite passed
188 tests, both typechecks passed, and the optimized web build completed.
The operator store was backed up and passed SQLite integrity checking. A fresh
encrypted sponsor backup passed its full local cycle after the empty rounds.

The original live popup-free cashout blocker remains open. A new browser
trial must start only after the updated page is loaded, the tab session is
reauthorized, and the player is watching the betting window. The engine is
stopped until then.

## Round 662 browser preflight — 29 September 2026

After the browser rejection fix, the user refreshed and reauthorized a new
0.01 SOL per-bet and total-spend session without adding funds. Round 662
showed the new `Betting closed during verification. No bet was sent` result.
The engine sponsor journal still had no new placement, and two independent
finalized RPC reads found the Round but no canonical PlayBet. Both read the
player's PlayAccount balance as 20,000,000 lamports. The round revealed and
settled empty before the engine stopped. This is another failed admission,
not a cashout test or a player loss.

The unbound click path performed a separate verified grant read before its
candidate builder fetched a fresh seven-account bank and verified the same
grant again. The first read was removed for the unbound route only; the
candidate still checks the grant, balance, round, code link, and delegate,
and the sponsor independently quotes the exact signed bytes on two RPCs.
The page also preferred a possibly older wallet-RPC slot over a newer live
engine slot when deciding whether Place bet remained available. It now uses
the newer valid observation. A missing slot while the engine is paused shows
`Checking slot` instead of wrongly instructing another reauthorization.
Five read-only samples of the actual same-origin proxy's seven-account
processed batch took 186–699 ms, followed by processed-tip reads of
351–565 ms; these small samples do not establish a worst-case browser
preflight latency. The updated web suite passed 189 tests, web typecheck,
and the optimized build. No live admission or cashout has yet validated the
revised timing. A private post-round engine backup passed SQLite integrity
checking; the engine remains stopped.

## Round 663 ambiguous placement — 29 September 2026

The user reauthorized a 0.01 SOL session and attempted the supervised bet.
The browser showed `Sponsor checking the bet. Watch this round's on-chain
position.` The sponsor saved a signed unbound placement at observed slot
505514771, only 18 slots before round 663's start slot 505514789. Its
signature had no finalized receipt on either provider, and the canonical
PlayBet PDA was absent. The saved blockhash expired at height 492764138.
The engine was stopped after round 663 revealed with no settlement backlog.
There was no cashout request or player loss in this attempt.

The offline receipt retry hit the exact `V4 sponsor finalized placement
receipt is ambiguous` halt. Recovery previously rejected that halt before it
could run the existing checked absence path. Recovery now admits only that
exact additional halt reason; it still requires an exhaustive dual-provider
archival absence proof after expiry and cannot clear a generic provider
disagreement. The proof scanned through terminal slot 505514918 and height
492764139, marked the placement `proven_absent`, and cleared the journal.
Both independent finalized RPCs then read the player's PlayAccount at
20,000,000 lamports and found no round-663 PlayBet. A new encrypted journal
backup passed restore, transcript replay, retention, and live-code checks.

The UI now closes Place bet 80 slots before the round start and displays the
click cutoff. The server requires 50 remaining slots at its quote check,
before reserving and signing the sponsor intent. These margins prevent this
particular near-start signing path but are provisional until p95/p99 latency
is measured on the intended providers. Recovery, ingress, and HTTP tests and
both engine and web typechecks passed. A live cashout still has not been
observed.

The user then authorized one more supervised trial and reauthorized a session
with a 12,000-slot life, 0.01 SOL per-bet limit, and 0.01 SOL total allowance.
Rounds 664 and 665 revealed with no journaled placement, no canonical PlayBet,
and zero settlement backlog. Both finalized providers read the PlayAccount at
20,000,000 lamports after round 665. The user reported clicking immediately
but seeing `Too close to the start slot`; no separate placement notice was
visible afterward. The 80-slot click guard leaves about 60 of the 140 lead
slots usable, and the helper text could switch to the cutoff message during
an accepted click without confirming that the click handler ran. The UI now
shows `Bet click received` immediately on handler entry, keeps a distinct
`Checking this bet` helper while the handler is active, and names engine
unavailability before the cutoff reason. The bet panel now counts down to the
actual click cutoff in slots and approximate seconds, instead of relying on
the round's later takeoff countdown. The engine is stopped. No cashout
trial was reached in these two rounds.

## Remaining release blockers

| Priority | Finding | Required evidence or action |
| --- | --- | --- |
| P0 | Popup-free cashout was unavailable throughout a real flight. | Reproduce the ticket quote with safe stage diagnostics, fix the cause, then observe a live request, on-chain `requestedBps > 0`, and automatic settlement on two independent RPCs. |
| P0 | A single provider timeout can delay the settlement worker and round progression. | Bound retries and alerts under a supervised operational setup; demonstrate recovery without an operator restart, including a signed attempt in flight. |
| P0 | The browser and sponsor depend on RPC timing during short betting and cashout windows. | Measure p95/p99 candidate, quote, offer, and inclusion latency on the intended independent providers under load; set admission margins from those measurements. |
| P0 | Deployed economics and authority controls still need independent review. | Obtain a third-party review of the exact binary, vault solvency, referral liability, operator and admin powers, and failure recovery before real-value launch. |
| P1 | Backups and archival reads are local/single-host. | Add encrypted off-host custody, automated restore drills, archival coverage alerts, and a second operated settlement path. |
| P1 | The referral campaign is not funded or enabled for paid routing. | Review the economics and abuse resistance, fund a bounded campaign, then separately authorize paid routing after the game path is sound. |

## Safe pilot state

Round 665 revealed and settled with zero backlog. The operator engine is
stopped; its 85-round daily opening cap has been reached. The sponsor journal
is clear after the checked absence recovery. The player's Play Balance is
0.0200 SOL on two independent finalized RPCs. The website remains available
for read-only review and wallet balance controls. The local encrypted backup
cycle passed after round 663. No further Devnet wager should be opened
without the user's renewed supervised-test choice.
