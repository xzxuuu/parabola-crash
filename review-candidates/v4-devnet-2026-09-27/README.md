# V4 Devnet-key review candidate

These files are the exact **source-only candidate** staged on 27 September
2026. They are included so a reviewer with access to the private repository
can inspect and reproduce the artifacts named in the release handoff. They
are **not** the live Devnet program or the IDL served to players. The bundle
contains no signing key, RPC credential, or sponsor journal.

| Artifact | SHA-256 |
| --- | --- |
| `crash_bankroll.so` | `e8ad8cc923cff7f47ceb2aa852d292114c31cf93eb49e6b5d492d4521fd0ffd8` |
| `crash_bankroll.devnet.json` | `7d37f18b1626aafc20d11d93e2c410e740aa1766335a404342a6684e9c8e8eea` |
| `crash_bankroll.localnet.json` | `acb00cdb92820e4bcfcd0ed94593e9cfcf44b85d3d868f6c30b237ad601ab770` |

`manifest.json` records the program ID, byte lengths, artifact hashes, and
source-file hashes. The Devnet IDL differs from the generated localnet IDL by
one root address substitution. Verify every hash and compare the binary to a
clean build before considering it for deployment. The current V2 engine still
refuses to start against this candidate until the coordinated V4 runtime and
served IDL rollout is reviewed and complete.
