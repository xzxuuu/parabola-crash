# Referral attribution pilot

The referral pilot binds a Solana player address to one referrer address. The invite code is the referrer's full base58 wallet address or an optional claimed handle, carried in `/?ref=<code>` (the link may be opened on any site page). The current **Devnet/localnet activity tracker** does not pay a commission, token, discount, or gambling bonus. It does not move funds or change the Crash program's payouts. With no funded reward campaign enabled, the engine returns `rewards.status = "not-enabled"` and `claimableLamports = "0"`.

## Wallet handles and code resolution

`GET /api/referrals/resolve?ref=<code>` returns `{wallet, handle, code}`. The code can be a complete canonical wallet address or a case-insensitive handle; an unknown handle returns `404`. The returned wallet address is the only referrer passed into the signed registration challenge. Existing wallet-address invite links keep resolving after a handle is claimed. `GET /api/referrals/handle?wallet=<address>` returns `{wallet, handle}` so a connected wallet can show its current public handle.

To claim a handle, request `GET /api/referrals/handle-challenge?wallet=<address>&handle=<desired>`, sign the returned exact UTF-8 `message` with that wallet, then send `{wallet, handle, nonce, signature}` to `POST /api/referrals/handle`. The message contains the origin, program, network, action `claim-handle`, canonical lowercase handle, random nonce, and five-minute expiry. The response is `{wallet, handle, status, invitePath}`. Signatures are one-use and scoped to that origin. A handle is 3–24 ASCII characters, starts with a letter, and then contains only lowercase letters, digits, and single interior hyphens. Input is normalized to lowercase; reserved product/support names cannot be claimed. The database enforces case-insensitive uniqueness and one handle per wallet. Claims are **permanent** in this pilot: there is no rename, release, transfer, or reassignment endpoint, so old links cannot be redirected to another wallet. A handle is a public alias, not an independently verified identity badge.

## Consent and attribution

A `ref` query on the landing page, game, or Invite page is captured as a **pending** invite in that browser for up to seven days. A new valid link replaces the previous pending code. The landing and game pages show the saved code and a Remove/Play without invite action. Opening a URL alone never binds a wallet or triggers a signature. The player reviews the invite separately on the Invite page. The Game page asks them to link or dismiss a pending invite before either Wallet or Play Balance betting; it does not combine a referral signature with a time-sensitive bet transaction. If binding fails or conflicts, the player can retry from Invite or explicitly remove the pending link and play.

1. The player opens an invite, connects a wallet, and requests a one-use challenge from `GET /api/referrals/challenge?wallet=<player>&action=register&referrer=<referrer>`.
2. The wallet signs the exact UTF-8 challenge message using `signMessage`. The message includes the web origin, deployed program, network, action, both addresses, a random 192-bit nonce, and a five-minute expiry. It says the signature does not move funds or authorize a wager.
3. `POST /api/referrals/register` verifies the Ed25519 signature against the player address and stores the first binding in SQLite. A repeated signature cannot be replayed. Rebinding to the same referrer with a fresh signature is idempotent; switching referrer returns `409`. Self-referral is rejected.
4. After a wallet bet transaction is **confirmed**, the browser submits its transaction signature to `POST /api/referrals/record-bet`. The engine fetches the transaction at confirmed commitment, verifies successful execution, the configured Crash program and vault, the player's transaction signature, the `place_bet` discriminator and argument layout, and the deterministic Bet PDA. Only bets from a slot **strictly later** than the binding slot count. `(signature, instruction_index)` is unique, so retrying a report cannot double count.

`POST /api/referrals/record-bet` accepts a public transaction signature without a second wallet signature because the transaction itself is the proof. Any party may retry a missed report. The endpoint never accepts a claimed amount, player, or referrer from the caller. Its response is `{signature, verifiedInstructions, attributed, alreadyRecorded}`. A transaction that confirms in the same slot as binding is excluded because this schema cannot establish ordering inside that slot.

The wallet owner signs a separate one-use `action=dashboard` challenge before `POST /api/referrals/dashboard` returns account-linked aggregates. The dashboard exposes `handle`, `referralCode`, `invitePath`, `referredWallets`, `activeReferredWallets`, `attributedBetCount`, `attributedStakeLamports`, `binding`, `proofCoverage`, and the disabled rewards object. `referralCode` and `invitePath` prefer the handle when present, otherwise the wallet address. These submitted bet proofs are **reported** activity, not a complete settled-volume ledger or an entitlement. The API uses no browser cookie or bearer token.

