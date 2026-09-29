# V4 read scopes and original-hash evidence — 30 September 2026

Internal continuation from `main` at `de0044a`, after the
[preparation and session fixes](v4-preparation-check-2026-09-30.md).
The user chose code and read-only checks instead of another supervised trial.
The engine remained stopped. No wallet approval, wager, cashout, deposit,
withdrawal, binding, or award claim occurred. This remains an **unaudited
Devnet test-SOL pilot**. Paid referral routing and awards are disabled; a link
or deposit earns no reward.

## Original-hash evidence review

A Solana transaction signs its recent blockhash. `getLatestBlockhash` returns
the latest hash with its `lastValidBlockHeight`, whereas `isBlockhashValid`
returns a validity boolean and a bank context. Checking an older candidate's
validity does not obtain its original expiry. A browser-supplied expiry also
cannot authenticate that field within the sponsor's two-provider trust model.
See the official [getLatestBlockhash contract](https://solana.com/docs/rpc/http/getlatestblockhash)
and [isBlockhashValid contract](https://solana.com/docs/rpc/http/isblockhashvalid).

The current unbound placement and cashout paths use newer latest-hash expiry
heights as a conservative upper bound for journal absence recovery. That
delays recovery; it does not prove the original candidate has twenty remaining
heights. This is still an admission-evidence limitation. The older saved
expiry, signed bytes, and full post-expiry absence proof were not changed.

The reviewed next design is preparation evidence issued by the server before
candidate signing. Both configured independent canonical Devnet providers
would need to return the same hash and expiry at the selected commitment,
with valid contexts. The server would retain the immutable pair and give the
browser a reference. Admission would inspect the candidate's signed hash and
resolve server-owned evidence, ignoring caller-provided heights. Missing,
conflicting, cross-cluster, or lost evidence would reject before reservation.
The existing fresh tip, exact-hash validity, round/session/cap, and height
margin checks would continue to apply using that original recorded expiry.

This proposal is not implemented or enabled. It authenticates evidence only
within the existing RPC trust model, not a cryptographic consensus proof.
Strict pair agreement may reduce availability. Bounded issuance retries or
reuse of an already independently matched pair need separate tests and timing
review. A new reference must never renew an already signed transaction or
rewrite an ambiguous journal row. Existing recovery semantics need a separate
migration review before any new bound is persisted for recovery.

Required regressions include forged heights, matching hashes with conflicting
expiry, unknown evidence, restart loss, late floor/validity responses consuming
the margin, and preservation of existing journal bounds and exact-byte retry.
A current-latest-hash equality check alone would reject older candidates when
either provider advances; it should not be presented as a cashout reliability
improvement.

## Read-only feasibility sample

The existing synthetic probe now also counts matching hash/expiry pairs. It
adds no RPC request and authorizes no transaction. Six sequential samples
returned identical fresh processed hash/expiry pairs in **three of six**
cases. The independent tip and exact sampled-hash validity comparisons passed
all six. The synthetic read path's sample median was **4.785 s** and maximum
**6.750 s**. The probe uses the nearest-rank 0.5 quantile for its reported
median, selecting the lower middle observation for an even sample. These six
observations do not estimate future issuance success or
compare performance statistically with the earlier twelve-sample run.
They exclude signed intent, journal receipt, exact-message fee, browser work,
ticket delivery, and transaction inclusion. They do not close the real
Brave/Phantom cashout P0.

The read-only sponsor journal check again returned `quick_check = ok`, no
halt, and no pending placement, cashout, or close intent. The local encrypted
backup freshness/digest check passed within its existing two-hour bound at
an age of 3,728 seconds. This does not establish off-host custody.
Fresh paired finalized reads again matched the full deployed ProgramData pin
and vault bytes. The canonical vault decoder still reported inactive/unpaused,
active round 668, next round 669, no required seed rotation, zero unsettled
stakes, and zero reserved payout. These are point-in-time snapshots and must
be refreshed before any future round-opening run.

## Scope fixes and validation

The header previously retained an unscoped handle until wallet effect cleanup.
It now displays only an exact connected-wallet, adapter, network, and service
scope. Superseding reads abort older work and enforce the existing fetch/body
deadline. Canonical handle/null responses must match the requested owner.

Invite scopes its initial handle lookup, finalized binding, award totals, and
read errors. A successful local handle claim invalidates the initial lookup
and takes precedence over later null or unavailable results within that same
scope. Clipboard feedback is tied to the exact invite URL. Manual binding
reads reject stale responses; transaction and recovery rules remain intact.
No binding, claim, campaign, or award capability was enabled.

Verify reacts to query/history navigation through `useSearchParams` inside an
explicit Suspense boundary. A changed query or connection immediately hides
the previous proof, error, and loading state and invalidates old requests.
Only the selected query mode starts an automatic read. Existing finalized
account, arithmetic, and portable-proof checks are unchanged.

The wallet-account hook scopes displayed balance, shares, unsettled stakes,
vault quotes and their errors, rent cache, and program initialization to the connected
owner, adapter, Anchor wallet association, connection/endpoint, and program.
Program-derived reads wait for initialization in that exact scope. An old
refresh callback cannot advance the new scope's generation; late responses
and queued state updates cannot overwrite new values. New transaction entry
also rechecks the live initialized scope. Existing pending submissions,
receipt watching, unknown-signature handling, and recovery bodies remain.
This does not establish authenticated browser coverage of those paths.
Historical recovered bets, settled receipts, and persisted submissions retain
their existing owner/program filters; this patch does not migrate every
recovery record to an RPC scope. Its new action check applies at entry, not as
a new guarantee for scope changes later inside an already-started action.

Bankroll distinguishes checked share accounts from unavailable game history
and an empty verified window from no lifetime activity. Malformed history
reason payloads fail normalization instead of entering the rendered status.
Guide and the leave guard received a focused review with no further concrete
change warranted. Retained Play memory and departure queue cancellation keep
their established behavior; authenticated history navigation is still open.

After source freeze, the complete web suite passed **262/262 tests**. Web
typecheck and the production build passed; all nine static pages generated.
The preceding engine timing changes passed engine typecheck and **510/510
engine tests** in the preparation record. This follow-up changes no engine
production code, contract, IDL, deployed binary, or dependency.

Read-only checks against the rebuilt production web server verified that
removing the Verify query clears round 668's proof and input, and browser Back
restores the selected round with `Math matches`. The disconnected Invite page
had equal viewport and document widths at 480 CSS pixels, showed the disabled
reward notice, disabled wallet actions, and the unavailable handle service's
retry control. Temporary browser sizing was reset and the QA tab was closed.
Authenticated wallet switching, retained-session history navigation, real
clipboard denial, and assistive-technology behavior remain unverified in the
browser. No financial action occurred.

All **206 source pins** and the immutable review bundle verifier passed.
Private-content checks and the staged private/runtime path guard passed for
**495 tracked paths**. These are internal engineering checks, not an external
security or economic audit. The production web server answered HTTP 200;
the engine health endpoint remained stopped. Any future engine run still
requires fresh chain, journal, backup, and user-intent checks.
