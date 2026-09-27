# V4 Play Balance cashout latency plan

The V4 contract fixes the payout multiplier from the **on-chain inclusion
slot**. A session delegate and fee sponsor must sign the same cashout message.
The user should click once; the browser should not ask Phantom to sign at
cashout time.

## Measured constraint

On 27 September 2026, one read-only sample using the configured, distinct
Devnet RPCs took about **8.2 seconds** to perform the quote's RPC phases in
sequence: genesis, finalized and processed account batches, blockhash, fee,
validity, tips, and finalized-floor evidence. It read the **current V2**
ProgramData and made no V4 wager or transaction. The result is a single sample,
not a latency SLA. The source-only cashout quote now overlaps independent
reads, but no live V4 latency measurement exists. A synchronous full quote
after a player's click cannot be the production interaction.

Two additional read-only samples on the current V2 deployment measured the
new click-time tip plus parallel account-batch shape at **1.65** and **1.91
seconds**. The V2 ProgramData was 700,149 bytes; the staged V4 candidate is
larger. These samples exclude signing, broadcast, UI travel time, and any
provider tail latency. They do not establish a V4 click-to-inclusion target.

## Intended click path

1. As soon as a PlayBetV4 placement is confirmed, the browser's authorized
   session key prepares and signs the exact cashout transaction in the
   background. The sponsor signature stays empty. The browser sends it to
   the trusted engine, which runs the strict inspector and dual-RPC quote.
2. The engine holds an in-memory, short-lived ticket for that exact message,
   owner, round, bet, sponsor, ProgramData/IDL pins, fee cap, blockhash expiry,
   and pre-signing finalized floor. Refresh the ticket before its blockhash
   becomes old. A quote is evidence for a **future** click, never permission
   to broadcast on its own.
3. On the click, the engine checks a fresh slot/height against the ticket's
   round end, session expiry, cashout cap, and blockhash expiry. It atomically
   reserves the fee in the **same** sponsor journal used by placement and
   close; every outstanding reservation counts against the wallet and
   campaign limits. The dedicated worker signs, persists exact bytes, and
   sends them once. An ambiguous response keeps those bytes and fee reserved.
4. The UI immediately shows a pending on-chain cashout request. It marks a
   win only after the transaction is included and the game settles. If the
   quote expired before signing, it reports that the click missed the window
   or uses a newer already prepared ticket; it never silently moves a click
   to a later round or a different wager.

The source-only ticket pool now holds at most 4,096 prepared positions, with
at most two 20-second tickets per position, and limits concurrent quote work
to 32. A refresh keeps the prior ticket until its own expiry or the next
refresh, so a click with the challenge already delivered to the browser can
still work while the new response is in transit. A valid click consumes all
challenges for that position. At click time the browser's authorized session
delegate signs a domain-separated message that binds the Devnet genesis,
program, finalized placement, round, PlayBet, owner, delegate, exact prepared
transaction digest, random nonce, and expiry. The engine verifies that Ed25519
signature, consumes the nonce and ticket once, then enters the sponsor worker.
This local signature needs no Phantom prompt. A click by someone who merely
knows the bet address cannot submit the cached cashout. A server restart
invalidates the in-memory tickets and challenges; the browser must prepare a
new ticket. The browser helper refuses a challenge that differs from its
verified position or prepared transaction digest.

The full quote and finalized floor can be refreshed in the background. The
click path may accept a bounded fee-loss risk from a recently changed bet or
revoked session because the on-chain program still enforces eligibility and
the sponsor journal limits that expense. It must never infer a payout from
the local click timestamp. Before enabling this path, test a user click near
the cap, quote renewal while the round advances, sponsor restart, dropped
broadcast, expired blockhash, and two RPCs disagreeing.

## Current source boundary

