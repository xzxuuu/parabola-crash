# V4 paid referral release handoff — 27 September 2026

## Local V2-to-V4 upgrade rehearsal — 28 September 2026

`bash scripts/test-v2-v4-upgrade.sh` loads the pinned V2 rollback ELF at the
Devnet program address in a disposable local validator, creates a V2 vault,
ExitGuard, LP position, Play Balance, and delegated session, and upgrades that
address to the exact staged V4 ELF. The test confirms ProgramData bytes,
unchanged legacy account bytes and balances, V4 decoding of the legacy
accounts, creation of the V4 referral router, a post-upgrade LP withdrawal,
and a delegated Play wager with cashout request. After reveal, the actual V4
mixed-version gateway scans that migrated PlayBet, calculates its payout, and
prepares its permissionless settlement instruction. The durable mixed V4
executor then signs and journals the settlement, and a restarted instance
reconciles that same signature against a finalized localnet receipt before
the test accepts the updated Play Balance. The rehearsal uses two loopback
names for one validator; it does not test independent Devnet RPC operations.
This passed locally on 28 September.
Its pinned V2 inputs are in
[`review-candidates/v2-devnet-2026-09-28`](../review-candidates/v2-devnet-2026-09-28/README.md).
It does not replace a live Devnet upgrade smoke test, an independent review, or
the sponsor archival and off-host backup gates.

## Current state

The live Devnet program and served web IDL remain V2. V4 paid referrals are
source-only and disabled. No V4 sponsor key, production transport, or live
gateway is configured. Do not describe an Invite link as earning SOL yet.
The exact source-only [V4 candidate review bundle](../review-candidates/v4-devnet-2026-09-27/README.md)
is committed in the private repository without keypairs or RPC credentials;
CI verifies its hashes and its source-file lineage. This is a review artifact,
not a deployment approval.

The current source implements the exact placement inspector, dual-RPC quote,
one-sponsor SQLite budget journal, finalized receipt checks, checkpointed
absence proof, durable checked-block transcript, receipt-first exact-byte
retry, a source-only sender boundary, and close-fee/rent accounting. A send
acknowledgment is not a finalized receipt. An ambiguous send keeps the full
reservation. The finalized floor is recorded before signing; an expired
reservation can be released only after a dual-provider scan through the first
finalized block beyond its saved blockhash validity height.
The source-only [close absence path](referral-v4-close-recovery.md) now applies
the same expiry rule to close fee reservations while keeping PlayBet rent
outstanding. Neither path is wired to a live signer or V4 route.
The source-only [close retry and send boundary](referral-v4-close-fee-proof.md)
now performs receipt-first exact-byte review and keeps an ambiguous broadcast
reserved. Both absence scans pause placement and close retries. The journal
also requires an owner-only parent directory for its SQLite WAL and rejects
symlinked database files. No exclusive production worker has been attached.
The source-only [worker lock](v4-sponsor-local-operations.md) now uses a
separate held SQLite write transaction to exclude a second local worker. Its
cross-process test proved contention while the first process was alive and
reacquisition after a forced process exit. The lock also serializes
asynchronous actions within a process and detects replaced journal or lock
files. No live V4 gateway currently requires that lock.
The source-only [local Devnet signer](v4-sponsor-local-operations.md) now binds
the exact prepared placement to that held lock and the journal sponsor key.
Its focused test signed and durably persisted a placement, and rejected a
released lock, broad key permissions, and a wrong key. It neither broadcasts
nor integrates with the live engine. It now also signs only a reserved close
message after checking its saved PlayBet, sponsor rent payer, sole instruction,
and worker lock; the focused close test persisted that signature. A worker
that serializes signing, sending, and absence scans is now source-only. The
`V4SponsorSerialWorker` holds one queue entry from quote through broadcast
or through an archival absence proof and journal transition. Its transport
rechecks lock ownership immediately before broadcast. The underlying helpers
now reject persistent-journal signing, sending, or absence proof outside the
lock's active serialized async context. A live gateway and independent bypass
review are still required.
The Devnet [startup ProgramData guard](../apps/engine/src/programdata-guard.ts)
now accepts the served V2 settlement ABI only with the exact current V2
ProgramData, and the checked-payout ABI only with the exact reviewed V3 ELF.
It recognizes the staged V4 candidate ELF but refuses to start this V2
runtime on it. A child-process test confirmed the V4 candidate causes
startup to exit before listening and releases the operator lease. The
configured private RPC still returned the canonical Devnet genesis and exact
current V2 ProgramData pin in a read-only sample. This is a cutover safety
gate; V4 runtime integration remains required.
The source-only [V4 deployment preflight](../apps/engine/src/referral-v4-deployment-gate.ts)
now requires two independent HTTPS Devnet RPCs to report the canonical genesis,
the same finalized full ProgramData pin, and the exact staged V4 executable.
It also checks the candidate IDL bytes and identity before reading RPC state.
This preflight is not attached to the live V2 process and does not approve a
V4 rollout; each placement and cashout quote must still recheck code at use.
The source-only [V4 runtime composition root](../apps/engine/src/referral-v4-runtime.ts)
now opens one persistent sponsor journal and exclusive worker lock only after
that deployment preflight. It checks the sponsor key under the lock and gives
placement and cashout gateways the same worker, pins, and budget journal.
Its shutdown path now stops admission and drains accepted sponsor operations
before closing the journal; immediate close still rejects active work.
Caller-owned IDL bytes, provider references, and campaign policy are copied
before asynchronous reads so the gateways use the reviewed snapshot.
Archival RPC genesis and endpoint independence are checked at startup, while
the source-only runtime now also requires both providers' first available
blocks and finalized heads to pass the retention policy before creating its
journal or gateways. It rechecks with actual journal pending floors before
opening admission; the restart halt separately blocks unresolved intents.
This checks available lookback, not every intermediate block or future pruning.
It now refreshes that policy every 30 seconds and
pauses **new placement** if the result is unhealthy, the journal is halted,
or the last successful check is more than 60 seconds old. Placement
capabilities report disabled while paused; existing cashout and close work
can continue. Startup and each healthy refresh also compare a recent produced
block list and finalized header on both archival providers; the read-only CLI
does the same. A live provider-only sample agreed at finalized slot 504927108
with a 1,294,958-slot reported lookback. It did not check a V4 journal or
continuous coverage. Continuous block
coverage and a monitored production archive remain release gates.
The normal V2 entry point does not call this composition root.
The [dependency audit](dependency-audit-2026-09-27.md) found no RustSec
vulnerability advisory in the root lockfile, one informational unmaintained
transitive Rust crate, and two known npm advisories propagated to 14 moderate
package nodes. CI now fails on a new npm advisory or changed reviewed path
and runs a pinned Rust lockfile audit. The existing npm findings remain open
for a compatible dependency migration review.
The source-only [mixed settlement sender](../apps/engine/src/mixed-v4-settlement-executor.ts)
now takes the checked four-generation planner output, signs at most four
terminal instructions after a ProgramData recheck and operator fee-reserve
check, and commits the exact signed bytes to the engine's FULL-synchronous
SQLite journal before broadcast. A restart requires
[two matching finalized receipts](mixed-v4-settlement-receipts.md) before it
marks the attempt terminal, and rebroadcasts only those same bytes while the
blockhash remains valid.
An expired unknown attempt halts until the source-only
[checked archive recovery](mixed-v4-settlement-receipts.md) proves the exact
signature absent from a saved pre-signing floor through blockhash expiry.
  A mismatched transport signature, stale status, or damaged journal also halts.
  The journal identity
  binds program, operator, network, ProgramData, and IDL pins. This sender is
  available through an optional controller seam, but not instantiated by the
  live V2 entry point; it has no production operator wiring yet. The seam
  preflights all four filtered account scans before round opening and runs the
  durable sender before declaring a closed Round fully settled, even when a
  confirmed read already reports zero outstanding bets. A finalized failed
  attempt keeps the next round closed. Focused controller tests exercise these
  gates, and the localnet V4 Play test exercises the unopened scan preflight.
  The sender itself now supplies the controller preflight and refuses a new
  round while any exact signed settlement is still pending in its journal,
  even if the local round store lost its settlement candidate.
  The mixed candidate gate now verifies the full Vault, ExitGuard, and Round
  layouts and the controller's open, capture, reveal, and cancel instruction
  ABI alongside the four settlement generations. The staged Devnet-key V4
  IDL passed this source check; the ELF still needs independent behavioral
  review before any live cutover.
