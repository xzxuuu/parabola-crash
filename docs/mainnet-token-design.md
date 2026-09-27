# PARABOLA platform token and bankroll design

**Status (26 September 2026):** proposed architecture, not a token launch or
public offering. The existing Devnet program is an unaudited prototype. This
document separates what the current contract does from a future product plan.

## Decision

PARABOLA should be a multi-game product with **SOL as the wager, payout,
bankroll, and operating accounting unit**. A possible PARA token is a separate
service token for useful, optional features shared by Crash, Dice, and
Roulette. It has no claim on casino profits, SOL reserves, treasury assets, or
redemption at a fixed price. Do not use token issuance to subsidize a business
whose actual SOL fee income does not cover its costs.

| Balance or instrument | Holder's right | Source of value or cost | Redemption |
| --- | --- | --- | --- |
| Player wager | Game-specific contractual payout or refund under the game program | Player SOL, held as a liability until settlement | According to the game rules |
| Bankroll share | Proportional claim on the relevant vault's available staker NAV | Settled game profit and loss after the disclosed fee | Burn shares for available SOL at **current variable NAV** |
| Protocol treasury | Operating funds owned by the operator or its governed entity | Collected and separately accounted protocol fees | No token-holder claim |
| Optional PARA token | Access to specified non-wagering platform services | Demand for those services, if any | No SOL redemption or yield |
| Optional referral record | Wallet-linked attribution and eligible promotion state | A promotion budget, only where allowed | No automatic ownership or profit right |

The current Crash contract records LP shares in a non-transferable Position
account; it has **not** minted an SPL vault token. Its NAV is vault lamports
minus rent, unsettled player stakes, accrued fees, and operator bond.
Deposits receive shares at predeposit NAV and withdrawals burn them at
prewithdrawal NAV. The share price can fall. It should be displayed as NAV
change over an identified period, never as a fixed interest or dividend rate.

### Why 1 PARA = 1 SOL plus bankroll earnings fails

Suppose a receipt has 100 SOL backing 100 redeemable tokens, while that same
100 SOL backs player wins. A 10 SOL game loss leaves 90 SOL for 100 tokens.
The 1:1 promise now requires a distinct 10 SOL recapitalization. A 1:1 SOL
receipt can be built only with segregated, fully reserved backing and an
enforceable burn-for-SOL invariant; those reserves cannot simultaneously
absorb casino losses. The risk-bearing LP claim instead redeems at variable
NAV. Solana's [token mint and burn primitives](https://solana.com/docs/tokens/basics)
do not create the needed reserve or solvency rule by themselves.

## Multi-game cash-flow boundary

1. Each game accepts a SOL stake and records all maximum payout liabilities
   **on chain** before accepting more exposure. The LP vault holds risk
   capital; it cannot be used as a free treasury wallet.
2. Settlement releases that game's liabilities and attributes the realized
   player result to its LP shares. The game may accrue its disclosed protocol
   fee only according to its audited settlement rule.
3. A collector transfers **only accrued protocol fees** to a dedicated SOL
   treasury address. The accounting service publishes accrued, collected, and
   spent amounts separately. Pending stakes, LP NAV, and operator bond are
   excluded from available treasury cash.
4. Treasury policy budgets collected SOL for operator transaction fees,
   servers, audits, legal/compliance work, an incident reserve, and product
   development. Publish authority controls and spending reports. A reserve
   intended to guarantee LP losses would need an explicit funded and
   enforceable rule; this proposal makes no such guarantee.

The deployed Crash program currently accrues at most **50 basis points of a
losing stake** to its configured fee recipient and nothing on a winning bet.
The roughly 1% idealized gross game edge is an expectation, not a guaranteed
realized cash flow. Neither figure should be copied to Dice or Roulette
without deriving and disclosing each game's payout table, house edge, caps,
and fee rule. See the [program accounting](../programs/crash_bankroll/README.md).

The operating break-even calculation should use **collected SOL fees**, not
handle, LP profit, or token market capitalization. For the present
loss-only fee rule, an illustrative 25-basis-point setting accrues
0.0025 SOL per 1 SOL of losing stakes. Covering 10 SOL of monthly costs would
therefore require 4,000 SOL of *losing stakes* in that month, before
collection friction, taxes, or reserves. This is an example of the formula,
not a volume forecast or a target for inducing more play.

For the first additional game, prefer a **separate audited game vault** so LPs
can choose game-specific risk and a bug in one game does not immediately drain
the other. The brand, wallet identity, PARA service catalog, and treasury
reporting can be shared. A later common bankroll requires a new audited vault
router with authorized game adapters, global maximum payout reservations,
per-game limits, settlement ordering, LP exit rules, and insolvency behavior.
Simply making a new game call the Crash vault would not provide those
invariants.

## PARA service token: proposed functional specification

**Launch decision:** defer the mint until at least two games and a real
non-gambling service catalog operate in production. If that demand is real,
use a standard Solana SPL mint with a published fixed supply, allocation,
unlock schedule, mint/freeze authority policy, multisignature treasury, and
audited purchase flow. Supply numbers and allocations are deliberately
uncommitted until the services, entity, and offering review are complete.
The audited issue transaction should mint the disclosed cap, place restricted
allocations in transparent vesting custody, and revoke further mint authority
if a fixed supply is promised. There is no need for an interest-bearing or
transfer-tax extension.

The first service catalog should contain items that work across games:

| Service | What the user receives | Suggested payment/record |
| --- | --- | --- |
| Visual packs | Optional graph skins, replay effects, profile styles | One-time PARA purchase with wallet-bound entitlement |
| Replay exports | Higher-resolution rendering or custom shareable layouts | PARA purchase per export or time-limited pass |
| Research tools | Historical filtering and data exports for completed rounds, with no private outcome data or gameplay advantage | PARA pass with explicit expiry |
| Product polls | Advisory votes on visual themes or public feature priorities | Balance or identity-based participation; no control over casino funds |

