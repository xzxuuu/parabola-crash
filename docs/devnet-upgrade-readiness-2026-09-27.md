# Devnet upgrade readiness — 27 September 2026

**Candidate status:** A fresh source-only Devnet-key ELF and staged IDL now
include the separate V4 Play Balance referral path. The latest candidate and
read-only preflight are recorded below. Earlier V3/V4 artifacts and quotes are
historical evidence only. No candidate is approved for upload or use as the
active ABI: live V4 routing, archival operations, full validator retention
testing, and independent review remain release gates.

The live Devnet game is still the verified V2 program
`9gVRGtjJ6kcP7d86Xy9ZdfCNqnKyz79PEANBmbqZogcB`. Its full finalized
ProgramData SHA-256 remains
`ebefa5f8bb2f808e482008de0e934dae74155bc0feb9b48ed87e820b42ea3f03`.
The served IDL is V2. The source-only V3 referral campaign has **no paid
Devnet rewards**, and an Invite link does not earn SOL.

The deployment admin is `BF4KEcYYFJ1BuenJXSEfByXSTNawR7UffTHWCE3L6pmK`.
At the latest finalized snapshot, it holds **9.973789480 test SOL** after a
further 1.5 SOL transfer. A separate 0.10 SOL transfer from the
admin funded the round operator when its rent reserve gate halted new rounds;
the engine then returned `/readyz` HTTP 200. The admin balance is public
testnet state. No private RPC URL or signing key belongs in this document.

The live operator pays rent on each on-chain Round account. After its balance
fell below the opening gate, the user sent **0.2 test SOL directly to the
operator**; the transfer finalized, the admin balance was unchanged, and
`/readyz` returned 200. A public Devnet faucet request was rate-limited.
The V2 program has no `close_round` instruction, so settled Round rent cannot
currently be reclaimed by the operator. Mainnet operation needs a reviewed
retention/rent-recovery path or an explicit ongoing rent budget.
The engine's funding gate will stop opening rounds again when its reserve runs
low; `/readyz` is the immediate health signal. Do not silently drain the
upgrade admin to keep empty rounds running. The Devnet engine now has
`ENGINE_REQUIRE_VIEWER_TO_OPEN_ROUND=1`: it stops opening new rounds without an
open WebSocket viewer, while completing active rounds and settlements. It
resumes when a viewer connects. A connected idle browser still costs round
rent, so a public demo needs an explicit round-rent budget.
The current source engine now adds a rolling cap of **48 confirmed opens per
24 hours** and a **10-minute pause after a finalized zero-wager round**. These
checks use persistent round history and the finalized on-chain stake total,
and they do not delay an already opened round's reveal or settlement. The
limits are configurable with `ENGINE_MAX_ROUND_OPENS_24H` and
`ENGINE_EMPTY_ROUND_PAUSE_MS`; a restarted engine uses the defaults unless its
environment overrides them. This bounds repeated spectator-triggered rent
spend but is not a substitute for a funded operator budget or Round rent
recovery. The restarted Devnet V2 engine verified its pinned ProgramData and
started on port 8788, but `/readyz` returned 503 because the rolling budget
already contains **430 previously opened rounds**. At that snapshot the
operator wallet held **0.042818920 test SOL**, below the opening reserve. The
game page shows the budget pause. No round was opened by this verification.
Both the public Devnet `requestAirdrop` and the configured Helius Devnet faucet
were rate limited; neither funded the operator. The upgrade admin's balance
was left untouched. The web app is serving the tested build on localhost:3000.

`scripts/preflight-devnet-upgrade.mjs` is a read-only, fail-closed budget and
quiescence check. It requires the reviewed ELF and generated IDL, each with
its exact SHA-256, and both owner-only Devnet RPC files in `target/devnet`:

```sh
DEVNET_CANDIDATE_ELF=/absolute/path/to/reviewed/crash_bankroll.so \
DEVNET_CANDIDATE_SHA256=<exact-reviewed-sha256> \
DEVNET_CANDIDATE_IDL=/absolute/path/to/reviewed/crash_bankroll.json \
DEVNET_CANDIDATE_IDL_SHA256=<exact-reviewed-idl-sha256> \
node scripts/preflight-devnet-upgrade.mjs
```

For the actual pause-and-drain cutover check, append `--require-ready`. That
mode still prints the paired read-only report, but exits 2 unless both
`budgetReady` and `quiescent` are true. Ordinary mode exits 0 after a valid
diagnostic snapshot even when the vault is still unpaused. Neither mode checks
independent review, sponsor operations, or rollback approval. RPC requests
have a 12-second deadline, and transport failures print only the failed phase
so private endpoint credentials cannot appear in the diagnostic.

