# Mixed V2/V4 position discovery (source only)

`apps/web/src/lib/mixed-position-snapshot.ts` is a read-only migration adapter.
It derives the V2 `Bet` and `PlayBet` PDAs and the separate V4 `BetV4` and
`PlayBetV4` PDAs for supplied rounds and wallet nonces. It reads every target
and its Round in one **finalized** `getMultipleAccounts` response, bounded to
the site's 20-account RPC limit. Each present position retains its account
generation and funding kind, request/payout state, and a verified settlement
status. An account with a wrong owner, discriminator, size, PDA bump, wallet,
round, nonce, or impossible payout fails the entire snapshot. Missing candidate
accounts are listed separately. A stale or truncated response is an error.

Wallet bet PDAs include a nonce, so the owner and round alone cannot enumerate
them. The current same-origin proxy permits bounded V2 owner scans at 122 and
186 bytes, but it does not permit 234-byte `BetV4` or 298-byte `PlayBetV4`
scans. The adapter therefore accepts explicit wallet nonce candidates from a
future audited index; `null` lists record unknown coverage. Even when lists
are supplied, the result is marked `candidate-only-needs-audited-index` and
`mayHaveUndiscoveredPositions: true`. A caller must not render “No open bets”
from this result alone. Missing PDAs can mean a never-created position or an
already-closed account; they are not proof that no wager occurred.

Before wiring the migration UI, add durable complete nonce and round coverage,
versioned ProgramData/IDL release gates, a bounded scan or archival recovery
path, and UI actions routed by the **exact** Bet account generation. Preserve
V2 settlement and recovery until every existing V2 position is terminal. The
adapter does not create V4 wagers, settle bets, or change the live V2 page.