The browser's source-only [V4 transaction builder](../apps/web/src/lib/play-session.ts)
checks one RPC snapshot of the open Round and PlayBetV4, the verified session
grant, the projected cap, and a fresh blockhash before signing exactly one
cashout instruction with the in-memory delegate key. A cross-boundary test
passes those browser bytes through the engine's candidate-ABI inspector. The
browser snapshot alone cannot establish independent chain agreement; the
engine's dual-RPC quote is still required before a ticket exists.
The [snapshot reader](../apps/web/src/lib/v4-cashout-snapshot.ts) fetches
Round, PlayBetV4, and PlaySession in one processed RPC account batch and
rejects a lagging or regressed tip before passing the accounts to the builder.
The source-only [browser ticket controller](../apps/web/src/lib/v4-cashout-ticket-client.ts)
checks the V4 capability before preparing a ticket, refreshes in the
background, and accepts a challenge only when the in-memory delegate can
verify its exact round, bet, owner, program, and signed transaction digest.
The enabled capability now carries the program, genesis, sponsor, full
ProgramData hash, and IDL hash; the browser compares each against its reviewed
position, and the API constructor checks the program and genesis against the
engine deployment identity.
It conservatively ends local usability 18 seconds after offer start, before
the engine's 20-second ticket TTL. A clicked ticket cannot be reused after an
ambiguous response; the UI must read journal status and on-chain state.
Its browser HTTP transport uses only the four scoped V4 engine endpoints and
rejects insecure remote origins or unexpected response sizes/statuses.

The inspector, dual-RPC quote, short-lived
[single-use ticket](../apps/engine/src/referral-v4-cashout-ticket.ts),
[shared fee journal](../apps/engine/src/referral-v4-sponsor-ledger.ts),
[local signer](../apps/engine/src/referral-v4-sponsor-local-signer.ts), and
[two-RPC finalized receipt gate](../apps/engine/src/referral-v4-cashout-proof.ts)
exist only as source. A claimed ticket is certified in process before it can
reserve a fee; the local signer returns exact bytes only after journal
persistence. Placement, close, and cashout fees use the same campaign, daily,
wallet, and action limits. Restart with an unsigned or signed cashout halts
admission until reconciliation. Missing receipts after expiry do not release
the reservation. The [serial worker](../apps/engine/src/referral-v4-sponsor-serial-worker.ts)
prepares read-only tickets outside the sponsor signing queue, so a slow quote
cannot block another player's click. It keeps a click in one exclusive
queue entry through trusted tip and two-provider processed-bank sponsor,
Program, and full ProgramData reads, fee reservation, signing, and first
broadcast. A one-use process-local handle permits that first send only for
the exact bytes just durably journaled in the same worker action. A retry or
restart must use the full two-provider finalized receipt and deployment review
before rebroadcasting those same bytes. Ambiguous transport retains the fee
and bytes. The click balance and code certificate expires after two seconds;
a spent sponsor wallet or changed deployment cannot keep using an old quote.
After the account read, the worker rechecks the claimed ticket against the
later provider context slot. It conservatively bounds block-height growth by
elapsed slots and refuses fee reservation if the flight or blockhash window
has ended. The on-chain inclusion slot still decides success after broadcast.

The quote overlaps independent RPC reads, and the ticket rechecks a trusted
click-time slot/height against the curve, session, round, and blockhash limits.
Its 30-second lifetime begins at the paired RPC certification, so creating a
ticket later cannot revive an old snapshot.
The source-only [cashout absence path](referral-v4-cashout-recovery.md) now
retains the fee through a two-provider checked expiry scan and durably replays
the proof before releasing it. The browser controller has a scheduled refresh
but is not yet mounted in the game UI. A bounded, origin-scoped HTTP adapter is now in
source, but the live V2 engine does not inject the V4 gateway, so its V4
capability remains disabled. The adapter exposes read-only request status for
timeout recovery; a recorded cashout request is not a settled payout. The
source-only click path reads
full ProgramData from both RPCs in the same processed-bank batch as the
sponsor balance. Its latency has not been measured against live V4 RPCs, so a
tight flight window may still be missed. Independent review must assess the
processed-bank upgrade race and the one-use first-send boundary before any
live V4 route is enabled.
The live Devnet game and IDL remain V2. A V4 Devnet test should wait for those
pieces and the coordinated upgrade preflight.
