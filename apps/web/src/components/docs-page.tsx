import Link from "next/link";
import { ArrowRight, ArrowUpRight } from "lucide-react";
import { PrototypeNotice, SiteFooter, SiteHeader } from "./site-chrome";
import styles from "../app/docs/docs.module.css";

const sections = [
  { id: "crash", label: "Playing Crash" },
  { id: "bankroll", label: "Bankroll shares" },
  { id: "verify", label: "Verifying results" },
  { id: "invites", label: "Invites" },
  { id: "faq", label: "FAQ" },
] as const;

function SectionHeading({ id, number, title, detail }: { id: string; number: string; title: string; detail: string }) {
  return <div className={styles.sectionHeading}><span aria-hidden="true">{number}</span><div><h2 id={id}>{title}</h2><p>{detail}</p></div></div>;
}

function TextLink({ href, children }: { href: string; children: React.ReactNode }) {
  return <Link className={styles.textLink} href={href}>{children}<ArrowUpRight size={15} aria-hidden="true" /></Link>;
}

export function DocsPage() {
  return <div className="site-frame">
    <SiteHeader />
    <main id="main-content" tabIndex={-1} className={`content ${styles.main}`}>
      <PrototypeNotice />
      <div className={styles.hero}>
        <div><span className={styles.kicker}>THE GUIDE</span><h1>How it works.</h1><p>Crash, bankroll shares, proofs, and invites in one place.</p></div>
        <Link className={styles.heroAction} href="/game">Open Crash <ArrowRight size={17} aria-hidden="true" /></Link>
      </div>

      <div className={styles.layout}>
        <nav className={styles.toc} aria-label="Guide sections"><span>ON THIS PAGE</span>{sections.map((section) => <a key={section.id} href={`#${section.id}`}>{section.label}</a>)}</nav>
        <div className={styles.articles}>
          <section className={styles.section} id="crash" aria-labelledby="crash-heading" tabIndex={-1}>
            <SectionHeading id="crash-heading" number="01" title="Playing Crash" detail="The outcome stays sealed while cashout requests are open." />
            <ol className={styles.steps}>
              <li><span aria-hidden="true">01</span><div><h3>Fund and enable Play Balance</h3><p>Connect a wallet, add test SOL, and approve a temporary session with a per-bet limit, total spend limit, and expiry. The key cannot withdraw SOL and stays in this tab when you visit another site page. Reloading, closing the tab, disconnecting, or changing wallet or network clears it and requires another approval.</p></div></li>
              <li><span aria-hidden="true">02</span><div><h3>Bet before the start slot</h3><p>Choose an amount and cashout cap, then click Place bet while betting is open. If that round’s safe click window has passed, Bet next round queues one attempt for the exact following round in this tab. You can cancel it; it expires after five minutes and never repeats. Leaving Crash cancels the queue. The session signs without a wallet popup, but the wager counts only if it lands on-chain before the start slot.</p></div></li>
              <li><span aria-hidden="true">03</span><div><h3>Request cashout during the flight</h3><p>Return to Crash before your cashout cutoff; visiting another page does not request cashout for you. Click Cash out while your cap window is open. The button says whether it can use the popup-free session or needs a wallet approval. A sent session click is single-use; the wallet backup is shown separately while its result is uncertain. The program records the multiplier from the transaction’s inclusion slot, so the moving graph is not a locked quote.</p></div></li>
              <li><span aria-hidden="true">04</span><div><h3>Wait for reveal and settlement</h3><p>After the flight, the seed and the exact end-slot-plus-one Solana hash determine the crash point. A recorded request wins if its multiplier is at or below that point. The engine normally settles the bet into Play Balance without another signature; anyone can trigger settlement if it stalls.</p></div></li>
            </ol>
            <div className={styles.note}><strong>A cap also sets your deadline.</strong> Once the scheduled multiplier passes the cap you chose for that bet, the program cannot accept a cashout request. Ticket preparation, relay, and network delays use up eligible slots.</div>
            <div className={styles.paragraphs}>
              <p><strong>Devnet pilot:</strong> The live V4 path uses Play Balance for wallets without an existing on-chain invite binding. Referral rewards are off. A wallet with an existing binding may be unable to place a sponsored bet while that route is disabled. Wallet recovery manages existing wallet bets; new V4 bets use Play Balance.</p>
              <p>The owner wallet can withdraw available Play Balance SOL on-chain. This website needs a working deployment and RPC check to prepare that withdrawal; a service outage can temporarily block the website even though the on-chain withdrawal rule remains available. If the popup-free cashout path is unavailable during a flight, the owner wallet can request cashout with an approval while its slot window remains open.</p>
            </div>
            <TextLink href="/game">Play on Devnet</TextLink>
          </section>

          <section className={styles.section} id="bankroll" aria-labelledby="bankroll-heading" tabIndex={-1}>
            <SectionHeading id="bankroll-heading" number="02" title="Bankroll shares" detail="Stakers supply SOL that backs player payouts." />
            <div className={styles.paragraphs}>
              <p>A deposit mints shares in your on-chain Position account. Shares represent a proportional claim on the vault’s <strong>current net asset value</strong>, rather than a fixed amount of SOL. The share price rises with settled player losses after the protocol fee and falls when players win.</p>
              <p>The game has an approximately <strong>1% gross mathematical house edge</strong> under its stated randomness assumptions. That is a long-run expectation, not an interest rate or a promise that the vault will earn. The protocol fee is charged on losing stakes, not as a fixed deduction from your shares. Stakers can lose principal.</p>
              <p>Withdrawals redeem shares at the current vault value. They pause while any player bet remains unsettled. After the last bet settles or refunds, the contract requires a 50-slot gap before another round can open, giving stakers a chance to exit. Network congestion can still prevent a transaction from landing during that gap.</p>
            </div>
            <div className={styles.factGrid}><div><span>RETURN</span><strong>Variable share value</strong><p>No fixed APR or scheduled dividend.</p></div><div><span>LIQUIDITY</span><strong>Settlement first</strong><p>No unsettled bets; enough SOL to redeem.</p></div></div>
            <TextLink href="/vault">View the bankroll</TextLink>
          </section>

          <section className={styles.section} id="verify" aria-labelledby="verify-heading" tabIndex={-1}>
            <SectionHeading id="verify-heading" number="03" title="Verifying results" detail="Read the saved inputs and recalculate the outcome." />
            <div className={styles.paragraphs}>
              <p>The vault stores a seed commitment before bets. After cashouts close, the program captures the hash for one exact future Solana slot. The operator reveals the seed, and the program checks it against the commitment before calculating the crash point.</p>
              <p>The <Link href="/fairness">Verify page</Link> reads round and bet accounts from Solana RPC. For revealed rounds it recalculates the crash result and compares a settled bet’s recorded payout with the program rules. For cancelled rounds it reports the on-chain state without inventing a crash result; a retained Bet account can show the cancellation payout. Round links can be shared while the accounts remain on-chain.</p>
              <p><strong>What a matching proof means:</strong> the stored seed, slot hash, and result follow the published math. When you provide a retained Bet account, its payout is checked too. The browser checks current account values, not the full transaction history or the slot hash’s provenance. It does not prove unbiased entropy, prompt transaction inclusion, or timely reveal.</p>
            </div>
            <div className={styles.note}><strong>Sealed until reveal.</strong> A rising graph shows the scheduled cashout price. It cannot show an authoritative midflight crash result because the outcome needs postflight entropy.</div>
            <TextLink href="/fairness">Verify a round or bet</TextLink>
          </section>

          <section className={styles.section} id="invites" aria-labelledby="invites-heading" tabIndex={-1}>
            <SectionHeading id="invites-heading" number="04" title="Invites" detail="Share a link now; rewards require a separate verified campaign." />
            <div className={styles.paragraphs}>
              <p>Share <code>/?ref=joe</code> using your handle, or use your wallet address as the code. Opening the link saves the invite for seven days. The player chooses whether to link before betting; a visit alone does not bind a wallet.</p>
              <p><strong>V4 Devnet pilot:</strong> an invited wallet can make one transaction to lock its referrer on-chain. The referrer must be a funded SOL wallet, and the choice is permanent. The V4 Play Balance route is live for wallets without a binding; paid placement for bound wallets is disabled. A future funded campaign needs reviewed policy, binding, and relay checks before wagers can earn referral volume. Current standard wagers remain ineligible. Cancelled wagers, deposits, and LP stakes earn no referral volume.</p>
              <p>Existing bindings and awards are checked against finalized Solana accounts. You can still view them if the invite service is down. A new binding or handle claim needs that service to pass its deployment and signing checks.</p>
              <p>A prefunded SOL escrow would pay from finalized, nonrefunded wager volume. Each epoch pool is bounded by the volume rate, fees accrued on losing tagged wagers, and a fixed cap. An individual award is also bounded by fees generated by that referred player's losing wagers, a per-player cap, and a minimum. Anyone could finalize and deliver the on-chain amount to the saved referrer; only a finalized transfer counts as paid. The paid route still needs independent review, a funded campaign, and operational safeguards before it can open.</p>
              <p><strong>Rewards are disabled.</strong> There is no commission, token reward, or payout today. An invite or binding alone does not turn a standard wager into an eligible one. Invites do not change game odds or vault accounting. A real-value campaign needs abuse controls and a jurisdiction-specific gambling promotion review before it could be enabled.</p>
            </div>
            <TextLink href="/referrals">Manage your invite</TextLink>
          </section>

          <section className={styles.section} id="faq" aria-labelledby="faq-heading" tabIndex={-1}>
            <SectionHeading id="faq-heading" number="05" title="FAQ" detail="The details that matter when a round does not go as expected." />
            <div className={styles.faq}>
              <details><summary>What if I do not request cashout?</summary><p>After a valid reveal, that bet loses. A rising graph alone never records a cashout for you; the request must be signed and accepted on-chain during the eligible window.</p></details>
              <details><summary>What if the operator does not reveal?</summary><p>After the contract’s grace period, anyone can cancel the round. The operator’s reserved bond is forfeited for that round. Bets with recorded cashout requests receive their requested payout; other bets receive their stake back. Processing still needs transactions to reach Solana.</p></details>
              <details><summary>Why is a payout still pending after the result appears?</summary><p>Each bet needs a settlement transaction after reveal. The engine normally sends those transactions, and anyone can submit them. Network or RPC trouble can delay settlement without changing the result stored on-chain.</p></details>
              <details><summary>Does Play Balance remove the need for an on-chain cashout?</summary><p>No. Its temporary signer can send a cashout request without a wallet popup, but the transaction still must land during the eligible slot window. A click is not a recorded request. If the relay or tab key is unavailable, the owner wallet can submit the request instead.</p></details>
              <details><summary>Will Bet next round keep betting for me?</summary><p>No. It authorizes one attempt in the next named round at the displayed amount and cap. The queue ends after that attempt, after five minutes, or if you cancel, leave Crash or Play Balance, change the terms, or close the tab. Watch the on-chain position after it submits; an attempt is not a confirmed bet.</p></details>
              <details><summary>What does “Bet in progress” mean?</summary><p>The site is checking whether the sponsored transaction landed. A fresh read with no bet account does not prove that no wager was sent. Wait for the on-chain position or a conclusive sponsor and archive result before trying another bet.</p></details>
              <details><summary>Can I always withdraw my vault shares immediately?</summary><p>No. Withdrawals stop while bets are unsettled, and a withdrawal needs available SOL and on-chain inclusion. The required 50-slot gap after the final settlement is an exit opportunity, not a guaranteed execution time.</p></details>
              <details><summary>Is this ready for real SOL on Mainnet?</summary><p>No. This build is an unaudited Devnet prototype. The entropy model, program security, operator resilience, vault exits, and applicable launch requirements need independent review before a real-value deployment.</p></details>
            </div>
            <Link className={styles.technicalLink} href="/docs/fairness.md" target="_blank" rel="noreferrer">Read the technical fairness specification <ArrowUpRight size={15} aria-hidden="true" /></Link>
          </section>
        </div>
      </div>
    </main>
    <SiteFooter />
  </div>;
}
