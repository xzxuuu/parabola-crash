# V2 upgrade rehearsal input

This directory contains only the V2 ELF and an Anchor IDL copied from the
private, owner-only pre-V4 Devnet recovery snapshot made on 28 September 2026.
The ELF SHA-256 is
`5d0ebc121af6b9bb7f9cc0db44189bd6e293c47d45b649d9cbd425bdfefecbbd`.
The localnet-address IDL SHA-256 is
`02b66cd693550c00424271680daa8a966739d0cc6b99613c544a0d05fd980948`.
The test harness rejects any other bytes. This is a reproducible localnet
upgrade input, not a deployment approval or a substitute for the private
snapshot. No keypair, RPC URL, engine data, or account backup is included.

Run `bash scripts/test-v2-v4-upgrade.sh` to initialize V2 protocol accounts,
upgrade the same program ID to the staged V4 candidate, and exercise V4 against
the preserved vault, LP position, exit guard, Play Balance, and delegated
session. It carries one Play wager through cashout request and reveal, then
uses the V4 mixed-version gateway to scan and prepare its settlement. The
durable executor signs and journals the transaction; a restarted executor
reconciles its finalized receipt. The test uses an ephemeral loopback
validator, a local test authority, and a separate local operator wallet.
