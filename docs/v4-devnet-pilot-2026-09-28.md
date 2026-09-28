# V4 Devnet pilot — 28 September 2026

The V4 program is deployed on Devnet for test SOL. This is a limited pilot,
not a mainnet release or an independent audit. The public web game uses the
V4 Play Balance path for wallets without an existing invite binding. Paid
referral placement and awards remain disabled. A wallet with an existing
binding may see the V4 sponsored route unavailable during this pilot; owner
recovery remains available. Do not advertise referral rewards yet.

| Item | Finalized evidence |
| --- | --- |
| Program | `9gVRGtjJ6kcP7d86Xy9ZdfCNqnKyz79PEANBmbqZogcB` |
| Upgrade transaction | `2c3MrLFVPMVpPmmzNbGWHjVU6zvf9cZYPGYWaR5cefyapYiUKAXodMEVeqQafkmvrh8WbpxoFhth1WXu71y9uKNR` |
| Deployment slot | `505220354` |
| ELF SHA-256 | `e8ad8cc923cff7f47ceb2aa852d292114c31cf93eb49e6b5d492d4521fd0ffd8` |
| Full ProgramData SHA-256 | `979cd44392d3e73d3fea446ddc4dada8ccc640005aa93356bfb44ff25dd61e3d` |
| Reviewed V4 IDL SHA-256 | `7d37f18b1626aafc20d11d93e2c410e740aa1766335a404342a6684e9c8e8eea` |
| Pilot sponsor | `3qTPtR2Ek6e5mPMkQzaJsXjDBHg5cis2iPAepiwYbqxR` |

Both independent configured Devnet RPCs returned the exact ELF, the same
ProgramData bytes, and the same deployment slot at finalized commitment. The
vault was drained and paused before the upgrade, then unpaused after both
checks passed. The operator and sponsor received small Devnet test balances.
The V4 engine started with paid placement disabled and opened round 581 after
a WebSocket viewer connected. Its unbound placement and cashout capability
endpoints returned the expected program, genesis, ProgramData, and IDL pins.

The new sponsor was verified unused and unfunded on both RPCs before its
owner-only SQLite journal was bootstrapped. An encrypted local backup completed
a restore drill, journal replay, retention check, and live ProgramData check.
The backup health check reported `healthy` after activation. The backup key and
archive currently remain on this host; off-host recovery is still a release
gate for paid routing. The configured campaign and policy hashes are reserved
placeholders for this unbound pilot; no V4 referral escrow has been funded or
approved. Never turn on paid placement using those placeholders.

The engine reports `/readyz` as unavailable during the configured empty-round
cooldown, even while `/healthz` is alive and the previous round is settled.
Operational alerts should distinguish that intentional pause from RPC, lease,
and settlement failures; a supervised service and alert policy remain to be
built.

## Play Balance smoke and recovery

A disposable Devnet wallet authorized a Play Balance session and tested
0.01 SOL unbound wagers. Early failures exposed two timing errors: a 1.3 MB
ProgramData read was included in a two-slot processed account snapshot, and
the sponsor required two independent RPCs to report the same *latest*
blockhash. The click path now uses a small processed batch after activation
has checked the full deployment, while the sponsor checks the full pinned
ProgramData on both RPCs and validates the *signed* blockhash on both.

Two later candidates reached an unsigned sponsor reservation. The sponsor
signed locally, but its second full quote failed before signed bytes were
journaled. Neither transaction was broadcast. Each reservation was released
only after the original blockhash expired and both archival providers
supplied a complete checked absence transcript. The retained proofs cover
151 and 153 finalized blocks respectively; both intents are `proven_absent`
and the journal halt was cleared. The recovery scan needed paced full-block
reads and transport retries because the primary RPC returned intermittent
429 errors. The current lifecycle now journals the exact sponsor signature
immediately after local signing. The existing sender performs a separate
receipt, code-pin, and blockhash review before any broadcast. If that review
fails, the signed bytes remain available for exact-signature recovery.
A fresh encrypted local backup then passed restore, transcript replay,
retention, and live-code checks with both absence proofs included.

