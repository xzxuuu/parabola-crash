# PARABOLA transition handoff — 29 September 2026

This file is for a new Codex thread continuing development in
`/Users/m/Desktop/gptcrash`. The user asked for ongoing building, polishing,
auditing, and testing. It is a handoff, not evidence of production readiness.

Continuation on 29 September: read
[`docs/v4-development-check-2026-09-29.md`](docs/v4-development-check-2026-09-29.md)
for the subsequent receipt/ticket timing fix, scoped cross-route session,
accessibility changes, fresh chain/journal/backup evidence, and test results.
The original handoff snapshots below remain historical. Further cashout
recovery and browser-readiness work is recorded in
[`docs/v4-cashout-followup-2026-09-29.md`](docs/v4-cashout-followup-2026-09-29.md).
The real Phantom cashout gate is still open. Recheck the latest follow-up and
service state before assuming the local site or engine is running.
The preparation, wallet-scope, and read-only timing pass completed on 30
September is recorded in
[`docs/v4-preparation-check-2026-09-30.md`](docs/v4-preparation-check-2026-09-30.md).
The subsequent code/read-only continuation, including read-scope corrections
and the original-hash expiry evidence review, is recorded in
[`docs/v4-read-scope-and-expiry-review-2026-09-30.md`](docs/v4-read-scope-and-expiry-review-2026-09-30.md).

## Homepage redesign — 30 September 2026

The initial homepage redesign was committed as `a1bb8c3`; the shorter liquid
parabola revision was committed as `6d3de97`. The latest animation and copy
revision started from clean `main` at `6d3de97`. The homepage still presents
**Crash and Bankroll** under “One protocol. Two ways in.” Card descriptions use
one direct imperative voice. Verify and Guide remain in the main navigation;
the repeated supporting links, risk sentence below the hero, and full footer
paragraph were removed. The footer's compact option is enabled only here.
The header's Devnet context, shared unaudited/test-SOL and proof/timing notice,
and saved invite's no-reward statement remain.

The decorative SVG follows a parabolic centerline with a slow 12-second drift
and flowing highlights. A keyboard-accessible pause/resume button stops all
three CSS animations at their current frames. Reduced motion disables the
animations and hides the moving highlights and control, leaving a static
ribbon. No animation depends on engine state. The advisory feed panel and
illustration caption were removed, along with Landing's `useEngine` hook.
The app's shared engine/session provider remains unchanged. Homepage styles
remain scoped to `apps/web/src/components/landing.module.css`. No sponsor,
protocol, or ambiguous-transaction recovery predicate changed.

Earlier checks passed **270/270 web tests** for the initial redesign and
**8/8 feed tests** for its simplification. This latest pass passed **7/7 scoped
header-handle tests**, web typecheck, and a final production build. Fresh
production-browser checks verified movement, keyboard pause at unchanged
frames, resume of all three layers, and reduced-motion fallback. Checks at
320, 390, and 1440 CSS pixels found no document or checked text-control
overflow. Mobile menu Escape returned focus to the control. Guide navigation
confirmed that the full footer remains on other pages. Desktop and mobile
screenshots were visually reviewed; temporary viewport/media overrides were
reset. Screen-reader use and 200% text-only resizing were not exercised.
Independent internal source review found no blocker. All 210 source pins and
the immutable bundle checks passed. This is internal engineering review, not
an audit.

The rebuilt local web server responded HTTP 200. The Devnet engine remained
stopped, and no wallet approval, wager, cashout, deposit, withdrawal, binding,
or award claim occurred. This homepage pass did not refresh chain, journal,
or backup snapshots; those checks and user intent must still be refreshed
before any round-opening run. The real Phantom cashout P0 remains open.

## Start here

- Private repository: `https://github.com/xzxuuu/parabola-crash.git`.
- Current branch at handoff: `main`, commit `2ec59bd` (`Guard active play during
  page navigation`). The working tree was clean before this file was added.
- Read `README.md`, this file, `docs/v4-browser-cashout-audit-2026-09-28.md`,
  `docs/v4-devnet-pilot-2026-09-28.md`, and
  `docs/v4-invite-readiness-2026-09-29.md` before changing the live path.
- Some older README and dated handoff passages still say V2 is the live Devnet
  program or V4 is source-only. Those passages are historical. Check the
  current program, environment, code, and finalized chain state before making
  operational claims. Do not blindly replay an old deployment instruction.
- At handoff, neither `http://localhost:3000/game` nor
  `http://localhost:8788/healthz` responded. Do not assume the site or engine
  is running. Starting the Devnet engine can open rounds and incur test-SOL
  rent/fees; inspect the current vault, journal, backup health, and user intent
  before doing so.

## Product and architecture

PARABOLA is an **unaudited Devnet test-SOL prototype**, not a Mainnet gambling
product. It has a sealed-outcome Solana Crash game, a shared SOL bankroll
vault, popup-free Play Balance sessions, on-chain fairness checks, and a
future V4 referral award design. Pages are `/` (landing), `/game`, `/vault`,
`/fairness`, `/referrals`, and `/docs`. The UI uses a restrained neon
violet/pink/cyan theme. The old `/referrals/legacy` page was removed at the
user's request; focus on V4.

