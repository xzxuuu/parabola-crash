# Devnet validation — 2026-09-26

This record covers the public Devnet deployment and test-SOL exercise of PARABOLA. It is a test report for the current build, not a security audit or a mainnet launch approval.

## Deployment

- Program: [`9gVRGtjJ6kcP7d86Xy9ZdfCNqnKyz79PEANBmbqZogcB`](https://explorer.solana.com/address/9gVRGtjJ6kcP7d86Xy9ZdfCNqnKyz79PEANBmbqZogcB?cluster=devnet)
- Deployment transaction: [`46HuBnXhPDv4CSLzNwS6MjtHcWzWHrs16o78CxzhZ2ScYG4HQdnGz9DW96k9NhtUQaQvoDJF5tGemGCgrbWd8vmX`](https://explorer.solana.com/tx/46HuBnXhPDv4CSLzNwS6MjtHcWzWHrs16o78CxzhZ2ScYG4HQdnGz9DW96k9NhtUQaQvoDJF5tGemGCgrbWd8vmX?cluster=devnet)
- ProgramData deployment slot: `504302624`
- Finalized on-chain ELF SHA-256 matched the local 511,536-byte build: `28dd09fdf3579a08d11ca60ce047c42b488204d86d6faa0b1deae2be850ff57b`
- Vault PDA: `2agXNHBbF4rvbY6qyao1yMWFmNzqyzkS3na7QCMNRGZ6`
- Opening vault stake: 0.5 test SOL. Initial operator bond: 0.25 test SOL.

Private Devnet keys and the encrypted seed chain are under ignored `target/devnet` with a restricted directory mode. The public localnet fixture key is not used for this deployment.

## Independent CLI wallet smoke

The CLI player signed a deposit, withdrawal, 0.01 SOL bet, and cashout on Devnet. The engine settled the bet after reveal.

| Action | Devnet transaction |
| --- | --- |
| LP deposit | [`8rjczEmsVP32dio8tP5P3y32iLitcEgMeaT7yDvYMd5xzQsK4hntWYB9tbpWmw4LuLFD3Y1aMpsPjSC8cCLuuFb`](https://explorer.solana.com/tx/8rjczEmsVP32dio8tP5P3y32iLitcEgMeaT7yDvYMd5xzQsK4hntWYB9tbpWmw4LuLFD3Y1aMpsPjSC8cCLuuFb?cluster=devnet) |
| LP withdrawal | [`47a3Qg8oGYNCWNw2MhZPtBYUTRUY11zuuNWxuyAjECfLNk7NpEuh68zi3RHdJSHWTgWiEnsfBdPDwyEGZAx4NSG8`](https://explorer.solana.com/tx/47a3Qg8oGYNCWNw2MhZPtBYUTRUY11zuuNWxuyAjECfLNk7NpEuh68zi3RHdJSHWTgWiEnsfBdPDwyEGZAx4NSG8?cluster=devnet) |
| Bet | [`3BbqggKpkAkx254XA3dQt7AZRunQ1guYHArT7XKYTJu8kfstHzFRZ2s8H3j1LmHciX5hMqJLkHkyuNb2uWWhatSf`](https://explorer.solana.com/tx/3BbqggKpkAkx254XA3dQt7AZRunQ1guYHArT7XKYTJu8kfstHzFRZ2s8H3j1LmHciX5hMqJLkHkyuNb2uWWhatSf?cluster=devnet) |
| Wallet-signed cashout request | [`5qSL3xY4d8mrGhPwrZhbQEJB8QGwosvFq5Dao7fqYdMrpswbotZLuHsfvaV6uFDXPHNwjbz4Hha6yX8AYxwQtLXg`](https://explorer.solana.com/tx/5qSL3xY4d8mrGhPwrZhbQEJB8QGwosvFq5Dao7fqYdMrpswbotZLuHsfvaV6uFDXPHNwjbz4Hha6yX8AYxwQtLXg?cluster=devnet) |

Round 7's `end_slot + 1` entropy slot was `504306643` and matched the SlotHashes sysvar. The revealed result was **2.0484×**. The wallet requested **1.0708×** and its settled payout was **0.010708 SOL**. Both the CLI verifier and browser verifier independently matched the on-chain round and Bet account data. The retained Bet PDA is [`2k4RPr5k7WaFCJ5wzF9CMsZvWpgFNKiYnEhJKBvBcjag`](https://explorer.solana.com/address/2k4RPr5k7WaFCJ5wzF9CMsZvWpgFNKiYnEhJKBvBcjag?cluster=devnet).

## Brave + Phantom exercise

The connected Brave Phantom wallet (`68vH…3C18`) showed the configured Devnet program, live rounds, and its roughly 2.999 SOL balance. The user approved a **0.02 Devnet SOL vault deposit** ([transaction](https://explorer.solana.com/tx/66ug3tqfouph4MA8im5YyU8sGE2MQFnJiQAs1URzE3QAUWE4afg3gaBAiiK7igkDFEqJicQXptHfoTvkc92QoHqd?cluster=devnet)) and then a **MAX withdrawal of 0.018567205 shares** ([transaction](https://explorer.solana.com/tx/1YJUALpHX5Hq4XMH47EGzyLZTgRxMXdNpKScUjyeM9oyJBruGPF4iUamvgSQ4UqPEhpNrUJ7TC3bvgAmKnx4gqf?cluster=devnet)). The site displayed 0.018 shares after deposit and zero after withdrawal; staker equity and gross vault values returned to their prior levels. This exercised the browser wallet's sign-once HTTP submission and confirmation path. The result is captured in the [confirmed deposit](../artifacts/parabola-devnet-vault-confirmed.png) and [completed withdrawal](../artifacts/parabola-devnet-vault-withdrawn.png) screenshots.

The same wallet placed a 0.01 SOL bet in round 20 ([transaction](https://explorer.solana.com/tx/2bdxAJKchADQ4gsQ5GPVLoSKjYijcn59PTX6r1LyDvTTThRmBPe7S5vRKn9ztuCBuJuHtFPqnxM6tWuQ27gUcvY4?cluster=devnet)). The 2× cashout cap left only the first 43 of 120 flight slots eligible; the user could not approve a cashout in that interval. The retained Bet account has `requested_bps=0`, payout zero, and settled status. The interface now displays the cap's exact last eligible slot.

For a second 0.01 SOL bet, the wallet used a 6.5× cap in round 24 ([bet transaction](https://explorer.solana.com/tx/DoKtcwZFpo9ycH9xztJWMod2d4eYVComvmsoZ6ruNyJTrKBwKoFKbEgMSkWobZocayhdJHuD3FkxEFsPZAbGuf2?cluster=devnet)). A **2.25× wallet cashout request** landed at slot `504311470` ([transaction](https://explorer.solana.com/tx/2BgYXvPdATP4snHenAcePXVMdjcZapHt37VNjK6Ksy9YyJzwjMdM9fCjfeVpjhdLEEmcSBrZuhWhTuDgJBkNHMxS?cluster=devnet)), proving the browser action path. The revealed crash was **1.1559×**, so the 2.25× request correctly settled at zero ([settlement transaction](https://explorer.solana.com/tx/65f1GZ41rE4zNK53VvVKUX1cmYVhwBdHWSJBaGDJJycnYbBvFP2hmKdj1otdjXsDJVJoLM8NpmqDPwBAqW2aSQXh?cluster=devnet)). The retained [Bet account](https://explorer.solana.com/address/D16xDfo7tNxUdqZXUkhZwfeZQ1aF5Dxs9cg29nDjCSTo?cluster=devnet) and browser [round proof](../artifacts/parabola-phantom-round24-proof.png) and [bet proof](../artifacts/parabola-phantom-round24-bet-proof.png) match on-chain data. The engine's automatic settlement raced a manual Settle click; the web client now checks settled status before signing and reduces that race to a concise status message.

The browser's [round 7 proof](../artifacts/parabola-devnet-round-proof.png) showed 2.0484× on-chain and recomputed. Its [bet proof](../artifacts/parabola-devnet-bet-proof.png) showed 0.010708000 SOL on-chain and recomputed. Landing, game, vault, and fairness routes all returned HTTP 200. The engine `/readyz` returned HTTP 200 after settlement.

During later UI testing, the Devnet operator fee payer fell below the SOL needed to create a new Round account. `OpenRound` failed with the System Program's insufficient-lamports error; the wallet had roughly 0.001 SOL and the round account required 0.00162052 SOL in rent. After a cancelled round, the admin rotated the committed seed chain on-chain ([rotation transaction](https://explorer.solana.com/tx/2CUWQAVR38aqbAemZTcHW2bdeG14oi8vJUMYxrNHx5mjBzG2tTt1CAyGWvZQ1AyhfHBxXrWUjkmpYqRCE9htHbci?cluster=devnet)). The admin transferred 0.2 Devnet SOL to the operator ([funding transaction](https://explorer.solana.com/tx/4EttZqQBbAHjqbR7VejFnVHfMuw4zwuVQgKVPDV5BVTNFKSAB7Jswby8R2hd7pNrwgS5sTWMRWNZhRYk6rG3j1UQ?cluster=devnet)), and the engine resumed opening rounds. Operator fee balance and round-account rent now require monitoring alongside the bond; the bond itself is excluded from the operator fee payer's spendable balance.

During the referral and graph update, repeated hot reloads interrupted round 66. Its timeout path completed with zero pending settlements. The admin rotated to a fresh committed chain ([rotation transaction](https://explorer.solana.com/tx/4YpDQe7psZy3Uk4sUj9h4y8ipkWquaorsVice1ay8pWz9GzKmoiBW9XuhNEUE18UGZGmPP3NtLFb2JJsUpjFdWkw?cluster=devnet)); the engine was restarted without file watching, `/readyz` returned HTTP 200, and round 67 opened. The optional Devnet referral pilot was enabled with `ENGINE_REFERRALS_ENABLED=1` and reported the same program and vault as the web app, with reward distribution disabled.

The live referral API accepted a one-use Ed25519 message signed by a disposable test keypair, stored a binding at confirmed slot `504327652`, rejected replay of the same challenge with HTTP 401, and returned the referrer's signed activity dashboard with one joined wallet, zero attributed wagers, and disabled rewards. No SOL transaction was made for this API check. The [Invite page](../artifacts/parabola-referrals-pilot.png), [live accelerating graph](../artifacts/parabola-smooth-crash.png), and [postflight mapping](../artifacts/parabola-revealed-crash.png) were also inspected in the browser. In round 74, 20 consecutive sampled multiplier frames advanced from `2.5641×` to `2.7800×` over roughly 0.9 seconds; the actual cashout quote remains determined by the transaction's on-chain slot.

During the short-link and handle update, the public Devnet RPC fetch failed in round 77. The round timed out and refunded with zero settlement backlog. After the completed refund, the admin rotated the seed-chain anchor again ([rotation transaction](https://explorer.solana.com/tx/46g8h2BNKEgzYkiRdmyLYcUjn6gQZ9KsdYemJkRkVVRUWKbDmDdbhmshQrS4hPKPwncaFJBUi6bYHkUk3FwarLFt?cluster=devnet)), and the non-watch engine restarted with the new handle endpoints; `/readyz` returned HTTP 200. A disposable test wallet signed a unique handle claim, an uppercase lookup resolved it to the same owner, the full wallet link still resolved, and a second disposable wallet signed a referral binding through that owner address. The owner dashboard returned the short `/?ref=<handle>` path and one referred wallet. No SOL transaction or user Phantom signature was used for these checks. In the browser, a short root-page link showed a passive saved-invite notice and carried that pending code to the game, where linking is offered before the first bet.

## Verification and limits

- Rust unit tests passed for both default and `devnet` features; the isolated local validator contract integration test passed.
- Fairness, engine, and web test suites passed; engine/web typechecks and the isolated Next.js production build passed.
- A public RPC 429 incident caused the first live round to time out. The contract cancelled it, slashed the operator bond, and refunded an unrequested 0.01 SOL bet. A fresh seed chain and bond were then provisioned. The engine and web clients now avoid WebSocket transaction confirmation and reduce redundant RPC polling.
- Withdrawing all vault shares leaves the wallet's zero-share Position account allocated. Its account rent is still reserved on-chain; this build has no Position close instruction. The principal withdrawal completed, but the wallet balance does not return exactly to its pre-deposit value after rent and transaction fees.
- The shared public Devnet RPC remains intermittent. Sustained operation needs a dedicated endpoint and redundant infrastructure. The program, randomness assumptions, economics, and operational controls still require independent audit before any real-value deployment.