Journal replay also binds each saved terminal instruction to its recorded
round PDA and settle/refund action.
The sender now persists the exact finalized receipt digest, slot, and fee.
A finalized failed batch halts automatic signing until an operator explicitly
acknowledges the matching digest after a fresh two-provider receipt and
deployment check. This prevents repeated fee spend on an unchanged failure;
the live operator still needs a reviewed failure-response procedure.
The source-only [V4 Play cashout inspector](../apps/engine/src/referral-v4-cashout-inspector.ts)
checks the delegate-signed, sponsor-unsigned request against the candidate
IDL, exact round/PlayBet/session accounts, signer flags, and fee cap. It does
not sign, broadcast, or join the live V2 relay. The new source-only
[cashout quote](../apps/engine/src/referral-v4-cashout-quote.ts) compares two
independent Devnet RPCs' finalized and processed ProgramData, account bytes,
current blockhash, exact-message fee, sponsor balance, session eligibility,
and flight cutoff. It saves a pre-signing finalized floor and checks the
cutoff again after that slower archive read. A quote must retain its in-process
certification and unmodified message. The [same sponsor journal](../apps/engine/src/referral-v4-sponsor-ledger.ts)
now reserves cashout fees alongside placement and close liabilities. A
[claimed ticket boundary](../apps/engine/src/referral-v4-cashout-lifecycle.ts)
links the certified quote and exact delegate-signed bytes to the journal;
the source-only local signer persists both signatures before returning bytes.
The [receipt gate](../apps/engine/src/referral-v4-cashout-proof.ts) requires
matching finalized receipts from both providers before charging the actual
fee. A pruned or disagreeing receipt holds the reservation and halts.
The source-only [cashout retry](../apps/engine/src/referral-v4-cashout-retry.ts)
reviews the saved signed bytes, finalized receipt, and current code on both
providers before rebroadcast. The serial worker prepares read-only tickets
outside its sponsor signing queue, then owns the click path; it reads trusted
tips, claims the ticket, rechecks sponsor
balance and full ProgramData in a paired processed-bank read, reserves the
fee, persists the sponsor signature, and sends inside one exclusive operation.
Before the fee reservation it rechecks the claim at the later account context
slot and a conservative block-height bound.
Only the newly signed bytes get a one-use first-send handle. Retry and restart
still require the full receipt-first review. This source-only path has not
been latency tested against the V4 deployment.
The source-only [ticket pool](../apps/engine/src/referral-v4-cashout-ticket-pool.ts)
now binds each prepared request to a finalized journal placement and limits
in-flight quote work. It retains one prior ticket during a refresh, then
consumes every ticket for the placement after one valid click. This closes the
delivery race where a newly issued challenge could invalidate the one still
shown to the player. Its [click proof](../apps/engine/src/referral-v4-cashout-click-auth.ts)
requires an exact, single-use Ed25519 signature from the on-chain session
delegate before the cached ticket enters the sponsor worker. The browser's
[in-memory session key](../apps/web/src/lib/play-session.ts) signs only a
challenge matching its local position, network, and ticket digest, without a
wallet popup. An optional HTTP adapter now parses bounded, origin-scoped
ticket and click requests and exposes the journal attempt status after a
timeout. The browser now has a source-only V4 cashout builder that checks the
Round and PlayBetV4 account bytes and signs with the in-memory delegate. Its
output passes the engine's exact candidate-ABI inspector in a cross-boundary
test. The live V2 startup does not inject the gateway; its V4 capability is
disabled. A source-only browser controller now refreshes tickets in the
background and treats an ambiguous click as terminal locally. It also wakes
the UI at a ticket's local expiry even if the next quote is still awaiting
RPCs, so an expired click cannot remain visibly ready. A fake-clock test
covers that stalled-renewal boundary. The browser click transport now accepts
only an exact `submitted` acknowledgement with a cashout key and signature;
the engine's HTTP 202 unresolved/error body and `submission_unknown` status
surface as uncertain rather than showing “Cashout sent.” The local click
remains single-use, and on-chain status still decides whether it landed.
The panel now distinguishes a rejected local ticket or delegate proof, which
sent no click, from a click that reached the transport but returned an
uncertain acknowledgement. The former can wait for a fresh ticket or use the
owner wallet fallback; the latter requires on-chain and journal inspection
before any other action. A stale ready button also reports its actual state
on click instead of doing nothing.
An in-process HTTP fixture now drives the browser cashout transport against
the real engine route: only the exact submitted receipt is accepted; an
unresolved HTTP 202 body and a rejected HTTP 409 remain uncertain.
The V4 placement panel now distinguishes a submitted transaction, ambiguous
submission, finalized success, and finalized failure. It never labels an
ambiguous or failed placement "Bet sent," and it refreshes the on-chain
position after the notice without letting a read error rewrite the submission
result.
The V4 browser HTTP transports now bound a stalled engine request: five
seconds for capability and status reads, twelve seconds for placement and
cashout-ticket offers, and four seconds for a cashout-click acknowledgement.
The ticket-offer deadline stays inside the browser's conservative 18-second
ticket lifetime. A timed-out placement remains attempted; a timed-out click
remains single-use and uncertain. Neither timeout is evidence of on-chain
failure. Focused transport tests simulate both stalled actions and confirm
there is no automatic second send.
UI wiring and
the V4 panel are now mounted behind a disabled release switch. A coordinated
route rollout remains. The V2 relay remains the active path.
The source-only browser now also reads a V4 PlayBetV4 and its Round from one
RPC account bank, checks the canonical PDAs and payout rule, and classifies
open, recorded-cashout, awaiting-settlement, paid, lost, and cancelled-round
refund states. The placement client compares that read with its prepared
wager. A missing account stays ambiguous because settled PlayBetV4 rent can
later be reclaimed; journal and archive evidence remain necessary. This
reader is mounted only behind the disabled V4 game release switch and has not
been tested on a deployed V4 Devnet account.
A source-only V4 browser flow now connects one placement attempt, journal and
on-chain observation, and prepared cashout tickets. It checks the same escrow
on recovery, requires a finalized placement and an open processed-bank bet
before offering a ticket, and treats each placement and cashout click as
single-use locally. Its fake-RPC cross-boundary test does not establish live
Devnet latency or settle any SOL; release configuration and deployment review
remain.
The browser flow now keeps a checked on-chain position visible if its sponsor
journal request fails or returns invalid data. It labels that journal state
unverified and still refuses ticket creation without finalized journal proof.
Disposing the flow during an account read prevents an old wallet position from
returning to the UI. These behaviors are covered by source-only fake-RPC tests.
A source-only browser activation gate now compares explicit release pins to the
raw served V4 IDL, the full finalized upgradeable ProgramData account, the
wallet RPC genesis, and both placement and cashout engine capabilities. The
V4 candidate IDL is copied to a separate public asset by the web build; the
live V2 IDL and game controls are unchanged. The browser adapter binds a
reviewed in-memory session and one prepared placement to the existing V4 play
flow only when the sponsor, program, network, IDL, and ProgramData agree.
The game page now mounts a V4 Play Balance panel only when
`NEXT_PUBLIC_V4_GAME_ENABLED=true`; the current deployment leaves it false.
The panel funds and authorizes a scoped in-memory session, prepares one V4
placement against the reviewed referral route, watches the sponsor journal
and on-chain PlayBetV4, prepares cashout tickets, and retains owner wallet
cashout and withdrawal when the sponsor is offline. An uncertain placement
or cashout is never resent from the browser. A separate reviewed-wallet sender
preserves the exact owner cashout blockhash and message. The local RPC proxy
now permits bounded, owner-filtered V4 PlayBet scans for older open positions.
Source tests cover the gate and sender; the component has passed typecheck
and a production build, but has not yet been exercised with a V4 deployment
or a wallet end to end. The V4 route has no release pins configured.
The V4 candidate engine now carries the existing invite handle and on-chain
binding service through cutover so `?ref=` links and wallet binding remain
available. Its legacy activity dashboard does not measure V4 referral awards.
Behind the disabled V4 switch, the invite page now reads the exact pinned
campaign and finalized owner/epoch accounts by referrer. It verifies canonical
PDAs and recomputes finalized award amounts before showing settled volume,
unpaid awards, and on-chain paid totals. The scan is bounded to 2,048 permanent
owner/epoch records and fails closed if larger; the local RPC proxy permits
only a finalized, referrer-filtered account scan. These totals still depend
on one RPC's completeness and need an independent index/coverage review.
The source-only invite page now lists each finalized payable award and lets
the connected referrer deliver it with one wallet transaction. It rereads
finalized accounts and the pinned V4 deployment before preparing the exact
claim instruction. The contract fixes the recipient to the award's immutable
referrer; the claimant pays the network fee. An ambiguous submitted signature
stays pending until finalized account state shows the award is no longer
payable, and the page never resends it automatically. The flow has passed
fixture tests, typecheck, and production build, but has not been exercised
against a deployed V4 program or a funded award. Older message-linked
activity is not merged into V4 totals.
The V4 Play wager currently requires an immutable on-chain referral binding.
The panel does not yet provide a V4 wager path for a player without an invite;
release needs a reviewed non-referral route or an explicit onboarding policy
with a valid referrer. Do not open the V4 game switch for general play until
that path and its disclosure are settled.
A source-only unbound placement inspector now accepts exactly the staged V4
`place_play_bet` ABI. It checks canonical delegate-signed bytes, ordered PDA
metas, wager arguments, and a bounded sponsor fee policy, and rejects referral
instructions or extra actions. Four focused tests and the full engine suite
passed. It has no signer, HTTP route, or browser activation.
The remaining unbound route must reconcile placements and cashouts, recover
PlayBet rent, and route the browser only when that gateway is available. A
binding-aware routing policy must also decide when a bound wallet may choose
ordinary non-rewarding play, such as when the campaign is closed.
A source-only dual-provider quote now checks the unbound transaction against
matched finalized V4 ProgramData and processed account snapshots, Play Balance
and session limits, the round curve and vault risk capacity, an absent PlayBet
and binding, exact-message network fee, PlayBet rent, a current blockhash,
slot and height headroom, and a checked finalized block floor. It copies
caller inputs before RPC awaits, returns only a process-local certified quote,
and redacts private provider errors. A source-only admission boundary accepts
only that in-process certified quote and reserves the exact message in the
shared sponsor journal. The unbound route has its own permanent-spend budget;
referral and unbound placements share global daily spend, PlayBet rent float,
wallet reserve, and action limits. An additive `route_kind` migration keeps
existing rows as referral rows. Unbound rows use explicit non-referral
sentinels and cannot enter the referral cashout or rent-close paths. Restart
with a pending unbound intent halts new admission. Adding the unbound budget
changes the journal's settings identity, so an existing configured V4 journal
requires a reviewed transition before the new limits can be opened.
The shared two-provider receipt checker now recognizes the unbound route's
`place_play_bet` instruction and 186-byte `PlayBet` account. It compares exact
saved signed bytes, finalized signatures and statuses, the sponsor fee and
PlayBet rent balance changes, current account identity and rent payer, and the
reviewed ProgramData on both providers. A finalized failure charges only its
fee; absent, pruned, conflicting, or unsigned evidence retains the full
reservation and halts where required. This receipt path remains source-only.
A source-only unbound lifecycle now re-quotes the exact delegate-signed
transaction after sponsor signing, checks current account state and aggregate
sponsor wallet commitments, and persists the sponsor signature before any
broadcast. Its local Devnet signer uses the same owner-only key and exclusive
worker lock as referral placement. The serial worker offers unbound placement
and receipt-first exact-byte retry; an ambiguous send leaves one signed journal
row and rebroadcasts only the same bytes. Focused tests cover a newly created
referral binding, a reduced sponsor balance, changed blockhash, worker scope,
and a timed-out first send. The referral retry entrypoint still rejects
unbound rows.
The source-only unbound archival recovery now uses the same exhaustive
two-provider finalized block scan, with a distinct proof digest domain and
route-bound release. Restart recovery retries saved signed bytes first and
requires that checked archive proof after expiry before releasing an unknown
placement's rent and fee. Backups and startup replay the stored transcript;
possible inclusion, pruned history, disagreement, or tampering keep the journal
halted. The referral absence and retry entrypoints still reject unbound rows.
The source-only close maintenance now chooses `close_play_bet` for an unbound
186-byte PlayBet. Its two-provider quote and receipt checks use the legacy
account layout and PDA, the recorded sponsor rent payer, settlement retention,
and exact rent return. Finalized failure charges its fee and retains the rent.
The existing saved-byte retry and archival close-absence path cover both
placement routes.
The source-only cashout path now derives the placement route from the sponsor
journal. Unbound requests use `request_play_cashout`, the legacy PlayBet PDA
and 186-byte account layout. The two-provider quote verifies the stored
delegate, sponsor rent payer, live round, session, fee, code, and cutoff before
the existing ticket and exclusive sponsor worker can save exact signed bytes.
The journal binds the unbound action to the placement; finalized receipt and
archival absence paths retain their fee-only accounting, and restart holds an
uncertain signed request. The private V4 configuration now accepts a separate,
explicit unbound campaign cap. With that cap, the source-only V4 runtime
assembles an unbound witness and ingress under the same exclusive sponsor
worker, journal, retention gate, deployment pins, and cashout gateway.
Separate `/api/play-v4/unbound-placement` and read-only status/capability
routes enforce the same bounded body and browser-origin checks as referral
placement. The browser cannot choose the route or sponsor campaign. The live
V2 engine supplies no V4 gateway, so the current live game does not offer
unbound placement. An independent review, deployed candidate, and Devnet drill remain
required before enabling paid sponsorship. All 418 engine tests and engine
typecheck pass for this source snapshot.
The source-only browser can now prepare an unbound legacy `place_play_bet`
transaction from a fresh, program-owned account snapshot. Its delegate-signed
bytes pass the engine's exact unbound placement inspector in a cross-boundary
test. The browser transport checks a separate unbound capability, submits once,
and binds status to the route-specific journal key. A read-only legacy PlayBet
reader verifies open requests and automatic settlement against Round and Bet
accounts; absence remains ambiguous after rent close. A separate source-only
unbound flow now combines placement, checked position reads, cashout ticket
preparation, and a single no-popup click. The delegate-signed legacy cashout
passes the engine's exact inspector. A wallet-signed owner fallback uses one
processed-bank account snapshot and remains available after session revocation.
The source-only interactive panel now reads a finalized on-chain binding to
select the referral or unbound route and checks the route again before each
placement. A malformed binding blocks placement instead of becoming an
unbound fallback. When finality shows no binding, it also checks the confirmed
bank: a newly confirmed invite pauses standard placement until the binding
finalizes, with a short retry in the panel. It scans both PlayBet account
sizes, reads both canonical accounts in one finalized bank for each round,
and lets a player choose among
recovered positions. Owner cashout uses the account's actual route. A binding
added later does not hide an earlier legacy position. The V4 bet link now
opens a payout verifier that reads the bet and Round in one finalized RPC bank,
checks the canonical PDA and the legacy PlayBet, PlayBetV4, and direct wallet
BetV4 layouts, recalculates the quote, payout, and round proof, and exports
both account byte strings with a shared
context slot. This is arithmetic verification of reported account bytes, not
proof of canonical transaction history or deployed program identity. All 169
web tests, web typecheck, and the production web build pass for this source
snapshot. No live Devnet V4 transaction has exercised this panel.
The V4 panel now reads its active wager and sponsor journal before the broad
open-position recovery scan. A verified finalized placement can start cashout
ticket preparation without waiting for that scan or for a fresh engine
WebSocket phase message. Ticket preparation still independently requires a
finalized sponsor placement, an open processed-bank position, and the
reviewed candidate identity. The 3-second account poll, finalization delay,
ticket quote, and sponsor click path have not been measured against a V4
Devnet deployment; this UI change alone does not establish cashout latency.
The active wager is now observed before the separate Play Balance and session
account read. A transient failure of that balance read blocks new bets but no
longer skips the active position or owner recovery scan. While an active flow
exists, routine polls defer the broad `getProgramAccounts` scan; a manual
refresh still runs it, and automatic scans resume after the flow settles.
This avoids letting a slow archival scan stretch the cashout poll interval.
An owner-signed cashout fallback is also source-only. It checks the reviewed
IDL, Devnet genesis, full deployed ProgramData bytes, and the round, bet, and
session accounts from one processed-bank snapshot before preparing one wallet
transaction. This lets the owner request cashout if a delegate is lost or the
session is revoked. The caller must supply trusted review hashes. The chain
inclusion slot still determines whether the request beats the cap or crash;
the prepared quote and wallet approval cannot guarantee a win. The V4 panel
has wired this fallback behind its disabled release switch; no live Devnet
transaction has exercised it yet.
The first-round localnet rehearsal exposed a cross-layer V4 validation bug:
Round `0` is valid on-chain, but browser and sponsor routes rejected it. The
browser, HTTP ingress, server witness, ticket pool, and owner fallback now
accept canonical `0` while rejecting negative and noncanonical round IDs.
Focused tests exercise round `0` through these boundaries. The local contract
test now sends an owner-signed cashout after delegate revocation in round `0`.
It passed against the rebuilt 1,300,104-byte upgradeable localnet program,
then completed reveal and settlement. The successful command was
`CONTRACT_TEST_SKIP_BUILD=1 CONTRACT_TEST_TICKS_PER_SLOT=8 CONTRACT_TEST_FILE=tests/contract-referral-play-v4.localnet.test.mjs bash scripts/test-contract.sh`
with 1/1 contract tests passing. Earlier retries were interrupted by a
separate local workload that globally terminated `solana-test-validator`;
the harness now starts its validator through a uniquely named launcher and
still cleans up only its own PID. This local pass does not establish a V4
Devnet deployment or production cashout latency.
The [cashout absence path](referral-v4-cashout-recovery.md) now holds an expired
unknown attempt through a checked two-provider archive scan and records a
durable transcript before releasing its unused fee.
The [cashout latency plan](v4-cashout-fast-path.md) records a read-only
8.2-second sequential RPC sample on the current V2 deployment. The full
quote must be prepared before a click, with a fresh bounded check and journal
reservation on the click path; the source-only quote now overlaps independent
reads. A source-only single-use ticket now binds the delegate-signed bytes
to the certified quote and checks a trusted click-time slot/height against
the curve, round, session, and blockhash limits. It has no live route or V4
latency drill yet.

