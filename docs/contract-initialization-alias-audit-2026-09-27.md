# Vault authority alias check — 27 September 2026

This is a focused source review and localnet regression check, not an independent security audit or a release approval. The current Devnet deployment still runs V2; this patch is source-only until a separately reviewed program upgrade.

## Finding and fix

**Severity: Medium — permanent revenue liveness for a newly initialized vault.** `initialize_vault` previously accepted either `operator` or `fee_recipient` equal to the vault PDA. The precondition is an incorrect or malicious initialization argument supplied by the program's upgrade authority. The vault has no instruction that rotates either configured key.

- With `operator == vault`, `fund_operator_bond` cannot transfer SOL from the program-owned vault PDA as a System signer. Bets then cannot satisfy the bond check.
- With `fee_recipient == vault`, `collect_fees` attempts to debit and credit the same account through two account handles. The transaction cannot reliably move fees to a separate beneficiary, while `vault_nav` excludes accrued fees from LP equity. This can leave those lamports inaccessible without a program upgrade.

The initializer now rejects both aliases before writing vault state. The regression test attempts each invalid configuration, checks the specific error and absence of the vault account, then proceeds with the normal configuration. No existing account layout or instruction signature changed.

## Evidence and limits

- Source: `programs/crash_bankroll/src/lib.rs`, `initialize_vault`, `fund_operator_bond`, `collect_fees`, `vault_nav`.
- Regression: `tests/contract-play.localnet.test.mjs`, lines 86–99, before the successful vault initialization. Both rejected transactions left the vault account absent, and the normal configuration then completed the existing play, settlement, and timeout flow.
- Rust library unit tests: 5 passed.
- `CONTRACT_TEST_FILE=tests/contract-play.localnet.test.mjs bash scripts/test-contract.sh`: compiled SBF and focused localnet test passed **1/1** in 483.8 seconds. The enclosing zsh log wrapper used its reserved `status` variable and exited 1 after the script completed; the script's own TAP output records the passing test.

This check prevents the alias at initial creation. It does not provide a migration route for a previously misconfigured vault. The live Devnet vault is not claimed to have this configuration. This review also checked V4 escrow reserve accounting, permanent owner-volume state, direct and Play Balance V4 settlement/refund paths, account constraints, retention conditions, and mixed legacy/V4 reserve release; it found no other confirmed exploit in those paths. The known future-slot-hash influence, operator/keeper availability, complete mixed-generation recovery, and independent economic review remain mainnet blockers.

A separate finalized read of the live Devnet V2 vault found operator
`13a4gQmKp2vcgvH2QFniZ65Ui9Wsc9ZSvpikEpsH6i4u` and fee recipient
`BF4KEcYYFJ1BuenJXSEfByXSTNawR7UffTHWCE3L6pmK`; neither equals the vault
PDA `2agXNHBbF4rvbY6qyao1yMWFmNzqyzkS3na7QCMNRGZ6`. The live instance
therefore does not have the identified alias configuration.