It verifies Devnet genesis, the linked upgradeable program, admin authority,
the current full ProgramData pin, vault layout, and both candidate hashes. It
also rejects malformed, duplicate, or colliding IDL instruction discriminators.
The program, ProgramData, vault, and admin balance are read together from a
finalized account snapshot on **each** of two distinct RPC provider hosts.
Their account bytes, ownership, balances, and executable flags must agree;
the observed heads and snapshot slots must be within 128 slots. Both providers
must also agree on the quoted buffer and ProgramData rent. This catches a
lagging or contradictory provider during a cutover preflight, but a matching
sample does not prove independent ownership or archival retention. The admin
must still be an empty-data System wallet able to pay upgrade rent.
The hashes pin reviewed artifacts; they do not prove the ELF and IDL correspond
to each other. A candidate IDL with the wrong program address is rejected.
The generated localnet IDL carries the local fixture address; a
separately staged Devnet IDL changes only that address, and its own hash is
listed below. Their ABI still needs staged integration tests and review.
It quotes a fresh upload buffer, a ProgramData extension with 10,240 bytes of
headroom, and 0.02 SOL of transaction-fee reserve. It reports the admin budget
and whether the vault is paused with zero unsettled stakes and payout reserve.
Its output is **not** authorization to deploy: it does not prove backups,
independent security review, or a complete historical referral index.

The current staged V3 candidate is 863,960 bytes, with ELF SHA-256
`1bf0f67cbee3bc16afa0a803f722bdfb7512f840e3ee209dde5c4c3c8f1448d5`.
Its generated IDL is 104,858 bytes, SHA-256
`5ca3cafa1afde145114e5fc8d0851a2a0f2e3c145755b103c319b08abb0b7a88`.
Both files are under `target/devnet/staging-v3/`; neither is served to the
live game. The prior 861,344-byte V3 candidate and its hash are obsolete.
Localnet contract suites for wallet play, Play Balance, referrals, CPI rollback,
and executable-player settlement passed with this source. The guarded
referral-operator lifecycle also passed locally through epoch publication,
award approval, and claim. These tests do not resolve the paid-campaign
blockers below.
An independent read-only rent preflight for the current candidate calculated
5.294162680 test SOL of temporary buffer, extension/headroom, and fee reserve
against 5.473789480 test SOL in the admin wallet, leaving 0.179626800 test
SOL. The vault remains **unpaused**, so the quiescence gate fails. Recompute
these values immediately before any deployment attempt. This is the preserved
**V3-only** quote; it must not be used to fund a V4 upgrade.

The **pre-governance V4 candidate**, now obsolete because the source ABI has
separate rent payers for initialization, remains staged under
`target/devnet/staging-v4/` for comparison only:
ELF 1,166,104 bytes, SHA-256
`4062065b7cc4b50b2e16d2763d0bacc92b9383575b6dd974d5b4172d2b2e117a`;
generated localnet IDL 165,146 bytes, SHA-256
`e4842c2e5ca43f6571b3d79a14b280e1a432ee5819a1bf2b2c0182cf62e85e45`.
A separate deployment-specific IDL changes the **one** program-address field
to the Devnet program; its SHA-256 is
`2469b1ae1421ac0fcdb61f260d95dd87fcbbf79b023b3a2c1586afef5a0647ac`.
The revised `scripts/verify-v4-candidate-abi.mjs` checks seven exact account
layouts and 24 instruction account lists/arguments, including the distinct
rent payer for initialization and round terminal actions. The obsolete IDL
predates that revision and must not be treated as a passing artifact. ABI
checking does not by itself prove the ELF and IDL correspond or supply an
independent audit.

The read-only Devnet preflight on those obsolete V4 files quoted **8.363945720
test SOL** temporarily for a fresh upload buffer, ProgramData extension with
headroom, and transaction fee reserve. The admin held **5.473789480 test
SOL**, a **2.890156240 test SOL shortfall** at that time. This historical quote
must not be used to fund or review the new candidate.

The previous **source-only V4 governance candidate**, built before the separate
Play Balance referral path, was staged under
`target/devnet/staging-v4-governance/`; that path now holds the current
candidate below. Its historical Devnet ELF was
1,167,256 bytes, SHA-256
`6aea57c3baf4de79b06173d5a5daae561d94721ecd287e7778ddff46febec587`.
The historical generated localnet IDL was 165,438 bytes, SHA-256
`ad65e6fc9688e9fc7b072cda4b61d044eb88decd9e5c0c81a80e6b36944886d8`.
`scripts/stage-v4-governance-candidate.mjs` checked that the ELF contains the
Devnet program ID and excludes the localnet fixture ID, then changed exactly
one root address field in the generated IDL. The resulting Devnet IDL is
165,438 bytes, SHA-256
`6f643c4a1d77b803f058765d2cb57f35b10ea1bae7f1950489494c43302d0e40`.
The strengthened ABI checker passed against this pinned Devnet IDL with seven
exact account layouts and 24 instruction signatures, including the round
terminal actions and separate initialization rent payers. This source-only
build is not served to the live game.