## Evidence produced locally

- On 28 September, the contract harness gained an opt-in reviewed-bundle mode
  that deploys the exact committed Devnet-address candidate ELF and IDL into
  an ephemeral local validator. It verifies the bundle hashes before starting
  and refuses a rebuild or a served-IDL copy in this mode. These commands
  passed against the 1,300,104-byte ELF with SHA-256
  `e8ad8cc923cff7f47ceb2aa852d292114c31cf93eb49e6b5d492d4521fd0ffd8`:

  ```sh
  CONTRACT_TEST_REVIEW_BUNDLE=1 CONTRACT_TEST_SKIP_BUILD=1 \
    CONTRACT_TEST_TICKS_PER_SLOT=8 \
    CONTRACT_TEST_FILE=tests/contract-referral-play-v4.localnet.test.mjs \
    bash scripts/test-contract.sh
  CONTRACT_TEST_REVIEW_BUNDLE=1 CONTRACT_TEST_SKIP_BUILD=1 \
    CONTRACT_TEST_TICKS_PER_SLOT=8 \
    CONTRACT_TEST_FILE=tests/contract-referral-v4.localnet.test.mjs \
    bash scripts/test-contract.sh
  ```

  The V4 Play Balance test passed 1/1 in 138 seconds, including round-zero
  owner cashout fallback and mixed automatic settlement/refund; the direct
  V4 referral wager test passed 1/1 in 24 seconds. The harness also rejected
  both a rebuild and a served-IDL sync in reviewed-bundle mode before starting
  a validator. These runs exercise exact candidate bytes at its declared
  address on localnet. They do not prove a Devnet upgrade, independent RPC
  behavior, or live browser-to-sponsor latency.
  Run `npm run test:contract:v4-candidate` to repeat the four-case pinned
  localnet matrix: direct referral wager and award, Play Balance wager and
  refund, missed-start campaign cancellation, and timeout refund with a
  zero-volume epoch. Each case gets a fresh validator. This matrix does not
  include the separate 216,000-slot LiteSVM rent-return drill below.
