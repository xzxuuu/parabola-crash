# V4 custody and governance migration

**Source implementation and localnet proof, 27 September 2026. This revision is
not deployed.** The live Devnet V2 vault keeps its original wallet admin. This
note defines the custody work that must happen before a mainnet referral
campaign can use a governance program or treasury PDA. It does not authorize
an upgrade or a paid offer.

## Current authority model

`Vault.admin` is fixed when the vault is initialized, and must equal the
upgradeable ProgramData authority at that moment. The earlier source ABI makes
that signer pay rent for the vault, exit guard, V4 router, and V4 escrow. V4
funding requires a signature from the escrow's immutable
`promotion_funder`, copied from `Vault.fee_recipient`; the handler invokes the
System Program to move SOL from that exact address. Several V4 admin/funder
instructions in the original source call `require_top_level()` before checking
these signatures.

A governance program can sign for its own PDA only through CPI. Signer
privileges then extend into the called program, but the earlier V4 top-level
guard rejects the call. A governance state PDA with allocated data also cannot serve
as a System Program transfer source just because it signed. The funder must be
a funded, System-owned, empty-data treasury address that its controller can
sign for, or the funding API needs a separately reviewed transfer design.

## Implemented in source

The new source gives vault, exit guard, V4 router, and V4 escrow initialization
an additional writable `payer: Signer` account. The payer funds account rent;
the admin remains a distinct signer checked against the exact saved authority.
Only the V4 admin/funder entrypoints for router and escrow initialization,
funding, activation, closing accrual, and cancelling a never-active escrow no
longer require a top-level transaction. Direct game bet and cashout entrypoints
retain their CPI restrictions. Funding additionally checks that the saved
funder account is System-owned and has empty data before invoking the System
Program transfer. These are ABI changes; clients must use the rebuilt IDL and
include the extra payer account. The served IDL has not been changed in this
source-only stage.

`tests/contract-governance-v4.localnet.test.mjs` deploys an isolated governance
fixture and sets the game's ProgramData upgrade authority to its admin PDA on
ephemeral localnet. It exercises admin PDA signing through CPI with an
independent rent payer, rejects an unsigned or different admin PDA, funds from
a System-owned empty-data treasury PDA, then rejects funding after converting
that treasury into a data-bearing governance-owned account. It checks escrow
balances and returns surplus to the immutable treasury address. This is a
runtime integration test, not a cryptographic proof or a production governance
implementation. The fixture has no governance policy, delay, or multisig.
The governance suite passed on the revised source, followed by localnet
regressions for V2 wallet play, Play Balance and relay, V3 and V4 referrals,
executable-player handling, top-level CPI restrictions, and the referral
operator lifecycle. The rebuilt ELF, generated IDL, and read-only Devnet
preflight are recorded in the [upgrade readiness note](devnet-upgrade-readiness-2026-09-27.md).

## Remaining custody design

1. Choose the governance program and its immutable admin PDA before creating
   the vault. Set the deployed game's ProgramData upgrade authority to that
   PDA. Keep an independently controlled emergency and upgrade policy in the
   governance program.
2. Use a System-owned, zero-data treasury PDA for
   `Vault.fee_recipient`/`promotion_funder`, with a governance instruction that
   signs the V4 funding CPI for it. A data-bearing multisig state account must
   not be used as the System transfer source. Surplus returns to this same
   immutable treasury address. Governance must provide a separate, reviewed
   path for moving treasury SOL after receipt.
3. Pin the governance program and the game's exact ProgramData bytes. Audit
   both programs and the combined CPI path. Protect upgrades, fee-recipient
   selection, campaign policy, emergency close, and treasury transfers with
   the governance delay and signer threshold chosen for mainnet.

The current Devnet vault cannot become this design merely by transferring its
upgrade authority: its saved `Vault.admin` would still be the old wallet.
Migration needs an audited admin-rotation instruction that checks both the
current signer and the new ProgramData authority, or a new program/vault with
an explicit migration. Existing LP shares, open bets, and referral liabilities
make such a migration a separate release, not a V4 configuration change.

## Release gates

- Run the ordinary wallet-admin localnet suites against the final binary to
  preserve V2, V3, and V4 behavior, including the direct game CPI rejection.
- Rebuild and stage the ELF and IDL together, pin their hashes, and update the
  ABI checker for the new payer account order and privileges. A staged binary
  or IDL from before this source revision is obsolete.
- Audit and implement an actual governance controller, its upgrade and
  treasury policies, and any migration or new-vault deployment. The localnet
  fixture deliberately supplies none of those production controls.

No campaign should be marketed as payable while governance custody, engine
routing, terminal replay, and the independent contract/economic review remain
open.

Official Solana references: [PDA signing](https://solana.com/docs/core/pda),
[cross-program invocation and privilege propagation](https://solana.com/docs/core/cpi).
