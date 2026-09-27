# V4 sponsor dual-RPC quote (source only)

`apps/engine/src/referral-v4-dual-rpc-quote.ts` adds a read-only quote producer for
one delegate-signed, sponsor-unsigned legacy `place_referral_play_bet_v4`
transaction. It is not imported by the live V2 engine, and it has no sponsor
key, signing method, or broadcaster.

The caller supplies two separately configured RPC connections, the raw
transaction, and independently reviewed deployment, campaign policy, and round
witness pins. Both connections must expose their actual `rpcEndpoint`; the
existing Devnet audit policy requires HTTPS audit transport and distinct
hostnames. Operations must also ensure the hosts are actually independent
providers; two proxies aimed at one backend do not provide independent evidence.
Provider transport errors are returned as a generic denial so a private RPC
credential cannot leak through an exception string.
The reviewed IDL bytes are hashed and checked by the exact transaction
inspector. The module permits only the canonical Devnet genesis and configured
Devnet program ID.

The two RPCs must agree on the complete finalized ProgramData account and its
loader link. Each then returns all placement-relevant accounts in one processed
`getMultipleAccountsInfoAndContext` batch: program, ProgramData, vault, round,
Play Balance, session, router, escrow, epoch, binding, referrer, owner-volume,
PlayBetV4, and sponsor. Every account's owner, executable flag, lamports, and
raw bytes must agree, with account context slots at most two apart. The
decoder checks discriminators, exact sizes, bumps, canonical PDAs, immutable
identities, campaign policy, epoch/cohort budget, owner-volume headroom, Play
session authority and limits, bankroll risk and bond capacity, an open round,
and a not-yet-created PlayBetV4 account. It independently compares rent quotes
for all affected account sizes, plus both RPCs' `getFeeForMessage` response for
the **exact signed message**. The message blockhash must be both RPCs' current
blockhash, valid to both, and have at least twenty block heights of headroom.
The last tip read must still leave at least three slots before betting or
epoch closure. These defaults are deliberately strict; production latency
measurements may call for larger headroom, never less.

Before returning a quote, both RPCs also identify the most recent **produced**
block within a 32-slot window behind their common finalized tip. The worker
compares their `getBlocks` lists and the exact finalized `getBlock` header:
slot, blockhash, parent slot and hash, and block height. A skipped finalized
slot is not mistaken for a block. Missing or pruned history, disagreement, or
a floor before the reviewed finalized program-account context or at or after
the observed processed slot or height denies sponsorship.
The quote carries `finalizedFloorSlot`, `finalizedFloorBlockHeight`, and
`finalizedFloorBlockhash`. The journal saves that pre-signing floor before a
sponsor can sign. A later post-signing quote may observe a newer finalized
floor, but it cannot replace the original journal floor. This checkpoint is
only a lower bound for a future full finalized absence scan; it is not by
itself proof that a transaction never landed.

Successful production returns a frozen quote bundle recognized by a private
`WeakSet`. A future signing route should call
`reserveVerifiedV4SponsorPlacement` with that bundle. This prevents an
arbitrary object shaped like `V4SponsorPlacementQuote` from passing through the
new route. The older source-only `reserveInspectedV4SponsorPlacement` remains
exported for its existing tests and must not be exposed as a browser or
network input boundary.

The exact-message blockhash currently must still be each provider's **latest**
blockhash when the quote runs. This obtains a pair-checked
`lastValidBlockHeight` but can reject a valid transaction when another slot
arrives between delegate signing and the quote. The service must not guess a
last-valid height for an older hash. This liveness property needs measured
provider latency and a reviewed two-stage signing flow before activation.

## Remaining release gates

- An RPC account batch has one context slot per provider, but rent, fee,
  blockhash, and tip calls cannot be atomically pinned to that slot. The
  producer checks paired equality and monotone contexts; it cannot prevent a
  state change after quoting. The V4 program's on-chain constraints decide
  inclusion. A stale quote must simply fail without sponsor signing another
  message under the same journal intent.
- Provider independence, credential confinement, timeout behavior, request
  limits, and quote latency need integration tests with the actual selected
  providers. No route imports this module yet.
- Immediately before sponsor signing, recheck block height and journal
  freshness. Journal the exact fully signed bytes before broadcast. The
  separate finalized-receipt verifier and retry/reconciliation workflow must
  be integrated and tested together.
- Mixed V1/V2/V3/V4 settlement, complete position discovery, and a release
  candidate rent-close integration test still gate a V4 deployment or a
  payable-referral UI. A localnet-settled PlayBetV4 snapshot already passed
  the 216,000-slot boundary in LiteSVM with the localnet-key binary; see the
  [sponsor rent policy](referral-v4-sponsor-rent-policy.md).

Focused tests cover valid first and returning-owner quotes, skipped finalized
slots, missing or mismatched block headers, false genesis, ProgramData and
account disagreement, fee/rent/blockhash mismatches, expired cutoff, invalid
Play session, underfunded sponsor, and forged quote bundles.