At finalized snapshot slot **504645292**, the read-only preflight found the
live ProgramData still matched the V2 engine pin. For the new candidate it
quoted **8.375650040 test SOL** of temporary capacity: **5.930498680** for a
fresh upload buffer, **2.425151360** for ProgramData extension with 10,240
bytes of headroom, and **0.020000000** for transaction fees. The admin held
**5.473789480 test SOL**, a **2.901860560 test SOL shortfall**. The vault was
unpaused, with no active round or unsettled exposure at that snapshot, so both
`budgetReady` and `quiescent` were false. This
quote changes with account balances and rent and must be rerun immediately
before any independently reviewed upgrade. It does not resolve the paid V4
integration and review gates below.

**Funding update, finalized slot 504726093:** a successful 3.000000000 test
SOL System transfer to the deployment admin finalized at slot 504725900
(signature `39vvnzEwEWrKtS2KPC73VzcmpwFa3DxKfoQiap9DxTcMVksgH6N3cVeX3WGVdx1tiy37znALpnktn4SmCQ1hntmc`).
The admin now holds **8.473789480 test SOL**. The same pinned V4 candidate
still quotes **8.375650040 test SOL** of temporary capacity, leaving
**0.098139440 test SOL** at this snapshot; `budgetReady` is now true. The
live ProgramData still matches the V2 engine pin. The vault is unpaused,
with no active round or unsettled exposure at this snapshot, so `quiescent`
remains false. The transfer funds only a possible later upgrade; it does not
close the integration, custody, or independent review gates.

That previous candidate passed **11 localnet integration suites**: governance
CPI, V4 placement/refund/missed-start cancellation, V3 referral compatibility,
top-level game CPI restrictions, wallet Play Balance, core rounds, executable
player behavior, Play relay, and referral operator lifecycle. The engine suite
passed **167/167** tests and its TypeScript typecheck passed. These checks use
localnet and source-only archive mocks; they are not a Devnet V4 smoke test or
an independent audit.

### Previous source-only V4 Play Balance candidate

The fresh Devnet-key ELF is **1,299,296 bytes**, SHA-256
`fe212a82ac81d1a5f2488856751882ec65916eed558686f829bb5786c417c386`.
The generated localnet IDL is **190,796 bytes**, SHA-256
`acb00cdb92820e4bcfcd0ed94593e9cfcf44b85d3d868f6c30b237ad601ab770`.
The staged Devnet IDL changes exactly the root address field, retains the same
byte count, and has SHA-256
`7d37f18b1626aafc20d11d93e2c410e740aa1766335a404342a6684e9c8e8eea`.
These former source and artifact hashes were recorded in the then-current
`target/devnet/staging-v4-governance/manifest.json`; that manifest has since
been replaced by the new candidate below. The exact ABI checker passed **8
account layouts and 29 instruction signatures**, including the 298-byte
`PlayBetV4`. This did not prove the ELF implemented that IDL.

The new mixed direct/Play V4 localnet suite passed **1/1**. Focused V2 Play
Balance and direct V4 referral regressions against the rebuilt localnet ELF
each passed **1/1**. The mixed suite checked sponsor-paid placement, session
limits and revocation, owner-bound volume, cashout authority, settlement and
refund into Play Balance, award publication and claim, and rejection of an
early or wrong-recipient rent close. The **post-retention rent credit** has not
yet been observed at runtime and remains a release test gate. An opt-in
two-phase test prepared a settled PlayBetV4 twice, but the local macOS
validator panicked in `accounts_hash_cache` with `Too many open files` before
it could restart at the 216,000-slot retention target, including with a
432,000-slot epoch. The test does not count as a passed rent-return check.

At finalized slot **504735357**, the read-only preflight confirmed that live
ProgramData still matched the V2 pin and the admin held **8.473789480 test
SOL**. The fresh candidate needs **9.717176440 test SOL** temporarily:
**6.601261880** for an upload buffer, **3.095914560** to extend ProgramData
with 10,240 bytes of headroom, and **0.020000000** for transaction fees. That
is a **1.243386960 test SOL shortfall** at the snapshot. The vault was
unpaused, with zero active/unsettled exposure; `budgetReady` and `quiescent`
were both false. A future funding transfer or changed binary requires a fresh
quote. The live program, served IDL, engine pins, and signing authority were
not changed.

