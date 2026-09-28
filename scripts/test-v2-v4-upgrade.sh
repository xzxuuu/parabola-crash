#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

CONTRACT_TEST_REVIEW_BUNDLE=1 \
CONTRACT_TEST_V2_UPGRADE=1 \
CONTRACT_TEST_SKIP_BUILD=1 \
CONTRACT_TEST_FILE=tests/contract-v2-v4-upgrade.localnet.test.mjs \
CONTRACT_TEST_V2_ELF="$PWD/review-candidates/v2-devnet-2026-09-28/crash_bankroll.so" \
CONTRACT_TEST_V2_IDL="$PWD/review-candidates/v2-devnet-2026-09-28/crash_bankroll.localnet.json" \
bash scripts/test-contract.sh