A later 0.01 SOL candidate in round 607 reached a **signed** sponsor journal
entry. The browser's 12-second request timed out while the sponsor continued
its independent checks. Neither provider observed the signature or a canonical
PlayBet at finalized commitment. After blockhash expiry and round settlement,
the stopped engine's recovery command completed a dual-provider archival
absence proof; the entry is `proven_absent` and the journal is clear. The
encrypted backup passed its restore and replay drill with this third proof.
The unbound HTTP route now acknowledges `processing` after eight seconds,
and the browser watches the journal and on-chain position without signing a
second wager. If the sponsor rejects before creating an intent, the missing
position and `none` status release the attempted flow with an explicit error.
The finalized quote checks a tip block first and steps eight slots back only
when its header is unavailable on either provider.

Later attempts identified processed-bank lag, a race between the finalized
floor and observed tip, and a race in session activation. Bounded rereads and
post-read tip checks now handle these without accepting a stale wager. An
ambiguous signed placement was resolved only after its original blockhash
expired and both archival providers proved checked absence. Several later
unbound `PlayBet` transactions landed on-chain and settled automatically.
Earlier successful placements lost without a cashout request.

Round 632 completed the first sponsored cashout request on Devnet. The
0.01 SOL PlayBet and `request_play_cashout` both finalized; the request
signature was `5LBoKASFo6C7QpAHDrEPLpBfLqMhJoStE8nrVN8WWLcvcSSsKHfzLSh7r9uR5ifXZy8Yj11n5yyzhUos1othBwmE`.
The sponsor cashout journal was reconciled to `finalized_success`, and the
encrypted local backup passed restore, transcript replay, retention, and
live-code checks. The requested multiplier was 2.2903x, above that round's
1.4309x crash point, so the on-chain PlayBet settled as a **loss with zero
payout**. This established a finalized popup-free request and automatic loss
settlement before the winning payout test below. Ticket
preparation during LIVE consumed much of the early flight.

The browser and sponsor can now prepare a short-lived ticket after the bet
lands but before the flight begins. A ticket cannot be claimed until a trusted
LIVE slot, and the sponsor checks the signed blockhash again before reserving
its fee. Read-only ticket preparation may be retried when the two RPCs have
temporarily divergent processed tips. Round 635 demonstrated the preflight:
the ticket was ready before the first flight slot, and the popup-free cashout
request `5aonfqs1h7wRZbRUv1QqNcBduxCZCqED6457bnK8dXazKWMRxdEUBxhGnCh8BsybxFNKfyDVhoSJR1vNXF6MaLQc`
finalized at slot `505267518`. Both independent RPCs agreed on the finalized
Round and PlayBet: 0.01 SOL stake, 1.1807x recorded request, 1.5353x crash,
and **0.011807 SOL automatically paid**. The player received 0.001807 SOL
gross game profit before transaction fees. The finalized PlayAccount balance
was 0.021807 SOL, matching the prior 0.02 SOL balance minus the 0.01 SOL
stake plus the 0.011807 SOL payout. The sponsor cashout intent was
then reconciled to `finalized_success` and included in a healthy encrypted
backup.

## Owner fallback and restart checks

With the engine stopped, the site's finalized-position reader reconstructed
round 635 from both RPCs as a won unbound bet with the same 1.1807x request
and 0.011807 SOL payout. This recovery did not rely on the sponsor journal or
the live engine feed.

The first owner-fallback attempt in round 637 uncovered a stale account-bank
read: loading the full ProgramData in the same processed batch as the live
bet delayed the tip check. The bet and session revocation landed, but no owner
cashout transaction was signed. The bet settled normally, its placement was
reconciled, and the encrypted backup passed. Both owner fallback routes now
pin the full ProgramData at finalized commitment before reading a small,
fresh processed batch for the flight window. Focused tests advance the tip
during the code read and still require a fresh candidate.

Round 639 then exercised the owner path after delegate revocation. The owner
signed and sent the exact prepared transaction
`2SgJomqhXFfXsRTck39e5AbaLQwZKn57eWYFHXr8znhjJYJn9XBQhdFj7DMAbZm3vYBV63p4qv2wpMZtLZbTD3oJ`.
Both RPCs report it finalized successfully at slot `505270746`, with the
session still inactive. They independently reconstruct a won 1.3423x
request and 0.013423 SOL automatic payout from the 0.01 SOL stake. The
finalized PlayAccount balance is 0.01523 SOL. The sponsor's placement receipt
was reconciled after settlement and included in a healthy encrypted backup;
the owner cashout spent no sponsor fee.

