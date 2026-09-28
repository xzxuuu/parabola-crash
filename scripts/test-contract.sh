#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."
mkdir -p target/deploy packages/idl

# Agave 2.2.20's --warp-slot account hash pass opens roughly 65k files even
# for an empty local ledger. On macOS, a lower kernel per-process ceiling makes
# the opt-in retention test panic before any transaction can run. Fail before
# the expensive build/prepare phase with a clear diagnostic; run this exact
# 216k-slot check on a host with a sufficient descriptor ceiling instead.
# https://github.com/anza-xyz/agave/issues/10109
if [[ "${CONTRACT_TEST_WARP_RENT:-0}" == "1" && "$(uname -s)" == "Darwin" ]]; then
  max_fds="$(sysctl -n kern.maxfilesperproc 2>/dev/null || true)"
  if [[ "$max_fds" =~ ^[0-9]+$ ]] && (( max_fds < 65536 )); then
    echo "Cannot run the 216000-slot rent test here: macOS allows $max_fds open files per process, while Agave's --warp-slot exceeds this limit even on an empty ledger." >&2
    echo "Run CONTRACT_TEST_WARP_RENT=1 on a host whose validator can complete --warp-slot; the sponsor credit assertion is still required." >&2
    exit 1
  fi
fi

review_bundle="${CONTRACT_TEST_REVIEW_BUNDLE:-0}"
if [[ "$review_bundle" != "0" && "$review_bundle" != "1" ]]; then
  echo "CONTRACT_TEST_REVIEW_BUNDLE must be 0 or 1" >&2
  exit 1
fi
if [[ "$review_bundle" == "1" ]]; then
  if [[ "${CONTRACT_TEST_SKIP_BUILD:-0}" != "1" ||
        "${CONTRACT_TEST_SYNC_IDL:-0}" == "1" ]]; then
    echo "Reviewed V4 bundle test requires CONTRACT_TEST_SKIP_BUILD=1 and cannot sync the served IDL" >&2
    exit 1
  fi
  node scripts/verify-v4-review-bundle.mjs
  expected_program_id="9gVRGtjJ6kcP7d86Xy9ZdfCNqnKyz79PEANBmbqZogcB"
  program_elf="$PWD/review-candidates/v4-devnet-2026-09-27/crash_bankroll.so"
  test_idl="$PWD/review-candidates/v4-devnet-2026-09-27/crash_bankroll.devnet.json"
  if [[ "${CONTRACT_TEST_V2_UPGRADE:-0}" == "1" ]]; then
    v4_program_elf="$program_elf"
    v4_test_idl="$test_idl"
    v2_program_elf="${CONTRACT_TEST_V2_ELF:?V2 upgrade rehearsal needs CONTRACT_TEST_V2_ELF}"
    v2_test_idl="${CONTRACT_TEST_V2_IDL:?V2 upgrade rehearsal needs CONTRACT_TEST_V2_IDL}"
    node --input-type=module - "$v2_program_elf" "$v2_test_idl" <<'NODE'
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
const [, , elfPath, idlPath] = process.argv;
const sha = (path) => createHash('sha256').update(readFileSync(path)).digest('hex');
assert.equal(sha(elfPath), '5d0ebc121af6b9bb7f9cc0db44189bd6e293c47d45b649d9cbd425bdfefecbbd',
  'V2 ELF differs from the saved live Devnet rollback artifact');
assert.equal(sha(idlPath), '02b66cd693550c00424271680daa8a966739d0cc6b99613c544a0d05fd980948',
  'V2 IDL differs from the saved rollback artifact');
NODE
    program_elf="$v2_program_elf"
    test_idl="$v2_test_idl"
  fi