**Earlier read-only check, finalized slot 504755743:** the staged ELF and IDL
matched the manifest at that time and the exact ABI checker passed 8 account
layouts and 29 instructions. The current ProgramData was still the pinned V2 hash.
The admin holds **8.473789480 test SOL** against the same
**9.717176440 test SOL** temporary requirement, a **1.243386960 test SOL**
shortfall. The vault remains unpaused with zero active/unsettled exposure.
The engine suite passes **209/209**, the web suite **100/100**, and the fairness
suite **4/4**; both TypeScript typechecks and the optimized web build pass.
These were source and local UI checks, not a V4 Devnet deployment test. The
contract alias fix below makes this ELF and funding quote obsolete.

### Current source-only V4 candidate

A focused [vault initialization review](contract-initialization-alias-audit-2026-09-27.md)
found that a newly initialized vault could set its operator or fee recipient
to its own PDA, leaving bond funding or fee collection unusable. The source
now rejects either alias. This is a source-only fix; it did not change the V4
account layout or instruction ABI and is not deployed to Devnet.

The rebuilt Devnet-key ELF is **1,300,104 bytes**, SHA-256
`e8ad8cc923cff7f47ceb2aa852d292114c31cf93eb49e6b5d492d4521fd0ffd8`.
The generated localnet IDL remains **190,796 bytes**, SHA-256
`acb00cdb92820e4bcfcd0ed94593e9cfcf44b85d3d868f6c30b237ad601ab770`.
The deployment-specific Devnet IDL remains **190,796 bytes**, SHA-256
`7d37f18b1626aafc20d11d93e2c410e740aa1766335a404342a6684e9c8e8eea`.
The staging manifest now pins those artifacts and the changed source hash.
The exact ABI checker again passes **8 account layouts and 29 instruction
signatures**. The compiled binary and IDL correspondence still needs
independent review.
The new `npm run test:contract:v4-rent` test first places and settles a real
V4 Play bet on a local validator. It then loads that exact settled account
snapshot and the same localnet-key SBF binary into LiteSVM. It passed the
216,000-slot boundary: close at the preceding slot failed, a wrong rent
recipient failed at the boundary, and a valid close at the boundary removed
the account and credited its exact **2,964,960 lamports** to the saved sponsor.
This proves the compiled localnet instruction against a real settled-account
snapshot. It does **not** replace the failed full Agave validator restart/warp
test or prove the close worker and archival accounting in production. An
optional run also loaded the exact staged Devnet-key candidate ELF (SHA-256
`e8ad8cc923cff7f47ceb2aa852d292114c31cf93eb49e6b5d492d4521fd0ffd8`)
in LiteSVM. It first proved the original settled account referenced the
localnet round-0 PDA, then rebased only the round key and PlayBetV4 bump and
used canonical candidate PDAs. Both binary tests passed: an early close and
wrong recipient failed, and the candidate close returned the exact
2,964,960-lamport rent to the saved sponsor at the retention slot. The
candidate-key placement and settlement lifecycle, full validator warp, live
Devnet upgrade, and production close worker remain untested.
The focused localnet Play Balance suite rejected both invalid vault aliases
and passed its normal game, settlement, and timeout flow (**1/1**); Rust
library tests passed **5/5**. The engine suite passed **209/209**, the web suite
**100/100**, and fairness **4/4**, with both TypeScript typechecks and the
optimized web build passing. These checks do not constitute an independent
program audit or a V4 Devnet smoke test.

**Read-only preflight, finalized slot 504762475:** the live ProgramData is
still the pinned V2 hash. The deployment admin holds **8.473789480 test SOL**.
The new candidate quotes **9.725385720 test SOL** temporarily:
**6.605366520** for a fresh upload buffer, **3.100019200** for ProgramData
extension with 10,240 bytes of headroom, and **0.020000000** for transaction
fees. The snapshot shortfall is **1.251596240 test SOL**. The vault remains
unpaused with no active round or unsettled exposure, so both `budgetReady`
and `quiescent` are false. This is a snapshot, not a funding request or an
upgrade authorization; the exact release binary must be rebuilt and requoted
after all integration and review gates are complete.

A repeat read-only preflight at finalized slot **504819235** matched the same
V2 ProgramData and candidate ELF/IDL hashes. The admin balance, temporary
requirement, **1.251596240 test SOL** shortfall, and unpaused vault state
were unchanged. This repeat is a snapshot, not a request to fund or upgrade.

### Source-only V4 placement boundaries