- The reviewed-bundle rent drill also passed on 28 September:

  ```sh
  CONTRACT_TEST_REVIEW_BUNDLE=1 CONTRACT_TEST_SKIP_BUILD=1 \
    CONTRACT_TEST_LITESVM_RENT=1 CONTRACT_TEST_TICKS_PER_SLOT=8 \
    CONTRACT_TEST_FILE=tests/contract-referral-play-v4.localnet.test.mjs \
    bash scripts/test-contract.sh
  ```

  It placed and settled a PlayBetV4 under the candidate's Devnet program ID
  on localnet, then loaded that exact candidate ELF and settled account bytes
  into LiteSVM. The early close and wrong recipient failed, and the close at
  the 216,000-slot retention boundary returned the exact account rent to its
  saved sponsor. Preparation and the retention check each passed 1/1. The
  original localnet fixture ELF passed the same two phases after this harness
  change. This establishes candidate-key instruction behavior in a local
  validator and LiteSVM, not a Devnet deployment or sponsor close-worker run.
- A fresh Anchor 0.32.1 localnet build produced the 1,300,104-byte fixture ELF
  with SHA-256 `04d795fe6ccc13ea40fc87e858fedeff9c5d9e8d86249efbda677d7ff43c6bd8`.
  The contract harness now waits until the upgradeable Program and ProgramData
  are finalized and the deployed bytes match that exact ELF before submitting
  an instruction. Before this barrier, two immediate V4 test runs failed at
  initialization with `Program is not deployed`; after it, both the V4 Play
  Balance test (1/1, 138 seconds) and direct V4 referral test (1/1, 24 seconds)
  passed with eight ticks per local slot. These are localnet contract checks,
  not a deployed Devnet V4 smoke test.