else
  # Public, intentionally insecure fixture for ephemeral localnet tests.
  if [[ ! -f target/deploy/crash_bankroll-keypair.json ]]; then
    cp tests/fixtures/localnet-crash-bankroll-keypair.json target/deploy/crash_bankroll-keypair.json
    chmod 0600 target/deploy/crash_bankroll-keypair.json
  fi
  expected_program_id="5h1JXxJmqywbq1sPJipTTNWrwje9zPDb7BajcYhGFqEX"
  actual_program_id="$(solana-keygen pubkey target/deploy/crash_bankroll-keypair.json)"
  if [[ "$actual_program_id" != "$expected_program_id" ]]; then
    echo "Localnet program keypair does not match declare_id: $actual_program_id" >&2
    exit 1
  fi
  program_elf="$PWD/target/deploy/crash_bankroll.so"
  test_idl="$PWD/target/idl/crash_bankroll.json"
fi

if [[ ! -f target/test-wallet.json ]]; then
  solana-keygen new --silent --no-bip39-passphrase --outfile target/test-wallet.json
fi

if [[ "${CONTRACT_TEST_SKIP_BUILD:-0}" == "1" ]]; then
  [[ -f "$program_elf" && -f "$test_idl" ]] || {
    echo "CONTRACT_TEST_SKIP_BUILD needs an existing program ELF and generated IDL" >&2
    exit 1
  }
else
  anchor build
fi
if [[ "${CONTRACT_TEST_SYNC_IDL:-0}" == "1" ]]; then
  cp target/idl/crash_bankroll.json packages/idl/crash_bankroll.json
fi

# Anchor's built-in test genesis loader sets a placeholder upgrade authority.
# Use an upgradeable genesis deployment with the actual test wallet, so the
# initializer authority check is exercised against the same state as a normal
# deployment. The wallet and program key above are localnet-only fixtures.
test_admin="$(solana-keygen pubkey target/test-wallet.json)"
# Use a workspace-specific prefix: other local checkouts may clean their own
# validators by matching an older shared ledger name. The PID trap below still
# owns and stops only this test's validator.
test_ledger_prefix="${TMPDIR:-/tmp}/parabola-localnet-ledger"
if [[ "${CONTRACT_TEST_WARP_RENT:-0}" == "1" ]]; then
  test_ledger_prefix="${TMPDIR:-/tmp}/prb-v4-rent-ledger"
elif [[ "${CONTRACT_TEST_LITESVM_RENT:-0}" == "1" ]]; then
  test_ledger_prefix="${TMPDIR:-/tmp}/prb-v4-svm-rent-ledger"
fi
test_ledger="$(mktemp -d "$test_ledger_prefix.XXXXXX")"
validator_log="$test_ledger/validator.log"
# Some neighboring local test jobs globally terminate processes whose command
# contains solana-test-validator. A unique executable name keeps this run tied
# to its PID trap without exposing it to those unrelated cleanup commands.
validator_bin="$test_ledger/parabola-validator"
ln -s "$(command -v solana-test-validator)" "$validator_bin"
read -r rpc_port faucet_port < <(python3 -c 'import socket
def free_port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]
rpc = free_port()
faucet = free_port()
while abs(faucet - rpc) < 3:
    faucet = free_port()
print(rpc, faucet)')
rpc_url="http://127.0.0.1:$rpc_port"
validator_args=(
  --ledger "$test_ledger"
  --rpc-port "$rpc_port"
  --faucet-port "$faucet_port"
  --upgradeable-program "$expected_program_id" "$program_elf" "$test_admin"
)
if [[ -n "${CONTRACT_TEST_TICKS_PER_SLOT:-}" ]]; then
  validator_args+=(--ticks-per-slot "$CONTRACT_TEST_TICKS_PER_SLOT")
fi
# The opt-in 216k-slot rent test must not cross thousands of short localnet
# epochs during its restart warp. Keep the default test genesis unchanged.
if [[ "${CONTRACT_TEST_WARP_RENT:-0}" == "1" ]]; then
  validator_args+=(--slots-per-epoch 432000)
fi
contract_test_use_genesis_mint="${CONTRACT_TEST_USE_GENESIS_MINT:-1}"
if [[ "$contract_test_use_genesis_mint" != "0" && "$contract_test_use_genesis_mint" != "1" ]]; then
  echo "CONTRACT_TEST_USE_GENESIS_MINT must be 0 or 1" >&2
  exit 1
