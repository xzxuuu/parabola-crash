# Dependency audit — 27 September 2026

`npm audit --omit=dev --json` reports **14 moderate, zero high, and zero
critical** findings in the current lockfile. The affected top-level packages
inherit the same two transitive advisories through
`@solana/web3.js@1.99.0 → jayson@4.3.0`:
The production-only audit was repeated after adding the exact-pinned
`litesvm@1.4.1` test dependency; counts remained **14 moderate, zero high,
zero critical**. LiteSVM is a root development dependency, not part of the
production-only audit or a runtime route.

| Transitive package | Installed | Advisory | Local reachability review |
| --- | --- | --- | --- |
| `stream-json` | `1.9.1` | [GHSA-528h-pc64-c93x](https://github.com/advisories/GHSA-528h-pc64-c93x) concerns the `pick`, `ignore`, `filter`, and `replace` path filters. | The installed Jayson code imports `StreamValues` and `Verifier` from `stream-json`, not those named filters. This narrows the known path; it is not a full proof that the dependency is safe. |
| `uuid` | `8.3.2` | [GHSA-w5hq-g745-h8pq](https://github.com/advisories/GHSA-w5hq-g745-h8pq) concerns the `v3`, `v5`, and `v6` buffer-writing APIs. | The installed Jayson code imports `uuid.v4` without an external output buffer. This narrows the known path; it is not a full proof that the dependency is safe. |

The npm audit report marks `@solana/web3.js`, Jayson, Anchor, and several
wallet adapters as having no compatible automatic fix. The currently installed
`@solana/web3.js` version is the latest stable 1.x release visible in the
[official release list](https://github.com/solana-foundation/solana-web3.js/releases).
Forcing the patched major versions of the transitive dependencies through npm
overrides would bypass Jayson's declared version ranges and needs its own
compatibility review. The Solana maintainers describe the newer `web3.js` v3
line as built on `@solana/kit` with fewer third-party dependencies in their
[migration discussion](https://github.com/solana-foundation/solana-web3.js/discussions/3826),
but that line is still presented as a release candidate in the release list.

Before a mainnet release, repeat the audit against a frozen lockfile, review
the exact bundled browser and server call paths, and either use patched
compatible dependencies or complete a tested SDK migration. The current
dependency findings are a tracked release item, not evidence of an exploited
path in this prototype.