The [browser wager candidate builder](referral-v4-web-wager-candidate.md) now
checks the reviewed V4 route, recent on-chain state, stake capacity, and the
slot cutoff before constructing either the wallet-funded or Play Balance V4
instruction. It is not imported by the live game and cannot sign or send.
The [sponsor placement inspector](referral-v4-sponsor-gateway.md) checks the
exact delegate-signed legacy transaction, V4 instruction ABI, canonical
accounts, bounded fees, and immutable message before reserving sponsor spend
in the durable journal. It is not connected to a sponsor signer or broadcaster.
The new [dual-RPC quote producer](referral-v4-dual-rpc-quote.md) checks pinned
ProgramData, matched account snapshots, rent, exact-message fee, blockhash,
cutoffs, and sponsor balance at two distinct Devnet HTTPS RPC hosts. Its
private quote brand is accepted by a source-only reservation wrapper; no
signer or network route imports that wrapper. The journal verifies all
required signatures on signed bytes before accepting them or replaying them
after restart. An independent boundary review also closed a
duplicate-admission path that could have returned saved signed bytes without
the `exactRetry` fresh-height check; signed and finalized intents now reject
duplicate admission.

The [finalized placement receipt gate](referral-v4-sponsor-receipt.md) now
checks both RPCs' saved signature and transaction, fee and rent movements,
current bet identity, and the same pinned ProgramData before posting actual
spend to the journal. It halts on unsigned restart reservations, missing or
pruned history, provider disagreement, or an already-closed bet; it cannot
resolve these from a negative signature lookup. A production archival index
and reviewed ambiguity resolution remain necessary.

The source-only [placement lifecycle](referral-v4-sponsor-lifecycle.md) now
connects that quote, journal, and finalized receipt gate without a signer or
sender. It reserves before signing, re-quotes the exact message and checks all
pending placement and close-fee wallet commitments before persisting signed
bytes, and allows only saved-byte retries after a fresh dual-RPC ProgramData
check. A source-only [send boundary](referral-v4-sponsor-lifecycle.md) now
passes only those persisted bytes to an injected server transport, checks its
returned signature, and keeps an ambiguous send fully reserved. No sponsor
signer or live transport is attached. The [close-fee and rent gate](referral-v4-close-fee-proof.md) reserves
fees durably in the same journal and requires a matching finalized close
receipt before releasing PlayBet rent. A routine pre-retention close check
leaves the journal usable. The bounded [no-inclusion checker](referral-v4-sponsor-absence.md)
now uses a durable, dual-RPC finalized checkpoint recorded before sponsor
signing. It scans that block and subsequent complete finalized blocks,
including failed transactions, through blockhash expiry. A branded proof can
atomically mark an unlanded intent `proven_absent`, releasing only its unspent
fee and rent commitments while keeping its key and rate history. Old rows
without a checkpoint still scan from deployment and can remain unresolved
under the 1,024-slot bound. The checked normalized block transcript now commits
atomically with the `proven_absent` row. A read-only replay detects missing or
altered transcript bytes after restart, and the source-only halt-clear wrapper
replays every released absence before clearing the journal halt. This does not
turn two archival RPC observations into cryptographic non-inclusion proof.
The [read-only provider preflight](referral-v4-sponsor-provider-preflight.md)
now passes a capability sample against separate Helius and Alchemy Devnet
endpoints. At finalized slot 504794941, both agreed on the current V2
ProgramData bytes and on complete sampled blocks at the head and 1,024 slots
back. Alchemy reported a first available block of 503367959, so continuous
historical coverage and retention beyond its current window are not proven.
The source-only [online journal backup utility](referral-v4-sponsor-backup.md)
now copies WAL-backed reservations, validates all saved rows and both kinds of
absence transcripts on a throwaway copy, and refuses overwrite. A source-only
local authenticated-encryption wrapper now supports an owner-only key and
validated restore. Actual off-host backups, provider operations, an exclusive signer/sender, and
independent review remain release gates. The detailed evidence is in the
[V4 release handoff](v4-release-handoff-2026-09-27.md).
The read-only [retention monitor](referral-v4-sponsor-retention.md) now checks
the shallower provider's first-available block against the 1,024-slot proof
window and, when supplied an existing journal, pending placement and close
floors. The source-only checked [close absence recovery](referral-v4-close-recovery.md)
now releases only an unspent close fee after dual-RPC expiry proof while
keeping PlayBet rent outstanding. It has no live signer or worker.
A read-only sample with a disposable empty journal at finalized slot 504807219
reported 1,415,801 slots of lookback on the shallower provider. It cannot
establish continuous block coverage or long-term
retention, and scheduling and off-host archive operations remain open.
The focused absence suite passed **13/13**, the sender/lifecycle suite passed
**13/13**, the combined engine suite passed **273/273**, and engine TypeScript
typecheck passed after these changes. A read-only synthetic absence-parser
smoke over real finalized Devnet blocks also passed after canonicalizing
provider JSON field order. These are source and sampled provider
checks, not a Devnet V4 smoke test or a production close-worker test.