An unreachable primary RPC caused V4 engine startup to fail before opening
an HTTP listener or changing the sponsor journal. Restart with the real RPC
pair passed the same deployment and journal checks, served `/healthz` and
`/readyz` with HTTP 200, and resumed the next round. This proves fail-closed
startup and a clean restart from the recovered journal. That first restart
did not test a provider outage during an in-flight signed action or automatic
provider failover.

Round 641 exercised a pending **signed cashout during a live interruption**.
The preflight ticket was ready before the flight. After the sponsor signed,
journaled, and submitted the cashout, the engine stopped while the journal
still held `signed`. With the primary RPC deliberately unreachable, offline
receipt recovery failed and left that exact intent signed; no replacement
cashout was prepared. Restoring the provider let offline recovery resolve the
saved transaction to `finalized_success`. Its stored bytes still matched the
journal SHA-256, preserved both required signatures, and produced the same
signature `dp1U119Du7RHdKU5TUzjd9KDyU72KoHJPM4wqDfJsnBo6D9U7KXVbVg9GwFMgtJUGPgpLsbFmNdxvqx5V3ztUZq`
that both RPCs found finalized at slot `505272830`. The restarted engine
revealed and settled the round. The recorded 1.2175x request exceeded the
1.0736x crash, so the zero payout was expected. Round 642 subsequently
settled, the engine stopped at its pilot cap, and the encrypted backup passed
the restore, replay, retention, and live-code checks. This tests failed
provider recovery and exact-byte restart handling for one signed cashout; it
does not provide automatic RPC failover or redundant live operations.

During the long first archival scan, an empty round timed out and was
refunded. After settlement completed, the admin rotated a newly provisioned
encrypted seed chain on-chain in transaction
`3CU1rpR8tkeNSwjJdDExa1Q1JjkxZQSdAWmXCixUkfi6wq9jYJgLWzyFhqRab7165j2y5th9htdHHnzhArrZzzD6`.
The site build serves `/game`, `/vault`, and `/fairness` locally. The pilot
must remain supervised, with paid routing off, until a normal browser smoke
passes. The local test temporarily raised the engine's 24-hour round cap from
48 to 64; the default cap remains 48 in configuration.

The first Phantom browser trial found a dead **Select Wallet** button. The
production web process had stayed up while later builds replaced its
`.next-build` directory. An isolated browser tab reproduced the dead click;
after the web process was stopped, rebuilt, and restarted, the same click
opened the wallet modal. For this pilot, stop `next start` before running
`npm run build:web`, restart it only after a successful build, and hard-refresh
any already-open browser tabs. That isolated modal check did not itself prove
Phantom authorization in Brave; the subsequent user trial did.

The user then connected Phantom in Brave and funded a 0.02 SOL V4 Play Balance
session with 0.01 SOL per-bet and 0.02 SOL total-spend limits. Both RPCs found
the funding signature finalized at slot `505279621`. A 0.01 SOL unbound bet in
round 646 landed at slot `505280021`, before start slot `505280044`, despite
the browser reporting a late/stale placement error. No cashout request was
recorded; after the 28.9263x reveal, the on-chain bet settled with zero payout.
The browser could prematurely dispose its placement flow when a journal poll
returned `none` before the sponsor had finished. It now preserves that flow
until an explicit terminal sponsor result or a settled on-chain position.
The sponsor journal also halted on a stale signed intent but its offline
recovery command did not recognize that exact halt reason. The recovery
allowlist now admits only the three exact stale placement, close, and cashout
halt reasons emitted by the ledger. The saved round-646 transaction was
reconciled to `finalized_success`, the halt cleared, and an encrypted backup
passed restore, replay, retention, and live-code checks. Another Phantom
cashout trial is required to verify the browser fix. Reloading the updated
site will discard the temporary tab key and require wallet reauthorization;
the existing on-chain Play Balance remains in place.

