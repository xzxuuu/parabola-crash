# Dependency audit — 27 September 2026

This is a lockfile and installed-package audit, not an audit of the V4
contract or proof that a vulnerable API can never be reached.

## npm

`npm audit --omit=dev --json` reports **14 moderate affected package nodes**,
zero high, and zero critical. The 14 nodes trace to two advisories under
`@solana/web3.js@1.99.0 -> jayson@4.3.0`:

| Advisory | Installed dependency | Reviewed path |
| --- | --- | --- |
| [GHSA-528h-pc64-c93x](https://github.com/advisories/GHSA-528h-pc64-c93x) | `stream-json@1.9.1` | The advisory names the `pick`, `ignore`, `filter`, and `replace` path filters. The installed `jayson` imports `StreamValues` and `Verifier`; its inspected parser does not import those filters. |
| [GHSA-w5hq-g745-h8pq](https://github.com/advisories/GHSA-w5hq-g745-h8pq) | `uuid@8.3.2` | The advisory names UUID v3/v5/v6 with caller-provided output buffers. The installed `jayson` imports UUID v4. |

These are path observations, not package fixes. `jayson@4.3.0` declares
`stream-json@^1.9.1` and `uuid@^8.3.2`; forcing patched major versions
through npm overrides would violate those dependency ranges and needs
compatibility review. The current `@solana/web3.js` release in the npm
registry is 1.99.0 and npm reports no automatic fix for the aggregate chain.
The audit uses `--omit=dev`; the exact-pinned `litesvm@1.4.1` dependency is
test-only and is outside that production audit. Before mainnet, repeat both
production and full-lockfile audits, review the bundled browser and server
call paths, and use compatible patched dependencies or a tested Solana SDK
migration. The existing findings are tracked release work.

`npm run test:dependency-audit` checks the live npm audit response against
these two exact advisory IDs and installed versions. It fails on a new
advisory, changed dependency path, changed severity, malformed/unavailable
report, or a high/critical finding. A clean report also passes. This is a
regression gate; it does not suppress the existing moderate findings or
substitute for migrating away from the affected dependency chain.

## Rust

`cargo-audit 0.22.2` scanned the committed root `Cargo.lock` against the
RustSec database updated 25 September 2026. It reported **zero vulnerability
advisories** and one informational warning:
[RUSTSEC-2025-0141](https://rustsec.org/advisories/RUSTSEC-2025-0141.html),
`bincode@1.3.3` is unmaintained. `cargo tree -i bincode`
shows it arrives through `anchor-lang@0.32.1` and Solana crates, not a direct
dependency. Replacing that serialization library inside the current Anchor
version would require a separately reviewed framework upgrade.

CI now runs the npm regression gate and `cargo audit --file Cargo.lock` after
installing the pinned audit tool version. The workflow caches that exact
`cargo-audit` binary and cancels superseded runs on the same branch, while
still running the audit on each completed run. A green lockfile audit is one input
to release review; it does not evaluate contract logic, RPC trust, sponsor
key custody, or live deployment behavior.