The [mixed-position reader](mixed-position-migration.md) can inspect supplied
V2/V4 wallet and Play bet candidates in one bounded finalized snapshot, but
does not discover unknown wallet nonces or prove historical completeness. The
four-generation settlement planner is also source-only. No paid referral route
is enabled. The
[dependency audit](dependency-audit-2026-09-27.md) records remaining moderate
transitive findings and the limits of the local reachability review.
After these source-only changes and the network/genesis and HTTPS receipt
hardening, the engine suite passed **222/222**, the web
suite **105/105**, both TypeScript typechecks passed, and the optimized web
build passed. The served web IDL remained V2.

## Fresh read-only V4 preflight at slot 504876719

The pinned 1,300,104-byte V4 Devnet ELF and 190,796-byte Devnet IDL still
match their staged hashes; the ABI checker again passed 8 account layouts and
29 instructions. The finalized live ProgramData remains the exact V2 pin.
The upgrade admin held **8.473789480 Devnet SOL**. A fresh buffer, ProgramData
extension with 10,240 bytes of headroom, and fee reserve totaled
**9.725385720 Devnet SOL**, leaving a **1.251596240 SOL shortfall**. The vault
had zero unsettled stakes and payout reserve and no active round, but it was
**unpaused**. Budget and quiescence therefore both failed. This is a
read-only quote, not a request to transfer SOL or approval to upgrade.
At nearby finalized slot 504876833, the distinct Helius and Alchemy RPCs
agreed on the live V2 ProgramData, produced-slot lists, and full parsed block
digests at a recent and 1,024-slot historical sample. Alchemy's first
available block was 503533114, so its Devnet retention is moving and still
needs continuous monitoring or an independent local archive.

## Refreshed read-only V4 preflight at slot 504920003

The same exact staged candidate ELF and IDL hashes passed the read-only
preflight again. The live ProgramData still matches the pinned V2 hash.
The admin balance remained **8.473789480 Devnet SOL** and the temporary
buffer, extension, and fee requirement remained **9.725385720 Devnet SOL**,
so the shortfall is **1.251596240 Devnet SOL**. The vault had zero active
round exposure but remained unpaused; `budgetReady` and `quiescent` were both
false. This is not a transfer request or upgrade approval.
At finalized slot 504920001, the two configured providers agreed on the V2
ProgramData and on parsed block digests at recent slot 504920001 and historical
slot 504918977. The shallower provider's first available block had advanced
to 503617335. These two samples do not prove continuous archival coverage.

## Read-only V4 preflight at slot 504932522 — 28 September 2026

The committed candidate ELF and Devnet IDL still match their exact SHA-256
pins. The live full ProgramData remains V2 at
`ebefa5f8bb2f808e482008de0e934dae74155bc0feb9b48ed87e820b42ea3f03`.
The admin held **8.473789480 Devnet SOL**; the fresh temporary upload buffer,
ProgramData extension, and fee reserve still totaled **9.725385720 Devnet
SOL**, a **1.251596240 test SOL shortfall**. The vault had no active round,
unsettled stakes, or reserved payout, but was unpaused. Thus `budgetReady`
and `quiescent` were both false. This is a read-only snapshot, not a funding
request or rollout approval. Requote immediately before any upgrade.

## Current release blockers

- The V3 settlement argument changes the instruction ABI. The contract,
  engine, wallet fallback, tests, and generated IDL must roll out together
  only after V2 bets are drained and the engine is stopped.
- The source now has a checkpointed, independently reconciled **V3** placement
  index and a distinct indexed epoch digest. It avoids the bounded Bet-address
  history fallback for closed accounts and starts after the reviewed V3
  upgrade slot. This is nonpayable pilot infrastructure. The separate V4 Bet
  path has its own placement parser, index, and digest; they are source-only.