## Coverage and launch boundary

`proofCoverage = "submitted-transactions-only"` is intentional. A browser may close after a bet confirms but before it reports the signature; this can make activity totals incomplete. Manual resubmission of the signature repairs that receipt. A production system needs a durable on-chain transaction/event indexer with a checkpoint and historical replay, reconciled against program events and account data. Bet accounts can later be closed for rent, so scanning current Bet accounts alone cannot provide complete historical attribution. Do not display these counts as full lifetime revenue or as an owed reward.

Self-referral is blocked at the wallet-address level. One person can still control multiple wallets; attribution alone does not stop Sybil behavior, wash betting, or fake traffic. A payable design therefore starts from finalized, successfully **settled wagers** after on-chain binding. Deposits, cancelled rounds, and refunded wagers contribute zero eligible volume; a deposit can be withdrawn and moved to another wallet without any game risk. Both winning and losing settled wagers count as volume, while volume by itself is not house earnings. Before enabling a campaign, define anti-abuse controls, privacy retention, jurisdiction rules, and full terms. The earlier [V3 campaign design](referral-campaign-v2.md) remains an unlaunched pilot design; the current source-only V4 rules are linked below.

The feature is disabled unless `ENGINE_REFERRALS_ENABLED=1`. Startup reads the RPC genesis hash: canonical Devnet is accepted by default; a distinct localnet genesis requires a loopback endpoint and `ENGINE_REFERRALS_ALLOW_LOCALNET=1`. Known Mainnet and Testnet genesis hashes are rejected even behind a loopback proxy. `GET /api/referrals/status` reports whether the pilot is enabled and, when enabled, the network, program ID, vault address, and `rewardsEnabled: false`. Keep it disabled on public/mainnet deployments until gambling advertising/affiliate rules and consumer terms have been reviewed. The [Dutch gambling authority's online casino guidance](https://kansspelautoriteit.nl/online-kansspel-aanbieden/) is one relevant launch gate; applicable requirements depend on where the product is offered.

The challenge endpoints and mutations accept only configured browser origins, cap JSON bodies at 2 KiB, and apply a per-IP rate limit. In a public deployment, enforce TLS and additional edge rate limits. The single-host SQLite engine database stores bindings, handles, and submitted proof receipts alongside the seed chain; back it up consistently. Losing that database loses pilot referral history and handle ownership.

## Source-only V4 payable path

The new source has a **different** binding for monetary eligibility: the
player signs one `bind_referrer` transaction to create an immutable
`ReferralBinding` PDA. A finalized placement slot strictly after that
account's saved slot may count once the wager has settled successfully. The
off-chain message above remains an activity-tracking consent; it cannot be
backdated into a payable reward. The Invite page checks a pinned deployment
capability before offering the on-chain action. Current Devnet lacks this
instruction, so that action and all reward offers remain disabled.

The V4 source has separate tagged, settled direct-SOL and Play Balance wager
accounts and instructions. Both routes use the same owner-volume and epoch
accounting, but neither route is wired to the live Devnet browser or relay.
The browser must offer an explicit standard-versus-eligible wager choice only
after it verifies the reviewed ProgramData binary, matching IDL, active funded
campaign, finalized owner binding, and the exact executable route for that
payment method. An engine `rewardsEnabled` flag alone must never advertise
V2 wagers as eligible or silently substitute a standard wager after a V4
failure. Until those checks are implemented, both game tabs state that their
current bets are standard wagers with no referral payout.

V4 computes a pool bounded by settled volume, fees accrued on that cohort's losing wagers,
the epoch cap, and prefunded escrow reserves. Each player's on-chain award is
also capped by fees from that player's losing wagers. Anyone can finalize and
deliver a positive award to the immutable referrer. Accrued fees are a cap,
not proof that the same lamports were swept into the escrow: the promotion
funder deposits separately. The source path is tested on localnet but is not
an active Devnet payout or a Mainnet offering. The source Play Balance path
still needs browser and relayer routing, archived replay, operational readiness,
and independent review. See the [V4 cohort and closeout rules](referral-v4-closeout-design.md),
[award formula](referral-v4-awards-design.md), and
[terminal replay limits](referral-v4-terminal-replay.md).