- The 27 September rerun of `npm run test:contract:v4-rent` finalized a fresh
  1,300,104-byte localnet ELF, passed the V4 PlayBet preparation and settlement
  case (1/1), and passed the LiteSVM retention check (1/1): the compiled close
  returned rent to the saved sponsor at the exact retention slot. This does
  not prove behavior of the staged Devnet-address ELF after an upgrade.
- The extended V4 Play localnet run placed five unsettled bets spanning legacy
  wallet, legacy Play Balance, direct V4 referral, and V4 referral Play Balance.
  The source-only mixed planner matched the on-chain Round count and its
  four-instruction batch limit. After one V4 Play settlement, its next four
  prepared instructions were submitted together by the journaled mixed V4
  executor. It persisted the signed bytes before broadcast, reopened the
  SQLite journal, and reconciled a finalized receipt for the same signature;
  Round.outstanding_bets became zero. The same test prepared the checked V4
  Play refund from a cancelled round before executing it. This proves the
  planner, instruction ABI, and basic sender restart path against the localnet
  candidate. Both receipt URLs reach the same local validator, so this does
  not prove independent Devnet receipts, archival absence recovery, or a live
  V4 engine cutover. The extended test passed 1/1 in 125 seconds.
- `npm run test:engine`: 316/316 passed after the finalized-failure halt and
  digest-bound acknowledgment were added to the mixed V4 sender. The suite
  also covers checked cashout absence recovery
  and mandatory startup replay of placement, close, and cashout absence proofs.
  Startup also rejects orphaned transcript tables.
  The focused cashout absence path passed 5/5, the quote path passed 5/5,
  and the close/cashout receipt file passed 17/17. The full suite covers close
  retry, journal hardening,
  worker serialization, both local signer tests, and a persistent-journal
  place/send/retry coordinator test. A lock-loss test confirms no broadcast
  after the lock file disappears during retry review. Direct persistent sender
  and absence-helper calls are rejected without an active worker operation.
  Placement and close absence proofs also reject a release attempted in a
  later worker operation, even if the pending row remains unchanged.
- The focused mixed V4 settlement sender test prepared wallet, Play Balance,
  direct V4, and V4 Play terminal instructions in one batch. It proved an
  ambiguous send survives a SQLite reopen and reuses one signature, then
  records a finalized result; an expired unknown or wrong returned signature
  halts with the pending bytes retained. Losing the operator lease during the
  pre-send ProgramData read also prevents broadcast. This is a local fixture, not a V4
  deployment or on-chain settlement smoke test.
- The mixed settlement receipt fixture requires two matching finalized
  transaction messages, statuses, slots, fees, and outcomes. Missing or
  disagreeing receipts cannot authorize a new signed batch.
- The source-only mixed settlement absence fixture checks an expired unknown
  signature across a paired finalized floor, rejects a block gap and exact
  inclusion, replays the durable proof on restart, and rejects tampered block
  bytes. An old journal row retains a NULL floor after migration.
- Two focused V4 Play cashout inspector tests passed for a valid delegated
  request and invalid IDL, PDAs, signer flags, extra instructions, excessive
  priority fee, and a pre-signed sponsor slot. Its five account metas, zero
  arguments, and discriminator match the staged Devnet V4 IDL with SHA-256
  `7d37f18b1626aafc20d11d93e2c410e740aa1766335a404342a6684e9c8e8eea`.
  No on-chain V4 cashout occurred.
- The source-only dual-RPC V4 cashout quote passed focused paired-provider
  fixtures, including matching finalized floor and exact fee, divergent bet
  accounts, wrong ProgramData, a cutoff reached during review, redacted
  private RPC errors, and a forged or mutated quote. No live V4 RPC quote or
  sponsor transaction was performed.
- A focused ticket test confirmed one claim of the exact delegate-signed
  message, rejection of reuse, and rejection after the multiplier cap.
- A local certified quote fixture passed from paired RPC review through a
  single-use ticket claim, persistent journal reservation, owner-only key
  signing, and exact two-signature persistence under the worker lock.
- Focused cashout journal tests confirmed shared campaign spend accounting,
  restart halt for unsigned reservations, preservation of the delegate
  signature, exact signed-byte retry, and a two-provider finalized receipt.
  Divergent or pruned receipts retain the maximum fee and halt the journal.
  The source-only sender transmits only persisted bytes; an ambiguous send
  keeps the fee reserved. Persistent direct calls without the serial worker
  are rejected.
- The local backup snapshot reports pending cashout rows in its aggregate
  pending count. The retention monitor now includes cashout finalized floors
  in its oldest pending floor and pruning warnings. Focused fixtures verify
  both paths.
- Signed and unsigned cashout absence fixtures cover possible failed inclusion,
  an exact saved signature, missing/pruned blocks, wrong anchor, worker scope,
  backup restore, and transcript tampering. A successful proof releases only
  the unused cashout fee; the placement rent stays outstanding.
- `npm run typecheck -w @crash/engine`: passed.
- The source-only V4 deployment preflight passed three focused tests for the
  exact staged ELF/IDL, endpoint independence, wrong genesis, divergent full
  ProgramData, and a changed ELF. The full engine suite passed 335/335 after
  this addition. These were fixture RPCs, not a deployed V4 verification.
- The source-only V4 runtime passed four focused assembly tests: both gateways
  share capabilities, a second worker cannot claim the journal, a wrong sponsor
  key fails before gateway creation and releases the lock, and changed ELF bytes
  fail before creating the journal. The fourth test mutates caller-owned IDL
  and campaign bytes during asynchronous startup and confirms the gateways
  keep the checked snapshot. The full engine suite passed 338/338 before this
  final snapshot test; the four focused runtime tests passed afterward.
- Two more focused runtime tests reject a shallow archival endpoint before
  journal creation and redact an archival transport error containing a private
  URL. The startup result exposes its sampled retention report to the trusted
  caller; that snapshot is not an absence proof.
- Focused retention refresh tests pause and resume new placement as a provider
  window changes; ingress refuses admission before witness or sponsorship when
  paused. Cashout and close paths are not gated by this placement policy.
- Web tests passed 105/105, fairness tests passed 4/4, web and engine
  typechecks passed, and the optimized Next.js build completed with the
  live V2 IDL. The current staged V4 governance candidate still matches
  its ELF, Devnet IDL, Rust source, Cargo, and Anchor manifest hashes; the
  pinned Devnet IDL passed 8 account-layout and 29 instruction ABI checks.