| Area | Main code |
| --- | --- |
| Anchor program and SOL custody | `programs/crash_bankroll/src/lib.rs` |
| Round engine, sponsor, journal, REST/WebSocket | `apps/engine/src` |
| Next.js 15 web app | `apps/web/src/app`, `apps/web/src/components`, `apps/web/src/lib` |
| Integer math and outcome verification | `packages/fairness/src/index.ts` |
| Shared legacy IDL | `packages/idl/crash_bankroll.json` |
| Pinned V4 candidate and review bundle | `review-candidates/v4-devnet-2026-09-27` |
| Fairness specification | `docs/fairness.md` |

The player deposits into an on-chain PlayAccount and wallet-authorizes a
short-lived in-memory delegate with per-bet, cumulative, and expiry limits.
The delegate can place a wager and sign a cashout request without a Phantom
popup; it cannot withdraw. The sponsor checks the exact transaction against
two independent Devnet RPCs and pays fees. The on-chain **inclusion slot**
determines the cashout quote. The crash outcome is revealed only after the
flight using the committed seed and a future SlotHashes value. A successful
request is not a guaranteed win; after reveal the engine normally submits
permissionless settlement. The owner has an on-chain wallet-approved
cashout fallback, and anyone can trigger delayed settlement/refund.

The live Devnet program ID is
`9gVRGtjJ6kcP7d86Xy9ZdfCNqnKyz79PEANBmbqZogcB`. The reviewed V4
deployment was finalized at slot `505220354`; the pinned full ProgramData
SHA-256 is
`979cd44392d3e73d3fea446ddc4dada8ccc640005aa93356bfb44ff25dd61e3d`,
and V4 IDL SHA-256 is
`7d37f18b1626aafc20d11d93e2c410e740aa1766335a404342a6684e9c8e8eea`.
These pins are review inputs, not proof that a future RPC read still matches.
The default tracked localnet deployment key is intentionally insecure; never
use or fund it on a public network.

## Current pilot boundaries

- The V4 unbound Play Balance wager route is enabled in the local web config.
  Paid referral placement, campaign funding, and awards are **disabled**.
  A link, binding, deposit, or ordinary bet does not currently earn a bonus.
- Invite links use `/?ref=<handle-or-wallet>`. A visit saves a pending invite
  for seven days. Binding is an explicit, permanent wallet-approved on-chain
  action when its reviewed service capability is available. Existing V4
  bindings and award state can be read from finalized chain accounts even if
  the invite service is down. The award scheme is based on eligible settled
  wager volume, not deposits; read `docs/referral-v4-awards-design.md` and
  `docs/v4-invite-readiness-2026-09-29.md` before changing it.
- Vault shares gain or lose value with play. They are not 1:1 SOL balances or
  a fixed APR. Bankroll performance uses a bounded, contiguous verified round
  range and distinguishes incomplete/unavailable history from zero earnings.
- The proposed platform token is separate from SOL Play Balance and vault
  shares. `docs/mainnet-token-design.md` and `docs/token-architecture.md`
  discuss the tradeoffs. There is no platform token or pump.fun launch yet.
- No independent contract/binary audit, redundant settlement operations,
  off-host encrypted backup, regulatory review, or Mainnet approval exists.
  Never describe this as safe for real SOL.

## Last verified activity and open reliability issue

Read `docs/v4-browser-cashout-audit-2026-09-28.md` for the transaction-level
timeline. Round 635 proved a popup-free cashout and automatic winning payout
using a disposable Devnet wallet; round 639 proved the owner-wallet fallback.
Those controlled checks do **not** close the current Phantom browser issue.
The user's later Brave trials reached a funded 0.02 SOL Play Balance and a
0.01 SOL bet in round 653, but no cashout ticket became ready. Further
rounds exposed placement timing and ambiguous sponsor ingress paths; these
were fixed or made fail-closed in code. Rounds 664 and 665 contained no
journaled placement or canonical PlayBet, and the user's balance was still
0.0200 Devnet SOL on two finalized providers after round 665. The operator
engine was stopped, its daily opening cap was reached, the sponsor journal
was clear after checked absence recovery, and the local encrypted backup
cycle passed. **Do not treat these dated balances or health states as live
facts; recheck chain and local journal before any new pilot.**

The remaining P0 is a repeatable **real Brave/Phantom popup-free cashout**
with ticket ready early enough, an on-chain `requestedBps > 0`, and automatic
settlement, checked on two independent RPCs. Reproduce and diagnose ticket
quote timing and stage failures without logging private RPC credentials.
Measure candidate, independent quote, ticket offer, and inclusion p95/p99
under the intended providers before changing admission margins. A signed
ambiguous placement/cashout must not be retried with new bytes or marked
absent without the existing post-expiry dual-archival proof.