The next Brave attempt failed before signing with `V4 processed account
snapshot is stale.` No new sponsor placement intent appeared; the Play Balance
remained 0.02 Devnet SOL after a separate 0.01 SOL top-up during session
reauthorization. The same-origin RPC proxy was measured returning an account
bank 3–5 slots behind a subsequent processed tip during slow responses, while
the browser's unbound placement guard allowed only 2 slots. The browser now
allows up to 8 slots for this placement snapshot. The sponsor still validates
the exact signed transaction against two RPCs, and the program enforces the
round start-slot cutoff. A 9-slot lag still fails closed in the focused test.
The web build was made with the production server stopped, then restarted.
Another wallet smoke is required to verify the widened guard in Brave.

After the next reload, the user accidentally selected `Fund & enable` again,
adding 0.01 SOL, then a round-652 bet check reached the round cutoff before
signing. The journal confirms no round-652 placement. A later 0.01 SOL wager
in round 653 finalized at slot `505285120`, before start slot `505285147`.
Cashout ticket preparation did not complete: the engine logged two redacted
independent-provider or candidate errors and then a cutoff error. Both RPCs
show round 653 settled with `requestedBps = 0` and zero payout. The Play
Balance is 0.02 SOL after that loss.

The browser now makes `Reauthorize` the first action when a Play Balance
exists and shows `Fund & enable` only for first funding. It closes the bet
button 30 observed slots before the on-chain start slot, with a specific
no-submission error if verification itself overruns the cutoff. The bet click
uses the release identity already pinned by the background watcher; live
candidate account checks and the sponsor's independent binary and transaction
checks remain in force. An open processed PlayBet can now trigger cashout
ticket preparation before finalization, while terminal outcomes still require
a finalized read. The engine logs only the stage and error class for unexpected
cashout provider failures, without private RPC URLs. These changes pass web
and engine suites, but a new supervised browser cashout test remains required.

The next empty round, 654, timed out without entropy and was refunded. The
engine was stopped, the operator SQLite store was backed up locally, a new
encrypted 256-seed chain was provisioned, and the admin rotated the vault
commitment in transaction
`28YV8nbpFp6eeFziAcd2QQ5MKKbEwz36gy7bZq9kceeMrJeWTkBYMqNrfCm3QtEU8dDaiLyowCWBPNHgbHZoyixs`.
Both independent RPCs report that transaction finalized at slot `505286843`.
The engine restarted and resumed at round 655. The sponsor journal also passed
a fresh encrypted local backup cycle after round 653's settlement; the archive
is `target/devnet/v4-pilot-backups/v4-sponsor-20260928T205340.852Z-cccc2ec2be8a2591.pbe`.
The game layout now places Recent rounds in the same chart column as the graph,
so opening the Play Balance controls does not widen the history panel or leave
a gap under the graph. Desktop inspection with those controls expanded showed
the panels aligned; the mobile grid keeps graph, bet, and history in that order.

During the paused-trial audit, Brave still showed `Session Ready` for a grant
whose expiry slot had passed and whose allowance was zero. The betting control
was disabled, but the status label gave a false impression of readiness. The
UI now reports `Expired · reauthorize` or `Limit used · reauthorize` and
requires a nonexpired, funded grant for the Ready state. The updated site
build passed. A transient RPC timeout during round-657 settlement cleared on
engine restart; round 658 subsequently revealed and settled with zero backlog.
The supervised round-opening cap of 80 for 24 hours was reached, and the
engine was stopped after round 658 settled. No further betting test is
requested while the user has asked to pause betting. The site remains up for
read-only review and wallet balance access.

## Remaining gates

- Repeat early ticket preflight and owner fallback under normal browser use,
  including refresh across a transient RPC disagreement. Keep an operator on
  hand for the first user wallet smoke.
- Independently audit the deployed binary and on-chain economics, especially
  referral liability, rent recovery, and automatic settlement under failures.
- Put the engine, archival ingestion, backup cadence, and permissionless
  settlement crank under supervised, redundant operations with alerts.
- Define and fund a reviewed referral campaign and policy, establish off-host
  journal/key custody, then separately authorize paid routing.
- Complete governance custody, mainnet security review, and legal review before
  real-value launch. The current deployment is for Devnet test SOL only.

The V2 IDL in `packages/idl` is retained for shared legacy vault and wallet
instructions. The V4 candidate IDL is separately served to the V4 browser
path; its hash is pinned in both engine and web configuration.

The [browser cashout audit](v4-browser-cashout-audit-2026-09-28.md) records the
round-653 failure, the post-trial changes, and the remaining release blockers.