fi
# Deterministic local funding avoids faucet request/confirmation races in tests.
# Set CONTRACT_TEST_USE_GENESIS_MINT=0 to exercise the faucet path explicitly.
if [[ "$contract_test_use_genesis_mint" == "1" ]]; then
  validator_args+=(--mint "$test_admin")
fi
"$validator_bin" "${validator_args[@]}" >"$validator_log" 2>&1 &
validator_pid=$!
cleanup() {
  kill "$validator_pid" 2>/dev/null || true
  wait "$validator_pid" 2>/dev/null || true
}
trap cleanup EXIT

wait_for_validator() {
  local ready=0
  for _ in $(seq 1 80); do
    if ! kill -0 "$validator_pid" 2>/dev/null; then
      cat "$validator_log" >&2
      if [[ -f "$test_ledger/validator.log" ]]; then
        rg -m 1 'Unable to create file|Too many open files|panicked at' \
          "$test_ledger/validator.log" >&2 || true
      fi
      echo "Local validator exited before becoming ready" >&2
      exit 1
    fi
    if solana --url "$rpc_url" slot >/dev/null 2>&1; then
      ready=1
      break
    fi
    sleep 0.25
  done
  if [[ "$ready" -ne 1 ]]; then
    cat "$validator_log" >&2
    echo "Local validator did not become ready" >&2
    exit 1
  fi
}
wait_for_validator

# An RPC slot can appear before the upgradeable genesis program is usable by
# transaction simulation. Check the finalized Program and ProgramData bytes,
# including the exact ELF under test, before submitting the first instruction.
node --input-type=module - "$rpc_url" "$expected_program_id" \
  "$program_elf" <<'NODE'
import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { Connection, PublicKey } from '@solana/web3.js';

const [, , rpcUrl, programIdText, elfPath] = process.argv;
const connection = new Connection(rpcUrl, 'finalized');
const programId = new PublicKey(programIdText);
const loader = new PublicKey('BPFLoaderUpgradeab1e11111111111111111111111');
const programDataAddress = PublicKey.findProgramAddressSync(
  [programId.toBuffer()], loader)[0];
const elf = readFileSync(elfPath);
const deadline = Date.now() + 90_000;
let lastObservation = 'RPC did not respond';
while (Date.now() < deadline) {
  try {
    const [slot, accounts] = await Promise.all([
      connection.getSlot('finalized'),
      connection.getMultipleAccountsInfo([programId, programDataAddress], 'finalized'),
    ]);
    const [program, data] = accounts;
    lastObservation = JSON.stringify({ slot,
      programExecutable: Boolean(program?.executable),
      programBytes: program?.data.length ?? 0,
      programDataBytes: data?.data.length ?? 0,
      programDataOwnerMatches: Boolean(data?.owner.equals(loader)),
      elfPrefixMatches: Boolean(data?.data.subarray(45, 45 + elf.length).equals(elf)),
    });
    if (slot >= 16 && program?.executable && program.owner.equals(loader) &&
        program.data.length === 36 && program.data.readUInt32LE(0) === 2 &&
        program.data.subarray(4, 36).equals(programDataAddress.toBuffer()) &&
        data && !data.executable && data.owner.equals(loader) &&
        data.data.length >= 45 + elf.length && data.data.readUInt32LE(0) === 3 &&
        data.data.subarray(45, 45 + elf.length).equals(elf) &&
        data.data.subarray(45 + elf.length).every((byte) => byte === 0)) {
      console.log(`Finalized localnet program and ${elf.length}-byte ELF ready at slot ${slot}`);
      process.exit(0);
    }
  } catch (error) { lastObservation = String(error); }
  await delay(250);
}
throw new Error(`local validator did not finalize the exact upgradeable test program: ${lastObservation}`);
NODE