- `node --check scripts/preflight-v4-sponsor-archive.mjs`: passed.
- The source-only [retention monitor](referral-v4-sponsor-retention.md)
  samples the two finalized heads and first-available blocks, and optionally
  reads an existing sponsor journal without writing it. It checks pending
  placement and close floors, and blocks on legacy pending closes without a
  saved floor. Its read-only
  provider-only sample reported `journal_not_checked` as a warning. An
  end-to-end read-only run with a disposable, empty V4 sponsor journal at
  finalized slot 504807219 reported a 1,415,801-slot lookback on the
  shallower endpoint, zero pending placements and closes, and `healthy`.
  That synthetic journal is not the eventual production sponsor journal;
  the sample proves neither continuous blocks nor an archive SLA.
- The source-only [SQLite backup utility](referral-v4-sponsor-backup.md) uses
  the online backup API, validates a throwaway copy against the saved journal
  policy, replays every absence transcript, and refuses to overwrite an
  existing backup. Its focused WAL/overwrite and valid/tampered transcript-copy tests
  passed. A local AES-256-GCM wrapper now authenticates backup and restore
  with an owner-only key and atomically publishes a complete encrypted file.
  A restore drill also replayed a close absence transcript through encryption
  and decryption. It is not yet scheduled or copied off-host; no production sponsor journal or
  production backup key has been configured. The staged
  [local operations runbook](v4-sponsor-local-operations.md) specifies the
  monitor, backup, and restore checks for a future dedicated sponsor host.
  The CLI `keygen → backup → restore` sequence passed on a disposable journal;
  the restored journal reopened under its original identity and limits.
- `node --experimental-strip-types scripts/smoke-v4-sponsor-absence-parser.mjs`:
  passed over a short interval of real finalized Devnet blocks (synthetic,
  unsigned in-memory intent; current V2 ProgramData). The smoke caught a
  provider field-order difference in parsed transaction metadata. The source
  now canonicalizes nested object keys before hashing; the focused test
  accepts reordered fields and rejects changed values.
- `node --experimental-strip-types scripts/smoke-v4-sponsor-close-absence.mjs`:
  passed over four finalized Devnet blocks at slots 504818795–504818798,
  using a synthetic in-memory placement and unsigned close. It exercised
  the dual-provider close parser, checked expiry, and durable transcript
  replay. The synthetic close fee was released while PlayBet rent stayed
  held. The placement was signed only in memory; nothing was broadcast or
  changed on-chain. The sampled ProgramData was the live V2 hash, so this is
  not a V4 close-worker or deployment smoke test.
- The [local operations cycle](v4-sponsor-local-operations.md) passed with a
  disposable, empty journal pinned to the current V2 ProgramData. It made an
  encrypted online backup, restored and validated it, checked retention with
  the journal, and matched live ProgramData and sampled blocks across both
  configured providers. This tests the CLI path only; no production V4 journal,
  sponsor key, schedule, or off-host archive exists. A second cycle targeting
  the same archive returned nonzero and left its SHA-256 unchanged.
- A source-only [one-command backup wrapper](referral-v4-sponsor-backup.md)
  now chooses a new encrypted archive name and checks the existing local
  backup, restore, retention, and live-code cycle. Its five focused tests passed.
  The restore comparison includes placement, close, and cashout absence counts
  and transcript block counts. The wrapper also verifies the final encrypted
  archive against the publisher's SHA-256 digest after the restore drill.
  An exclusive archive-directory lock prevents overlapping runs and remains
  for manual inspection after a forced exit; a failed child releases it after
  closing. This has not been exercised with a live V4 sponsor journal.
  The wrapper now persists the latest run state in an owner-only local status
  file. A read-only health CLI checks that the latest run succeeded within a
  configured age, no cycle lock remains, and the encrypted archive still has
  its recorded digest. Its source-only tests cover missing, running, failed,
  stale, changed, and outside-directory evidence. No scheduler or alert
  recipient has been configured.
  A disposable empty journal pinned to current V2 ProgramData passed the real
  local wrapper against the configured Devnet providers. No V4 production
  journal, schedule, alert routing, or off-host copy was created.
- The read-only, two-provider archival **capability sample passed** with
  distinct Helius and Alchemy Devnet endpoints at finalized slot 504794941.
  Both returned the exact current V2 ProgramData SHA-256
  `ebefa5f8bb2f808e482008de0e934dae74155bc0feb9b48ed87e820b42ea3f03`,
  matching produced-slot lists and full parsed block digests at slots
  504794941 and 504793917. The finalized heads matched in that sample.
  Alchemy reported first available block 503367959, while Helius reported
  116113408. This proves neither continuous coverage nor long-term retention;
  the Alchemy endpoint currently exposes the 1,024-slot recovery window but
  can prune older Devnet history.
- A refreshed read-only sample at finalized slot 504920001 again found matching
  V2 ProgramData and parsed block digests on both providers, including the
  1,024-slot historical sample. The shallower provider's first available block
  had advanced to 503617335. At finalized slot 504920003, the exact staged V4
  candidate still required 9.725385720 Devnet SOL for temporary upload,
  extension, and fees against 8.473789480 SOL in the admin wallet, a
  1.251596240 SOL shortfall. The vault was unpaused. No upgrade was attempted;
  neither this quote nor the provider sample lifts the review gates.

