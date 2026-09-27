# V4 web route preflight (source only)

The web source now has a read-only V4 account preflight in
`apps/web/src/lib/referral-v4-route-preflight.ts`. It is deliberately not called
by the game or Invite pages. `referral-wager-mode.ts` still has no issuer for
its private `VerifiedWagerRoutes` brand, so both Wallet and Play Balance expose
only standard wagers. This preflight returns account evidence; it cannot turn
on paid referral messaging or send a transaction.

For a future reviewed deployment, the caller must provide independent pins
for the **full finalized ProgramData account**, the exact raw
deployment-specific IDL bytes, genesis hash, campaign ID hash, and policy
hash. The source ELF hash and an engine campaign status response cannot replace
the finalized ProgramData pin. The preflight checks the linked upgradeable
program and its ProgramData, the V4 placement ABI and account layouts, and
canonical vault, router, active escrow, current epoch, immutable binding,
funded System-wallet referrer, and owner-volume account. It checks the active
campaign phase, policy bounds, escrow conservation/solvency, the owner cohort
limit, and referral reserve headroom for the requested stake. The final account
read is a single finalized RPC snapshot with a monotonically increasing
context slot; a cohort rollover or identity change fails closed.

The result is a **point-in-time account snapshot**. It does not assert that an
open round exists, that a PlaySession is active, that the vault can cover a
particular max payout, or that the next transaction will land before the
betting deadline. It also does not prove the candidate IDL actually describes
the deployed executable; the independent release review must establish that
ELF/IDL correspondence. Activation still requires reviewed V4 wallet and Play
Balance transaction builders, exact-version engine and relay routing, durable
sponsor-rent accounting, cashout and settlement recovery, browser tests, and a
verified published deployment. The V2 served IDL and current V2 betting paths
stay in place until those gates pass.

The preflight reads the full ProgramData through the site's same-origin RPC
proxy. That proxy caps a response at 2 MiB. The current staged executable is
about 1.30 MiB before base64 encoding and fits, but a larger future deployment
may exceed the cap and make this check fail closed. Reassess the read path and
limit against the exact reviewed binary before enabling V4.