contract_test_file="${CONTRACT_TEST_FILE:-tests/contract.localnet.test.mjs}"
warp_rent_test="${CONTRACT_TEST_WARP_RENT:-0}"
litesvm_rent_test="${CONTRACT_TEST_LITESVM_RENT:-0}"
if [[ "$warp_rent_test" != "0" && "$warp_rent_test" != "1" ]]; then
  echo "CONTRACT_TEST_WARP_RENT must be 0 or 1" >&2
  exit 1
fi
if [[ "$litesvm_rent_test" != "0" && "$litesvm_rent_test" != "1" ]]; then
  echo "CONTRACT_TEST_LITESVM_RENT must be 0 or 1" >&2
  exit 1
fi
if [[ "$warp_rent_test" == "1" && "$litesvm_rent_test" == "1" ]]; then
  echo "Choose one V4 rent verification mode" >&2
  exit 1
fi
if [[ "$warp_rent_test" == "1" || "$litesvm_rent_test" == "1" ]] &&
   [[ "$contract_test_file" != "tests/contract-referral-play-v4.localnet.test.mjs" ]]; then
  echo "V4 rent verification is specific to the V4 Play referral test" >&2
  exit 1
fi
warp_state_file=""
if [[ "$warp_rent_test" == "1" || "$litesvm_rent_test" == "1" ]]; then
  warp_state_file="$test_ledger/warp-state.json"
fi
run_contract_test() {
  ANCHOR_PROVIDER_URL="$rpc_url" \
  ANCHOR_WALLET="$PWD/target/test-wallet.json" \
  CONTRACT_TEST_IDL_PATH="$test_idl" \
  CONTRACT_TEST_BINARY_PATH="$program_elf" \
  CONTRACT_TEST_V4_ELF="${v4_program_elf:-}" \
  CONTRACT_TEST_V4_IDL="${v4_test_idl:-}" \
  CONTRACT_TEST_PROGRAM_ID="$expected_program_id" \
  CONTRACT_TEST_USE_GENESIS_MINT="$contract_test_use_genesis_mint" \
  CONTRACT_TEST_WARP_STATE_FILE="$warp_state_file" \
  CONTRACT_TEST_WARP_PHASE="$1" \
  node --test "$contract_test_file"
}
if [[ "$warp_rent_test" == "1" || "$litesvm_rent_test" == "1" ]]; then
  test_phase="prepare-rent"
else
  test_phase=""
fi
if ! run_contract_test "$test_phase"; then
  if kill -0 "$validator_pid" 2>/dev/null; then
    echo "Local validator process is still alive after the contract test failed." >&2
  else
    echo "Local validator process exited during the contract test." >&2
  fi
  tail -40 "$validator_log" >&2 || true
  exit 1
fi

if [[ "$litesvm_rent_test" == "1" ]]; then
  [[ -f "$warp_state_file" ]] || {
    echo "V4 Play test did not write its settled-account snapshot" >&2
    exit 1
  }
  # Load the exact settled account bytes and SBF binary from this localnet run,
  # then advance the in-process Clock without restarting Agave on macOS.
  CONTRACT_TEST_WARP_STATE_FILE="$warp_state_file" \
    CONTRACT_TEST_BINARY_PATH="$program_elf" \
    CONTRACT_TEST_PROGRAM_ID="$expected_program_id" \
    node --test tests/contract-v4-rent-litesvm.test.mjs
fi

if [[ "$warp_rent_test" == "1" ]]; then
  [[ -f "$warp_state_file" ]] || {
    echo "V4 Play test did not write its retention warp state" >&2
    exit 1
  }
  warp_slot="$(node -e 'const fs = require("node:fs");
    const state = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    if (!Number.isSafeInteger(state.warpSlot) || state.warpSlot <= 0) process.exit(1);
    process.stdout.write(String(state.warpSlot));' "$warp_state_file")"
  kill "$validator_pid"
  wait "$validator_pid" 2>/dev/null || true
  validator_log="$test_ledger/validator-warp.log"
  "$validator_bin" "${validator_args[@]}" --warp-slot "$warp_slot" >"$validator_log" 2>&1 &
  validator_pid=$!
  wait_for_validator
  run_contract_test "verify-rent"
fi