The source-only V4 award keeper now prepares one canonical epoch action at a
time: pool publication, owner finalization, immutable-recipient claim, or
remainder release. It requires the pinned candidate IDL, matching finalized
escrow and epoch snapshots from two providers, a complete owner scan on both,
and recomputed volume, fee, pool, summary-hash, and award invariants. Four
focused tests passed, and the exact candidate-key localnet test exercised all
four prepared action types against real program accounts. A source-only
[award sender and keeper command](referral-v4-award-keeper-operations.md) now
use a separate fee payer and owner-only SQLite journal. The sender saves one
signed transaction before broadcast, retries the same bytes after an ambiguous
send, and halts on finalized failure, conflicting receipts, or expiry without
an archival absence proof. It now saves a two-provider finalized block floor
before signing; missing or conflicting floor evidence prevents a new send.
The source-only keeper now has explicit late-receipt reconciliation and a
bounded two-provider absence scan for expired award signatures. It persists
and replays the checked block transcript before permitting another signature.
Fifteen focused sender and recovery tests passed, including inclusion, pruned
history, disagreement, expiry boundary, scan retry, migration, and restart
tampering. The keeper is not part of live V2 or the default engine scripts.
A source-only [encrypted award-journal backup and restore](referral-v4-award-keeper-operations.md)
now validates every signed row and replays all absence proofs on a throwaway
copy before publishing a new archive. Four focused backup tests passed,
including WAL inclusion, overwrite refusal, authentication failure, and
tampering. A restored snapshot cannot safely resume signing without an
independent record of signatures after the snapshot. A separate owner-only
signature witness now advances before each SQLite signed-attempt commit and
is checked on sender startup and backup. Missing witness, stale restore, or
a witness-ahead crash gap, and a changed historical row halt before broadcast;
four focused tests passed.
The witness is not part of the encrypted journal archive, and copying a stale
journal and witness together remains unsafe. An explicit recovery command now
imports the exact one-entry witness-ahead crash gap without broadcasting;
the journal stays halted until a dual finalized receipt or checked archival
absence resolves that signature. The sender suite now passes 23 focused tests,
including failed SQLite commit, witnessed import without broadcast, finalized
receipt reconciliation, checked absence recovery, and canonical action metadata.
Off-host continuity,
a supervised schedule, independent review of the new recovery and backup
paths, provider retention, and a deployed V4 drill remain open before
referral awards can be delivered automatically.
The read-only retention monitor now accepts the separate award journal and
includes pending award floors and a valid witness-only crash gap. A missing
award witness makes the check unavailable; a valid unimported gap blocks it.
A provider-only Devnet sample at common finalized slot 505188944 found one-slot
head skew and 1,031,972 slots of lookback on the shallower provider; it
correctly returned warning because no liability journals were supplied. A
disposable Devnet-identity award journal exercised the new CLI path against
those configured providers: `awardJournalChecked: true`, zero pending awards,
and warning because the sponsor journal was intentionally omitted. This is a
read-only parser and RPC rehearsal, not an active award or retention promise.
A source-only local award backup cycle now holds the award worker lock and
publishes an encrypted journal plus a separately encrypted complete witness
checkpoint in distinct owner-only directories. It drills a joint restore and
replays the witness against every signed attempt. Three focused cycle tests
pass. The pair remains on one host; off-host continuity and scheduling are
still open gates.
A read-only award backup health command now selects the newest pair across
both custody directories, rejects partial publication, drills an authenticated
restore, and compares the restored signature chain with the current journal.
It returns unhealthy if the local pair is stale or the journal has advanced.
This is not an off-host checkpoint or a scheduled monitor.
The candidate cutover now compares its reviewed V4 IDL with the served round
gateway's exact open, capture, reveal, and cancel instructions and the Vault,
Round, ExitGuard, Bet, and PlayBet layouts before opening sponsor custody.
The staged candidate passes; mutated round metas and PlayBet fields fail the
focused fixture. This protects the V4 process from running its shared round
gateway against a changed ABI, but does not replace a deployed transaction
rehearsal.
A targeted code review found that the award keeper restarted its eight-epoch
scan at zero and slept a full 30-second poll interval after every idle batch.
The source-only loop now checks the newest epoch at the start of each sweep
and uses a one-second bounded catch-up delay between historical batches.
Focused tests cover a 1,001-epoch history and pinning an active award to its
own epoch. The historical cursor now commits to a separate table in the
identity-bound private award journal after each batch and resumes after a
restart. An ambiguous signed award remains the authority for receipt and
absence recovery; the cursor cannot authorize another signature. A test
advances the cursor while an exact signed attempt is pending and then reopens
the sender. Live RPC rate behavior still needs a deployed operations drill.

These checks do not validate a live V4 deployment, archived provider history,
the production sponsor key, or a production close worker. The prior localnet
and LiteSVM contract evidence and exact candidate hashes are in
[`devnet-upgrade-readiness-2026-09-27.md`](devnet-upgrade-readiness-2026-09-27.md).

## Required external gates, in order

1. **Independent archival provider:** Helius and Alchemy now pass the read-only
   [`provider capability preflight`](referral-v4-sponsor-provider-preflight.md)
   over its sampled window. Confirm independent backend ownership and an
   acceptable Devnet retention commitment, or ingest and back up complete
   finalized blocks before Alchemy prunes them. Monitor both providers'
   retention and disagreement during operation with the source-only retention
   monitor and an actual journal. A one-time sample is insufficient; the CLI
   does not yet have scheduling, alert routing, or an archive response plan.
   The [public provider evidence review](v4-archival-provider-evidence-2026-09-27.md)
   found no Devnet-specific written promise for gap-free full-block retention;
   Alchemy's Account Archive is a separate historical account-state product.
2. **Independent security review:** review the contract candidate against its
   exact ELF/IDL hashes and the source-only placement, journal, absence,
   sender, close-fee, and recovery boundaries. In particular, review whether
   the dual-RPC scan covers every possible sponsor inclusion, whether a
   finalized floor can be advanced without hiding inclusion, and whether
   the journal's mandatory transcript replay and other recovery checks are
   complete. The halt-clear method now performs transcript replay itself.
   The saved transcript is internally replayable, but it is not a
   cryptographic proof that two RPCs supplied truthful history. Review backup
   integrity and recovery
   drills before allowing budget release after provider pruning.
   Review the new checked close absence and encrypted restore path against
   their exact source revision, including the target PlayBet classification,
   legacy NULL floors, atomic transcript transition, and backup key custody.
   The [review request](v4-sponsor-independent-review-request-2026-09-27.md)
   pins the current source hashes and lists the unresolved questions; no
   independent review has been commissioned or completed.
3. **Exclusive sponsor custody and transport:** use a finite-balance wallet
   dedicated to exactly one journal across all its campaigns. The signer must
   never sign before the reservation and finalized floor are durable. The
   production sender must read only saved signed bytes, use a trusted
   server-owned RPC, and treat timeout as unknown inclusion. Restart with a
   pending intent must halt admission until receipt or checked absence. Review
   and integrate the source-only serial worker as the sole V4 sponsor entry
   point, including a direct-helper bypass audit and a deployed Devnet drill.