The user's Devnet Phantom wallet is user operated. Do not click Place bet,
Cash out, Fund, Withdraw, Lock invite, or Claim in their browser. If another
supervised trial is wanted, prepare the review, back up the journal, start a
bounded pilot only with renewed user consent, then ask the user to perform
the wallet and gambling clicks. A 0.01 SOL bet can lose. Ordinary read-only
checks and local tests can proceed without such a trial.

## Recent changes (newest first)

- `2ec59bd`: Active V4 play now opens Verify payout in another tab; the game
  warns on same-tab site links or unload while a placement, queue, or open bet
  might lose its in-tab signer/ticket. Guide copy states that leaving Crash or
  reloading requires reauthorization. The guard covers links and unloads,
  **not reliably browser back/forward gestures**. The signer still lives in
  the game component rather than a cross-route provider.
- `f8f8998`: Refunded rounds from Recent rounds now have a meaningful Verify
  result: cancelled RPC state, commitment, raw account export, and a path to
  bet-level cancellation payout checking. No nonexistent crash multiplier is
  claimed. Commitment copy has a manual fallback on clipboard denial.
- `e44a0e9`: Existing V4 invite binding reads no longer depend on the invite
  service. Binding/award action safeguards remain. A local-validator direct
  wager and award cycle passed.
- `f88bcf7`, `596abba`: Removed the legacy Invite page and simplified
  Bankroll, Verify, and Invite. Verify separates Round and Bet proof modes.
- Earlier fixes bounded V4 click timing, kept uncertain placements visible,
  added one-shot next-round queueing, improved ticket retry, and hardened
  two-provider sponsor journal and archival recovery. Consult the audit docs
  and actual tests before altering these fail-closed paths.

The last web run had **202 passing tests**, web typecheck, and an optimized
Next.js production build. A revealed Devnet round rendered in the browser;
the cancelled-round UI path has focused state tests but was not visually
checked against a live cancelled round because the engine was unavailable.
No new wager was placed in these last two UI passes. Build/test counts are
point-in-time evidence, not a substitute for rerunning after changes.

## Operations, secrets, and commands

- `apps/web/.env.local` and `target/devnet/**` include deployment settings,
  private RPC URLs, keypairs, seed-chain material, and sponsor journal files.
  They are ignored/restricted. Do not print secrets, paste private URLs into
  prompts or commits, or add a `NEXT_PUBLIC_` RPC credential. The web uses
  the same-origin `/api/solana-rpc` proxy.
- The paired independent Devnet RPCs and engine configuration are local.
  Check `scripts/start-devnet-engine.sh` and
  `docs/referral-v4-sponsor-backup.md` before starting/recovering an engine.
  Do not reset seed chains, journals, or an active vault to make a test pass.
- The encrypted V4 sponsor backup workflow is local and has passed restore,
  transcript replay, retention, and code-pin drills. Off-host destination and
  custody are still pending. Treat backup status files as local evidence,
  not as a guarantee of recovery after host loss.
- The local app may need `npm run dev:web` after checking the env. A previous
  production server became stale when `.next-build` was replaced under it;
  stop `next start` before rebuilding and restart after a successful build.
- Useful read-only checks: `git status --short`, `curl` of local `/healthz`
  and `/readyz` when the engine is running, the pinned deployment review, and
  two independent finalized account reads. Avoid reporting a single provider
  as independent corroboration.

```bash
npm run test -w @crash/web
npm run typecheck:web
npm run build:web
npm run test:fairness
npm run test:engine
npm run typecheck -w @crash/engine
cargo test -p crash_bankroll
# Heavier local-validator suites when the touched contract path warrants them:
npm run test:contract
npm run test:contract:v4-candidate
```

## Recommended next sequence

1. Confirm Git and service state, read the current audit notes, and perform a
   read-only Devnet/journal/backup check before any operational change.
2. Reproduce the V4 cashout ticket problem with deterministic/local or
   read-only stage probes. Preserve exact signed-intent recovery semantics;
   seek a focused fix with tests and latency evidence. Do not broaden RPC
   tolerance just to make a click appear successful.
3. Audit the cross-page session and navigation lifecycle. The new warning is
   a mitigation; back/forward history and a cross-route return still lose the
   in-memory signer. Consider an app-level, owner/network-scoped in-memory
   session controller only with explicit disposal, one-shot flow invariants,
   and tests, or keep the limitation clearly visible.
4. Continue UI accessibility and mobile review on Game, Bankroll, Verify,
   Invite, and Guide. Preserve the simple hierarchy and exact risk/proof
   wording. Check disconnected, loading, RPC failure, long address, keyboard,
   and narrow viewport states. Verify the cancelled-round page against a real
   retained cancelled account when one is available.
5. Plan supervised engine/settlement operation, archival monitoring, and
   encrypted off-host backup. Keep paid referrals off until game reliability,
   economics, funding, abuse controls, and independent audit gates pass.

Work autonomously on reversible local code and read-only checks. Explain
changes, tests, and remaining uncertainty. Commit and push reviewed work to
the existing private repository, preserving ignored secrets and user files.
Do not infer Mainnet or financial-action authorization from this handoff.