- A pause is currently an approval switch, not a historical eligibility
  boundary. The escrow also allows unreserved surplus withdrawal while
  earlier eligible bets may remain unsettled. See
  [referral-pause-semantics.md](referral-pause-semantics.md) and the
  [V4 terminal closeout design](referral-v4-closeout-design.md). The source-only
  V4 direct-SOL path now records permanent per-owner volume and losing fees,
  reserves a capped pool, computes owner awards on-chain, and permits claims
  to the saved referrer. A separate V4 placement archive and checked
  settlement-instruction builder exist, but neither can send game transactions
  or authorize a paid campaign. The source-only
  [terminal replay journal](referral-v4-terminal-replay.md) checks dual-provider
  finalized placements, round outcomes, settlement/refund, the published pool,
  current ProgramData, and permanent on-chain aggregates. It can cover long
  campaigns only when both RPC histories are indexed **before pruning** and
  the dual-observed SQLite journal is durably preserved; it has no cryptographic
  inclusion proof after history is lost. Replay still bounds one cohort to
  100,000 placements. A separate Play Balance V4 contract path, mixed-cohort
  archive parser, checked settlement adapter, and focused localnet tests now
  exist. A source-only four-generation settlement planner now reconciles V2
  wallet, V2 Play, V4 wallet, and V4 Play bets to the on-chain outstanding
  count. A separate durable sender now signs and sends its checked batches;
  one localnet run settled all four generations and reconciled the same
  finalized signature after a journal reopen. It is not wired to the live
  controller. Engine V4 live routing, durable production
  archive operations, UI routing, and public terms remain incomplete. The
  V4 Play sponsor must also budget permanent owner-epoch rent separately from
  temporary bet rent with atomic durable reservations; the current V2 session
  does not authorize charging either to the player's Play Balance. A
  source-only SQLite journal now enforces these separate caps and exact-byte
  retries, and a transaction inspector checks the exact V4 placement message.
  A source-only local signer, serial worker, and sender now persist and transmit
  exact signed bytes under an exclusive journal lock. A dual-RPC quote producer and finalized
  receipt checker, placement lifecycle, close-fee reservation, finalized
  pre-signing checkpoint, and bounded ambiguity resolution now exist in
  source. A source-only composition root now combines the exact candidate
  deployment preflight, one journal and worker lock, and matching placement
  and cashout gateways. It is not connected to the live V2 entry point and
  has not been independently reviewed with production archival retention and
  custody.
  The source-only browser preflight and wager builder check a
  reviewed finalized ProgramData hash, IDL digest, canonical V4 campaign
  accounts, and a more recent account snapshot; they cannot enable a wager
  route. See the
  [V4 sponsor rent policy](referral-v4-sponsor-rent-policy.md) and
  the [owner award design](referral-v4-awards-design.md). Paid referrals must
  stay disabled until these paths and terms agree with the deployed contract.
- Mainnet still needs an independent program and economic audit, reliable
  archival RPCs and cranks, load and rent testing, and the applicable gambling
  and affiliate review. Source V4 now has a localnet-tested governance-PDA
  signature path and distinct rent payer, but a production governance
  controller, treasury policy, and migration for the existing fixed Devnet
  vault admin remain open. See the [custody migration note](v4-custody-migration.md).

## Fresh read-only quote at finalized slot 505056376 — 28 September 2026

A paired-provider recheck at finalized slot **505062269** agreed on all four
accounts and rent quotes. The provider heads were 505062272 and 505062273.
The admin remained at 9.973789480 SOL and the temporary requirement remained
9.725385720 SOL. The vault was still unpaused with zero active exposure;
`budgetReady` was true and `quiescent` false. This later sample does not change
the release gates below.

The user's **1.500000000 Devnet SOL** transfer to the admin finalized in
transaction `4uGHjr2euH4sQyxEawVMwpmRHGZoS95K7AHjtNsHpF1zaZLvZD5jdA5R6h5stRmTCf9713kHjYRnvPYdDKaG6WPR`
at slot 505056196. The source was
`68vHwqmN3kXcV915CEakAW6ejVqDPJePc7g5gK5d3C18`. The admin's finalized
balance increased from 8.473789480 to **9.973789480 SOL**. Against the exact
staged ELF and IDL hashes above, the read-only preflight quoted
**9.725385720 SOL** of temporary buffer, extension, and fee funding, leaving
**0.248403760 SOL** of headroom. `budgetReady` is true. The live program still
has the pinned V2 ProgramData hash; the vault has no active round, unsettled
stake, or reserved payout, but remains **unpaused**, so `quiescent` is false.
Neither local service was listening on ports 8788 or 3000 during this check.
No upload, pause, upgrade, or other state change was attempted. Requote at
cutover because rent, balance, and vault state can change. Funding clears the
previous shortage; independent review, archival operations, coordinated
runtime/ABI integration, and a paused/drained cutover remain open.

