# Crash V1 fairness specification

All monetary values are integer lamports. Multipliers are integer basis points (`10_000` = 1.00×). The program, engine, and browser verifier must use the same byte order and floor division.

## Round commitment and entropy

1. Before opening a round, the vault stores the next 32-byte seed commitment. Seeds are a reverse SHA-256 chain: when round `n` reveals `seed_n`, `SHA256(seed_n)` must equal that round's commitment, and `seed_n` becomes the next round's commitment. The first chain anchor must be put on-chain before accepting bets.
2. `open_round` copies that commitment and specifies `round_id`, a future `start_slot`, and a finite `duration_slots`. Bets close before `start_slot`. The cashout window ends at `end_slot = start_slot + duration_slots`.
3. Only after the cashout window closes may anyone capture the **exact** hash for `entropy_slot = end_slot + 1` from Solana's SlotHashes sysvar. The program stores that hash in the round account. Capture is allowed once the target slot has completed and through `entropy_slot + 450`. The sysvar [retains up to 512 entries](https://docs.rs/solana-slot-hashes/latest/solana_slot_hashes/constant.MAX_ENTRIES.html), leaving a 62-slot margin from the contract cutoff to a full history. A skipped or expired target slot cannot be replaced by another hash; the round is cancelled under its timeout rules.
4. The operator reveals the 32-byte seed after the entropy hash is captured. The program checks the commitment and calculates the crash point. The reveal and slot hash remain in on-chain state for replay.

The SHA-256 outcome digest is:

```text
digest = SHA256(ASCII("CRASH_V1") || seed[32] || postflight_slot_hash[32] || round_id_u64_le)
x      = first 52 bits of digest, interpreted as a big-endian unsigned integer
raw    = floor(9_900 * 2^52 / (2^52 - x))
crash  = clamp(raw, 10_000, 1_000_000) basis points
```

The postflight hash prevents the seed holder from knowing the result while cashout requests are accepted, assuming that hash is not known or controlled in advance. The game is a sealed crash round: players choose a cashout price during flight and learn whether it survived after the reveal. Validator influence remains a trust limit.

## Cashout and settlement

A player's wallet signs `request_cashout` during the flight. The program uses `Clock.slot`, not the timestamp or multiplier shown by a WebSocket server. For `elapsed = Clock.slot - start_slot`, where `1 <= elapsed` and `Clock.slot <= end_slot`:

```text
requested_bps = min(1_000_000, 10_000 + 100*elapsed + 3*elapsed^2)
```

Once the seed is revealed, the player wins exactly when `requested_bps <= crash_bps`. A bet without a valid cashout request loses after a valid reveal. The displayed graph is the scheduled cashout price; it is not proof that a request at that price will win. Transaction inclusion determines the recorded cashout slot.

If the seed is not revealed by `end_slot + 1 + 450 + 160`, anyone can cancel the round starting at `end_slot + 612`. This gives 160 slots after the last possible entropy capture for the reveal, even if capture happened earlier. The contract slashes the operator's bond by that round's full reserved maximum payout. A player who already made an on-chain cashout request can then claim the requested payout regardless of the hidden outcome; a player without a request can reclaim the stake. Each bet remains reserved until its settlement or refund is processed. The longer recovery window can delay claims when the target slot was skipped or entropy was never captured; the payout claim itself has no expiry.

The unrounded survival probability for target multiplier `m > 1` is approximately `0.99 / m`, giving approximately 1% expected house advantage before rounding and the 100× cap. This is an expectation across many independent rounds, not a guarantee of profit or a fixed staking yield. Stakers can lose principal.

## Third-party verification

Read the program ID, vault account, round account, bet account, and transaction history directly from a Solana RPC or your own node. Check that the program stored the chain anchor before bets, that the round's start slot and commitment predate bets, and that the captured slot hash came from the SlotHashes sysvar in the capture instruction. Recompute `SHA256(seed)` and the formula above; compare with the round account's `crash_bps`. For a bet, compare its on-chain requested multiplier and final payout. The browser's `@crash/fairness` package performs the cryptographic and integer checks on supplied on-chain fields.

The Verify page reads **finalized account state through this site's configured RPC proxy**. “Math matches” means its arithmetic agrees with the bytes that RPC returned. It does not independently establish canonical finalized transaction history, when the commitment was stored, or where the entropy hash came from. The page's **Copy proof JSON** action exports the program ID, RPC-reported genesis hash and context slot, account addresses/owners/raw base64 bytes, decoded inputs, and calculated result. The context slot is the RPC response bank, not the account's creation or transaction slot. A third party can compare the raw bytes and owner with another finalized RPC or archival node, decode the accounts, recompute the result, and inspect the relevant finalized transactions. The JSON itself is not a cryptographic inclusion proof and contains no private RPC URL or wallet secret.

The player may close a settled Bet account and reclaim its rent. After closure, the browser verifier cannot read that bet from current account state; verification then requires archival transaction/account data. Round accounts retain the outcome inputs independently of individual bets. A public launch needs an explicit retention or archival policy if long-term per-bet proofs are promised.

Fixed vector for independent implementations:

```text
seed       = 07 repeated 32 bytes
slot_hash  = 0b repeated 32 bytes
round_id   = 42
commitment = 4bb06f8e4e3a7715d201d573d0aa423762e55dabd61a2c02278fa56cc6d294e0
digest     = 992dca95b59cb4c6ed5d105d8f65917d1aac87400b160b3c6203a69bf9303942
crash_bps  = 24648 (2.4648×)
```

## Trust and launch limits

The future hash is produced only after the cashout window. The seed holder therefore cannot time a cashout using the computed outcome unless that future hash is leaked or controlled. A slot leader may have influence over its slot hash, and transaction inclusion affects cashout prices. The fully reserved bond protects recorded payout claims if the seed is withheld. A correct hash proof shows that a settled result followed the committed inputs; it does **not** alone prove that the postflight entropy was unbiased. A stronger independent randomness source, an external security audit, and operational controls are required before treating this as a real-money production deployment.

References: [Solana's guidance on VRF randomness](https://solana.com/developers/courses/connecting-to-offchain-data/verifiable-randomness-functions), [Solana SlotHashes sysvar documentation](https://docs.rs/solana-program/latest/solana_program/sysvar/slot_hashes/), and [Anchor account validation](https://www.anchor-lang.com/docs/basics/program-structure).
