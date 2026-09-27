# PARABOLA token architecture decision

**Status, 26 September 2026:** design recommendation only. No PARA mint,
mainnet offer, redemption token, or holder distribution is authorized by this
document. See the [full economic design](mainnet-token-design.md) and the
[Instant Play V2 design](instant-play-v2.md) for the underlying account rules.

## Recommendation

Keep three user-facing balances economically separate as PARABOLA adds games:

| Balance | What it represents | SOL exit rule |
| --- | --- | --- |
| **Play Balance** | Player SOL held in a program-owned `PlayAccount`, less any amount committed to an unresolved bet | The owner withdraws available SOL at face value; this is a player liability, not house capital |
| **Bankroll shares** | Capital that absorbs the game's realized wins and losses, after the contract's fee rule | Redeem shares for **variable** SOL net asset value; principal and returns can fall |
| **Optional PARA** | A future token for specified, optional services across Crash, Dice, and Roulette, if those services have actual demand | No promised SOL redemption, bankroll claim, or dividends |

The current Crash bankroll uses Position account shares, not a transferable
SPL vault token. A later multi-game app can share wallet identity, profiles,
fairness tooling, and treasury reporting while each game initially has its own
audited exposure limit and bankroll. Do not silently make a new game draw from
the Crash vault. A common bankroll would require a new audited global risk
controller. Player balances and unresolved player payouts stay outside the
protocol's spendable treasury in either design.

## Why a Pump launch does not create a 1:1 SOL receipt

Pump's [bonding curve](https://pump.fun/docs/bonding-curve) quotes buys and
sells at a price that changes with reserves and trade size, and graduates to a
PumpSwap pool. That is market liquidity, **not** a standing contractual right
to burn one token for one SOL. A normal [Solana token
mint](https://solana.com/docs/tokens/basics) provides mint, transfer, and burn
mechanics; it does not by itself reserve SOL or implement redemption.

The liability is simple: `required redemption reserve = outstanding receipt
tokens × 1 SOL`. If 100 tokens promise 1 SOL each, 100 SOL must remain
available for their redemption. If the same 100 SOL also backs casino wagers
and loses 10 SOL, only 90 SOL remains for a 100 SOL promise. A platform
treasury or insurer would have to contribute the missing 10 SOL under an
explicit, enforceable rule. Calling the token a staking token does not fund
that gap.

There are two different ways to handle later earnings:

- **Accumulate in redemption value:** 100 shares backed by 110 SOL would have
  a 1.1 SOL share price. That is variable-NAV bankroll equity, not fixed 1:1
  redemption; it may fall after player wins.
- **Keep 1:1 principal and distribute profit separately:** keep the full
  100 SOL receipt reserve untouched and pay any dividend from *additional,
  realized, unencumbered* SOL. This needs a second funded distribution
  liability, a claim/snapshot rule, insolvency and loss rules, and financial
  and gambling regulatory analysis. It is not a property of a Pump coin.

Pump's current [Terms §21(t)](https://pump.fun/docs/terms-and-conditions)
prohibit use of its platform, services, or digital assets with capital raises,
pooled investment, profit sharing, revenue participation, or investment
interests. Accordingly, **do not use Pump for a bankroll, dividend, or
treasury-financing instrument**. A future service-only PARA would still need
its venue terms and offering reviewed at launch time. Pump's own [PUMP token
page](https://pump.fun/pump-token) describes market buybacks while expressly
disclaiming a holder right to revenues or distributions; it is not a model for
a guaranteed PARABOLA dividend.

## Viable paths

| Path | Role | Funding rule | Recommendation |
| --- | --- | --- | --- |
| **No platform token** | SOL payments, wallet identity, optional off-chain/service entitlements | Realized collected protocol fees fund operations | **Default now.** Prove game demand and cost coverage first. |
| **Risk-bearing LP receipt** | Transferable representation of bankroll shares, if transferability is useful | Explicit vault assets less senior liabilities; redeem at variable NAV | Possible only after vault, transfer, exit, and loss accounting audit. Never describe as a 1:1 SOL token. |
| **Fully backed SOL receipt** | Transferable form of an otherwise withdrawable Play Balance | One segregated SOL per outstanding receipt plus separate rent/fee handling | Technically possible with an audited mint/burn escrow, but adds complexity and no platform revenue. A wager would have to burn or lock the receipt and explicitly move its SOL to a wager liability. |
| **Optional PARA service token** | Optional cross-game cosmetics, replay exports, or research tools with no cashout advantage | Purchases fund a disclosed service treasury; token supply and unlocks are public | Reconsider only after the services are live and users demonstrably want them. No house profit claim. |

For any token, publish its exact mint, authorities, supply, allocation,
vesting, custody, and service or redemption contract. Mint authority and
account controls matter because [Solana mints have configurable
authorities](https://solana.com/docs/tokens/basics/create-mint). Neither a
token sale nor a buyback should be counted as recurring income from the games.

## Cash and referral boundaries

After each game settles, reconcile player payouts, bankroll P&L, bond changes,
and any disclosed protocol fee. The operating treasury may receive **collected
protocol fees**, settled service-sale proceeds, and separately contributed
operator capital under a published policy. Budget
infrastructure, audits, reserves, and promotions from that treasury; never
spend Play Balance SOL, unresolved player stakes, bankroll NAV, or the
settlement bond on operating costs. Publish these accounts separately.

The referral pilot now measures verified, finalized settled wagers after a
signed invite binding. Deposits, cancellations, and refunds cannot earn an
award; a refundable Play Balance transfer is not real wagering activity.
Any future monetary campaign must be capped by a separately funded promotion
budget and explicit terms, with anti-abuse review. Reported volume is not an
earnings balance, and the current Devnet reward campaign is disabled. See the
[referral campaign](referral-campaign-v2.md). PARA is unnecessary for
referrals, and any bonus must leave game odds and cashout priority unchanged.

## Mainnet decision gates

1. Finish independent contract, fairness, solvency, access-control, and
   operational audits. Show reconciled player liabilities, each bankroll's
   NAV and exposures, and actual **collected** protocol fees through losses as
   well as wins.
2. Validate the second game's separate payout and bankroll accounting before
   considering shared liquidity. Publish emergency, upgrade, and exit rules.
3. Test optional services without a token; decide whether a token is useful
   after observing real service use and an operating budget supported by
   collected fees.
4. Before any token offer or dividend design, obtain jurisdiction-specific
   gambling, financial-instrument, promotion, tax, and consumer-protection
   review. Review the exact launch venue's current terms. Do not infer a legal
   classification from names such as “utility” or “staking.”
5. If a token remains justified, audit its mint, custody, distribution,
   redemption or purchase program, and incident path on Devnet before a
   separately approved Mainnet launch.

No fixed return or bankroll profit is promised by the game's mathematical
house edge. Realized P&L, LP share value, and fee collections can diverge
materially over short periods.