After that snapshot, the V2 engine and web server were restarted. The engine
initially reported `/readyz` 503 because its separate operator wallet held
0.042818920 SOL, below the 0.043585520 SOL round-opening reserve. An airdrop
attempt failed. A disposable project test player wallet then sent **0.010000000
Devnet SOL** to the operator in finalized transaction
`1yscLX3g76CAVp3WQ1FzAGpCh7PubFazJbZmzHxkrvRQUejHHEVDXAuQySLDuALduqobMxS4cL5sNZvjB3mykfV`.
The upgrade admin was not charged. The engine opened V2 round 579 and `/readyz`
and `/game` both returned HTTP 200. This is a short-lived operating top-up,
not evidence of V4 readiness; the operator's rent reserve needs monitoring.

## Earlier read-only quote at finalized slot 504929073

The pinned staged V4 ELF and Devnet IDL again matched their exact review
hashes. The live program remained V2. The admin held **8.473789480 Devnet
SOL**, while the temporary buffer, extension, and fee requirement was
**9.725385720 Devnet SOL**, leaving a **1.251596240 SOL shortfall**. The vault
had no active round or unsettled exposure but was unpaused, so `budgetReady`
and `quiescent` were both false. No transaction or state change was made.
The distinct archival providers agreed on a recent finalized header at slot
504927108 and reported a 1,294,958-slot common lookback. The
[provider evidence review](v4-archival-provider-evidence-2026-09-27.md)
explains why this does not establish a Devnet retention commitment.

The planned upgrade order is: review exact source and generated IDL; back up
V2 ELF, IDL, keys, engine environment, and database together; pause and drain;
verify finalized zero exposure; stop the engine; upload the fresh buffer and
verify every byte; extend ProgramData; upgrade; verify final bytes and
authority; update engine pins and matching IDL; restart and run Devnet smoke
checks for that exact version. A paid campaign has its own later activation gate.

A [checked local V2 snapshot](devnet-v2-rollback-snapshot.md) was created on
28 September 2026 at finalized slot 505065327. Its owner-only manifest digest
is `d531ed178338e9500d11755969798fa967e971b98e50164903fa8a688a81a1af`.
An offline restore verification checked every file hash and the copied SQLite
database; the snapshot contained 581 rounds through round 580, matching the
live database at that check. Take a **new** snapshot after pause/drain at the
actual cutover. This local copy is not an off-host backup or an automatic
rollback authorization.

## Read-only recheck at finalized slot 505136390 — 28 September 2026

The tracked V4 review bundle again passed its ELF, IDL, source-hash, and
single-address-substitution checks. The exact ABI checker validated eight
account layouts and 29 instruction signatures. The two Devnet RPC providers
agreed on the live program, ProgramData, vault, admin, and rent quotes at
snapshot slots 505136390 and 505136389; both finalized heads were 505136393.
The live ProgramData still had the pinned V2 hash
`ebefa5f8bb2f808e482008de0e934dae74155bc0feb9b48ed87e820b42ea3f03`.

The admin held **9.973789480 Devnet SOL**. A fresh 1,300,104-byte candidate
upload buffer required **6.605366520 SOL**, the ProgramData extension quote
was **3.100019200 SOL**, and the fee reserve was **0.020000000 SOL**. The
temporary requirement was **9.725385720 SOL**, leaving **0.248403760 SOL**.
The vault had no active round, unsettled stake, or reserved payout, but was
**unpaused**. `budgetReady` was true and `quiescent` false. No transaction,
pause, upload, or upgrade was attempted.

The current source passed all **418 engine tests** and engine typecheck. A
fresh local build loaded a 1,300,104-byte localnet-key ELF into a validator;
the V4 Play test prepared a real settled account, then LiteSVM proved that the
compiled close instruction returned the exact saved sponsor rent at the
retention slot. The three offline backup-cycle tests also passed. These checks
do not replace a deployed Devnet drill, independent review, or continuous
archival retention evidence.

## Read-only strict check at finalized slot 505149329 — 28 September 2026

The reviewed V4 bundle and two-provider Devnet preflight still matched the
live V2 program, vault, admin, and rent quotes. The admin held **9.973789480
test SOL** against a temporary requirement of **9.725385720 test SOL**, a
**0.248403760 test SOL** margin. The vault had zero exposure but remained
unpaused. `--require-ready` exited **2** with
`resourceAndQuiescenceReady: false`; no transaction was sent.

A new owner-only V2 rollback snapshot at finalized slot **505148851** passed
offline manifest, exact code/IDL, key, and SQLite restore checks. Its manifest
SHA-256 is `38fdb7b9a16b067984bd239c194c3dd8e055f3de72297b5fcb0852eee6eebc86`.
It contains private keys and RPC URLs under ignored `target/devnet`; it is a
local recovery point, not an off-host backup or cutover authorization.