Core gameplay, odds/rules, payout rights, risk disclosures, live quotes, and
complete fairness proofs must remain usable **without PARA**. A token must
never improve a player's probability, multiplier, bet inclusion priority, or
cashout inclusion. Do not market token holding as a way to earn from the house.

For an on-chain service purchase, an isolated ServiceCatalog program can
verify mint, SKU, price, destination associated token account, and wallet
signature; perform a checked token transfer to the service treasury; and
write a unique purchase receipt keyed by buyer, SKU, and nonce. The frontend
and indexer grant a wallet-bound entitlement only after the transaction
reaches the selected finality threshold.
Receipts prevent replay and make purchases auditable. Publishing a price in
PARA before confirmation avoids ambiguous off-chain conversions. Keeping this
program separate from game vaults prevents token shop changes from modifying
bet or redemption logic. A refund policy is needed before accepting purchases.

Spent PARA goes to a disclosed service treasury. Recycling or burning those
tokens changes supply but **does not create SOL** to pay operators. Token
market price, secondary trading, and speculative token sales must not be
counted as stable operating revenue. An automatic protocol-fee buyback or
holder payout would reintroduce a revenue-right narrative and is outside
this design. If there is no useful service people choose to buy, skip the
token.

## Referrals and rewards boundary

A wallet-linked referral system can be built independently of PARA. Attribute
referrals using signed wallet consent and a single immutable referrer per
wallet, with self-referral and linked-wallet abuse controls. A referral code
should never change game odds or vault accounting. The current Devnet invite
pilot tracks browser-submitted wager proofs; that count is incomplete and is
not a settled-volume reward ledger. A proposed monetary campaign would use
finalized settled wager volume and exclude refunds. Rewards remain disabled.
Any bounded monetary campaign would require a separate funded promotion
budget, verified settlement history, anti-abuse controls, and published terms.
Do not promise PARA emissions, loss rebates, escalating play tiers, or a
perpetual percentage of a referred player's losses. Volume can still be
manipulated through linked wallets and wash betting, so it is not sufficient
proof of a genuine new player.

The proposed payout path is described in [referral payout operations](referral-payout-operations.md).

Promotions need their own jurisdiction and responsible-gambling review before
they are enabled for real-money play. The Dutch gambling regulator explicitly
treats loyalty programs as bonuses/advertising, disallows loss cashback, and
warns that rewards linked to play can drive continued play in high-risk games:
[KSA bonus requirements](https://kansspelautoriteit.nl/eisen-bonussen).
Its [online gambling permit guidance](https://kansspelautoriteit.nl/online-kansspel-aanbieden)
also applies to casino games offered into the Netherlands. These sources are
jurisdiction-specific; they are a reason to design configurable eligibility
and a promotion kill switch, not an assertion that every market has identical
rules.

## Venue and classification

Do **not** launch a bankroll, dividend, 1:1 SOL, or treasury-funding token on
Pump.fun. Its current [Terms §21(t)](https://pump.fun/docs/terms-and-conditions)
prohibit its platform, services, or digital assets from use with capital
raises, pooled investment schemes, profit sharing, revenue participation, or
business investment interests. Its [bonding curve](https://pump.fun/docs/bonding-curve)
sets a floating trade price rather than enforcing a redeemable SOL peg, and
[creator fees](https://pump.fun/docs/fees) depend on trading activity. A
future pure service token would still need venue-specific terms review; this
proposal does not choose a launch venue.

An LP or revenue-right token requires its own financial-instrument analysis.
[ESMA's classification guidelines](https://www.esma.europa.eu/sites/default/files/2024-12/ESMA75453128700-1323_Final_Report_Guidelines_on_the_conditions_and_criteria_for_the_qualification_of_CAs_as_FIs.pdf)
describe pooling capital to generate returns and give a proportional
redemption example that may be a collective-investment unit. Labeling a
profit claim "utility" would not change its rights. Conversely, limiting
PARA to services is a design goal, **not** a legal classification conclusion.
The Dutch [AFM white-paper guidance](https://www.afm.nl/en/sector/cryptopartijen/toezicht/white-papers)
describes applicable MiCAR white-paper notification and marketing obligations
for crypto-assets other than asset-referenced and e-money tokens. Obtain
jurisdiction-specific gambling, token, promotion, tax, AML, and consumer
protection review before an offer or listing.

## Implementation sequence

1. **Crash and treasury accounting:** finish the vault audit; publish verified
   per-round stakes, payouts, accrued/collected fees, bond transfers, LP NAV,
   authorities, and treasury spending. Do not present expected edge as earned
   yield.
2. **Platform foundations:** create a wallet identity/consent layer and
   game-independent event schema. Add referrals in disabled or non-monetary
   mode while eligibility, abuse, and promotion rules are reviewed. Build
   visual packs and replay export entitlements without a token first.
3. **Second game:** audit Dice or Roulette with its own exposure limits and
   vault, while reusing public account, fairness, and treasury dashboards.
   Measure actual cost recovery from collected SOL fees.
4. **Token decision gate:** confirm that paid service use exists, document
   supply/allocation/vesting and authority custody, commission independent
   token-contract and economic review, complete offering and marketing
   classification, then test the purchase program and UI on Devnet.
5. **If approved for mainnet:** mint only under the reviewed issuance plan,
   publish mint and authority addresses, source and audit reports, token
   terms, treasury reports, and an incident process. Keep all game contracts
   redeeming in SOL and unaffected by PARA supply or price.

No mainnet token or 1:1 receipt is created by this design note.