4. **Candidate and rollout:** wire the V4 mixed settlement gateway and
   source-only sender, Play placement/cashout relay, close worker, and served IDL before lifting
   the explicit V4 startup halt. The settlement sender needs operator lease
   integration, a deployed archival recovery drill, RPC
   fault drills, and independent review before it can run on Devnet.
   The V4 Play cashout quote, shared fee journal, exact-byte sender, checked
   absence recovery, and exclusive worker entry point now exist in source.
   The source-only browser controller refreshes tickets. A source-only
   placement ingress now fixes campaign, policy, sponsor, and referral witness
   on the server before handing delegate-signed bytes to the dual-RPC worker.
   A bounded, origin-scoped V4 HTTP placement route and read-only journal
   status now exist behind an optional gateway. The normal V2 process supplies
   neither V4 gateway. Journal status is a recovery hint; clients must verify
   position and settlement on-chain. The browser now has a source-only V4
   Play Balance signer for a reviewed placement candidate and a one-shot HTTP
   client with deployment-capability checks. A cross-boundary test passes the
   browser's signed bytes through the engine's exact placement inspector and
   candidate IDL. The live game still needs the
   actual V4 browser route integration and a real V4 latency drill.
   An in-process HTTP-to-ingress fixture verifies that a browser cannot
   replace the server-owned referrer or campaign, and the ingress rejects a
   worker result for another intent.
   A source-only resolver now obtains the candidate referral binding, campaign
   epoch, and round witness from a server-owned processed account batch; the
   worker still performs the independent two-provider quote before signing.
   A source-only paired deployment preflight now checks both providers' exact
   finalized candidate code and IDL before the source-only runtime assembles
   one sponsor journal, worker lock, placement gateway, and cashout gateway.
   The [source-only cutover assembly](../apps/engine/src/v4-cutover-runtime.ts)
   now joins that sponsor runtime to the checked mixed settlement planner and
   durable operator sender. It requires a held operator lease, distinct
   operator and sponsor signers, two matching finalized Vault accounts whose
   on-chain operator is the supplied key, the same ProgramData and IDL identity on
   settlement and both sponsor gateways, and drains the sponsor worker if
   assembly fails. Its focused tests cover assembly, signer mismatch, and
   lease loss. A second source-only function constructs an inert controller
   and HTTP API only when the round gateway uses that same primary connection,
   program ID, and operator; its fixture checks the exposed V4 capability.
   The cutover now passes its live operator-lease guard into both sponsor
   placement routes. If the lease is lost during service or shutdown, new
   referral and unbound placement admission and their capabilities turn off
   immediately, even while the HTTP API drains. The existing cashout route
   stays available to accepted work until shutdown completes. A focused HTTP
   fixture exercises this distinction after recovery from a retention pause.
   The same HTTP fixture observes placement capability turn off after an
   archival retention refresh blocks new admission.
   Shutdown now closes sponsor placement admission before awaiting HTTP drain;
   accepted cashout requests can finish under the still-held sponsor worker
   lock. A focused fixture confirms that the placement capability turns off
   synchronously when shutdown begins, before the API close promise resolves.
   Its idempotent shutdown stops the controller, closes HTTP while accepted
   sponsor work can finish, waits for controller idle, then drains the sponsor
   journal and releases its worker lock. The caller must then release the
   operator lease and close the engine store. It does not start an HTTP server or
   attach to the live process by itself.
   A separate [candidate engine entry point](../apps/engine/src/main-v4-candidate.ts)
   and [private config loader](../apps/engine/src/v4-engine-config.ts) now
   compose this path without changing the V2 package start command. The
   loader pins the exact reviewed IDL, derives one campaign budget, enforces
   private config custody and bounded fee policies, and rejects unknown
   fields. Its startup test proves configuration failure releases the operator
   lease before listening. The candidate now renews its operator lease during
   the potentially slow Devnet preflight, and checks it again before and after
   HTTP bind. A failed renewal is terminal for that process, including when a
   later database read would succeed; it cannot begin serving after a startup
   lease loss. Focused tests cover renewal across the original lease expiry
   and terminal loss. The [candidate configuration guide](v4-engine-candidate-config.md)
   states the required inputs. A source-only bounded
   [close maintenance pass](../apps/engine/src/referral-v4-close-maintenance.ts)
   now retries saved signed closes before proposing new ones. It is exposed by
   the sponsor and cutover runtimes, but is not scheduled in the candidate
   engine: slow dual-RPC close proofs must not delay a live cashout click.
   A [one-shot maintenance command](../apps/engine/src/run-v4-close-maintenance.ts)
   can run this pass with the game engine stopped and the same private V4
   configuration; it cannot pass the deployment gate on the live V2 binary.
   The same command has an offline restart-recovery mode that reviews saved
   signed bytes and can use the existing checked archival absence proofs.
   A prior manual halt is preserved on restart. Any recurring maintenance schedule,
   and a deployed Devnet rehearsal remain open release work. The engine suite
   passed 357/357 before this close-maintenance addition.
   Offline recovery now also accepts only the three exact persistent
   absence-proof halts left by an interrupted provider scan. It can retry the
   same pending family or clear a fully committed proof after replaying saved
   transcripts. It still rejects unrelated manual halts and keeps paid
   placement admission closed. Recovery mode can start under a weak retention
   observation to inspect receipts; a new paid runtime still requires healthy
   retention, and absence proof itself still requires complete archival blocks.
   The candidate engine and one-shot command now require a pre-existing private
   SQLite sponsor journal. This prevents a path typo or lost file from silently
   creating a fresh liability ledger. A one-time
   [bootstrap command](../apps/engine/src/initialize-v4-sponsor-journal.ts)
   now creates a staged journal only for a new, unfunded sponsor observed by
   both providers, verifies the V4 runtime gates, and publishes a marker beside
   the key before linking the journal into place. The marker must be backed up
   with key custody. This remains source-only until a deployed Devnet drill.
   The live V2 entry point does not instantiate this runtime or expose V4
   paid routes; independent review and a deployed Devnet drill remain.
   Build/review a final Devnet-key ELF and matching
   IDL; rerun the read-only upgrade budget and quiescence preflight against
   the exact hashes. Pause/drain the V2 game before the coordinated program,
   engine, and web ABI change. A passing budget quote is not approval to
   upgrade. The user sent 1.5 Devnet SOL to the admin, finalized at slot
   505056196; the read-only preflight at finalized slot 505056376 showed
   9.973789480 SOL in the admin wallet against a 9.725385720 SOL temporary
   requirement. The 0.248403760 SOL margin clears the earlier funding
   shortage, but the vault remained unpaused and all independent review and
   operations gates above remain open. Recompute the quote and verify a
   paused, drained vault at the actual cutover. A strengthened read-only
   preflight subsequently compared finalized program, ProgramData, vault,
   admin, and rent quotes on both configured providers at slot 505062269;
   both agreed. This sample does not establish archival retention.
   A fresh owner-only V2 recovery snapshot of exact live code, served IDL,
   engine database, and local keys/configuration passed an offline hash and
   SQLite restore check at finalized slot 505065327. It must be refreshed
   after pause/drain for cutover and does not cover V4 sponsor journals or
   off-host archival history.
   The 28 September read-only recheck at finalized slot 505136390 matched
   both providers on live V2 code, vault, admin, and rent. The admin still
   held 9.973789480 test SOL against a 9.725385720 SOL temporary quote;
   the vault had zero exposure but remained unpaused. The reviewed candidate
   bundle and ABI checks passed, as did 418 engine tests, engine typecheck,
   the fresh local V4 Play rent-return test, and three offline backup-cycle
   tests. A separate provider-only block sample matched both RPCs, but its
   shallower first-available boundary had advanced to slot 504057270.
   These are local and point-in-time checks, not a Devnet V4 transaction or
   an independent review.
   A 28 September read-only recheck at finalized slot 505141977 found both
   providers on the pinned V2 ProgramData, with a 9.973789480 test SOL admin
   balance against 9.725385720 test SOL temporary V4 upgrade capacity.
   The vault had zero exposure but was unpaused, so the quiescence gate still
   failed. A provider-only archival sample at head 505142002 matched recent
   and historical finalized blocks; the shallower provider's first available
   slot was 504067648. Neither sample proves continuous historical coverage
   or authorizes a deployment.
   A later paired read-only check at finalized slot 505149329 still found
   9.973789480 test SOL in the admin wallet against 9.725385720 test SOL
   temporary capacity. The vault had zero exposure but remained unpaused.
   The strict `--require-ready` preflight returned exit 2 and
   `resourceAndQuiescenceReady: false`. A new local V2 rollback snapshot at
   finalized slot 505148851 passed its offline hash and SQLite restore check;
   it contains private keys and RPC credentials and is not an off-host backup.
   A 28 September read-only recheck at finalized slot 505211031 again matched
   both providers on the pinned V2 ProgramData and zero vault exposure. The
   admin held 9.973789480 Devnet SOL against a 9.725385720 SOL temporary V4
   upgrade quote. The vault was still unpaused and the V2 engine was serving
   on localhost:8788, so cutover quiescence was not met and no upgrade was
   attempted. The source-only V4 candidate now leaves paid placement and new
   invite binding disabled by default; its standard unbound route can be
   rehearsed separately after a coordinated deployment and sponsor setup.
5. **Devnet smoke before paid routing:** with the exact deployed ProgramData
   pin, run the release-mode archival preflight, first-owner and repeat-owner
   sponsor placement, finalized receipt reconciliation, failed placement fee,
   ambiguous broadcast/restart, blockhash expiry absence, referral award
   publication and claim, terminal PlayBet close/rent return, and journal
   backup/restore. Check that the V2 fallback remains explicit and that the
   Invite UI reports rewards only after the paid route is actually enabled.

Do not enable paid V4 referral routing until these gates are recorded with
evidence and a reviewed rollback plan. Devnet test SOL is not currently the
limiting resource; archival retention, provider operations, and independent
review are.
