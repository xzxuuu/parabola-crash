# V4 invite read and award rehearsal — 2026-09-29

## Scope

This review covers the web Invite page's read-only binding and award paths and
the existing reviewed V4 local-validator contract cycle. It is an internal
implementation review, not an independent security audit or a mainnet release
approval.

## Read and write boundaries

- Existing binding reads verify the configured V4 ProgramData and IDL release
  pins, then read the canonical binding PDA at finalized commitment. They do
  not call the invite service. A failed code, network, owner, layout, or RPC
  check displays an error; it cannot become an empty binding.
- Award totals continue to use the reviewed deployment and a bounded finalized
  account scan. An RPC or scan failure remains unavailable rather than zero.
- New binding still requires the service capability, the matching program and
  genesis hash, the reviewed binding ABI, recipient and rent checks, explicit
  permanence consent, a fresh capability read before signing, and wallet
  approval. Service loss disables this action.
- Award claims still reread finalized award accounts immediately before wallet
  approval and construct an instruction for the immutable on-chain referrer.
  A submitted claim with uncertain finality is held for refresh.

## Verification

- Web tests: 199 passed, including a chain-only binding read with no invite
  service, a missing binding, and a wrong-network rejection.
- Web typecheck and production build passed.
- Reviewed V4 local-validator cycle passed using the pinned candidate bundle:
  `CONTRACT_TEST_REVIEW_BUNDLE=1 CONTRACT_TEST_SKIP_BUILD=1 CONTRACT_TEST_FILE=tests/contract-referral-v4.localnet.test.mjs bash scripts/test-contract.sh`.
  It exercised immutable binding, eligible direct wager volume, epoch
  publication, award finalization, delivery to the saved referrer, and claim
  replay rejection.

## Remaining release limits

- The browser read still trusts its configured Solana RPC for finalized account
  bytes and account-scan completeness. Independent archival comparison remains
  part of a mainnet release review.
- The local cycle uses an eligible direct V4 wager. It does not prove the
  sponsored Play Balance referral route is ready to accept paid traffic.
- The Devnet invite service was unavailable during this UI review, so a live
  connected-wallet V4 binding read through the page was not observed here.
- Referral rewards remain disabled. Funding a campaign and enabling an
  eligible wager route require separate release review and operational gates.
