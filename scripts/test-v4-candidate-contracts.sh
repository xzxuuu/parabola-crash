#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."

# Each case starts a fresh local validator with the exact pinned Devnet-address
# V4 ELF and IDL. Keep the matrix explicit so a release rehearsal cannot
# silently substitute the current local build or skip a terminal path.
cases=(
  tests/contract-referral-v4.localnet.test.mjs
  tests/contract-referral-play-v4.localnet.test.mjs
  tests/contract-referral-v4-cancel.localnet.test.mjs
  tests/contract-referral-v4-refund.localnet.test.mjs
)

node scripts/verify-v4-review-bundle.mjs
for case_file in "${cases[@]}"; do
  echo "Running pinned V4 candidate case: $case_file"
  CONTRACT_TEST_REVIEW_BUNDLE=1 \
    CONTRACT_TEST_SKIP_BUILD=1 \
    CONTRACT_TEST_SYNC_IDL=0 \
    CONTRACT_TEST_TICKS_PER_SLOT=8 \
    CONTRACT_TEST_USE_GENESIS_MINT=1 \
    CONTRACT_TEST_WARP_RENT=0 \
    CONTRACT_TEST_LITESVM_RENT=0 \
    CONTRACT_TEST_FILE="$case_file" \
    bash scripts/test-contract.sh
done
