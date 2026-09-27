#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."
for command in anchor solana solana-keygen solana-test-validator npm openssl lsof; do
  if ! command -v "$command" >/dev/null 2>&1; then
    echo "Missing required command: $command" >&2
    exit 1
  fi
done

local_dir="$(pwd)/target/localnet"
fixture_program_id="5h1JXxJmqywbq1sPJipTTNWrwje9zPDb7BajcYhGFqEX"
mkdir -p "$local_dir" target/deploy packages/idl
chmod 0700 "$local_dir"

# launchd cannot reliably open a macOS Desktop workspace because of TCC. Keep
# the validator ledger and logs in the user's application state directory.
if [[ "$(uname -s)" == "Darwin" ]]; then
  workspace_hash="$(printf '%s' "$(pwd)" | openssl dgst -sha256 | awk '{print $NF}' | cut -c1-12)"
  validator_state_dir="$HOME/.local/share/gptcrash-localnet-$workspace_hash"
  validator_label="com.gptcrash.localnet.$workspace_hash"
  mkdir -p "$validator_state_dir"
  chmod 0700 "$validator_state_dir"
  ledger_dir="$validator_state_dir/ledger"
  validator_log="$validator_state_dir/validator.log"
  validator_error_log="$validator_state_dir/validator-error.log"
else
  validator_state_dir="$local_dir"
  ledger_dir="$local_dir/ledger"
  validator_log="$local_dir/validator.log"
  validator_error_log="$validator_log"
fi

port_in_use() { lsof -nP -iTCP:"$1" -sTCP:LISTEN >/dev/null 2>&1; }
if port_in_use 8787; then
  echo "Engine port 8787 is in use; stop the engine before rebuilding or upgrading the local program" >&2
  exit 1
fi
ports_env="$local_dir/ports.env"
if [[ ! -f "$ports_env" ]]; then
  if ! port_in_use 8899; then rpc_port=8899; faucet_port=9900
  elif ! port_in_use 18899; then rpc_port=18899; faucet_port=19900
  else echo "Both local RPC ports 8899 and 18899 are occupied" >&2; exit 1
  fi
  printf 'LOCALNET_RPC_PORT=%s\nLOCALNET_FAUCET_PORT=%s\n' "$rpc_port" "$faucet_port" > "$ports_env"
  chmod 0600 "$ports_env"
fi
set -a
. "$ports_env"
set +a
rpc_port="$LOCALNET_RPC_PORT"
faucet_port="$LOCALNET_FAUCET_PORT"
rpc_url="http://127.0.0.1:$rpc_port"

program_keypair="$(pwd)/target/deploy/crash_bankroll-keypair.json"
if [[ ! -f "$program_keypair" ]]; then
  cp tests/fixtures/localnet-crash-bankroll-keypair.json "$program_keypair"
  chmod 0600 "$program_keypair"
fi
actual_program_id="$(solana-keygen pubkey "$program_keypair")"
if [[ "$actual_program_id" != "$fixture_program_id" ]]; then
  echo "Localnet fixture program keypair does not match declare_id: $actual_program_id" >&2
  exit 1
fi

ensure_keypair() {
  local keypair_path="$1"
  if [[ ! -f "$keypair_path" ]]; then
    solana-keygen new --silent --no-bip39-passphrase --outfile "$keypair_path" >/dev/null
  fi
  chmod 0600 "$keypair_path"
}
ensure_keypair "$local_dir/admin.json"
ensure_keypair "$local_dir/operator.json"
ensure_keypair "$local_dir/lp.json"

engine_env="$local_dir/engine.env"
if [[ ! -f "$engine_env" ]]; then
  cat > "$engine_env" <<EOF
ENGINE_RPC_URL=$rpc_url
ENGINE_PROGRAM_ID=$fixture_program_id
ENGINE_OPERATOR_KEYPAIR=$local_dir/operator.json
ENGINE_ADMIN_KEYPAIR=$local_dir/admin.json
ENGINE_LP_KEYPAIR=$local_dir/lp.json
ENGINE_FEE_RECIPIENT=$(solana-keygen pubkey "$local_dir/admin.json")
ENGINE_SEED_KEY_HEX=$(openssl rand -hex 32)
ENGINE_DB_PATH=$local_dir/engine.sqlite
ENGINE_ALLOWED_ORIGINS=http://localhost:3000
ENGINE_REFERRALS_ENABLED=1
ENGINE_REFERRALS_ALLOW_LOCALNET=1
ENGINE_PROTOCOL_FEE_BPS=25
ENGINE_BOND_TARGET_LAMPORTS=10000000000
ENGINE_LP_DEPOSIT_LAMPORTS=20000000000
EOF
  chmod 0600 "$engine_env"
fi
if grep -Fxq 'ENGINE_REFERRALS_ENABLED=1' "$engine_env" && ! grep -q '^ENGINE_REFERRALS_ALLOW_LOCALNET=' "$engine_env"; then
  printf '%s\n' 'ENGINE_REFERRALS_ALLOW_LOCALNET=1' >> "$engine_env"
fi
set -a
# This file is generated solely by this script and mode 0600; do not source arbitrary files.
. "$engine_env"
set +a
if [[ "$ENGINE_RPC_URL" != "$rpc_url" ]]; then
  echo "Existing engine environment points to $ENGINE_RPC_URL but saved validator port is $rpc_url" >&2
  exit 1
fi
if [[ "$(uname -s)" == "Darwin" && ! -d "$ledger_dir" && -f "$ENGINE_DB_PATH" ]]; then
  echo "Existing engine database has no matching validator ledger at $ledger_dir; archive both localnet states before creating a fresh chain" >&2
  exit 1
fi

if [[ ! -f "$ENGINE_DB_PATH" ]]; then
  npm run provision -w @crash/engine
fi

validator_pid_file="$local_dir/validator.pid"
launchd_pid() {
  launchctl list "$validator_label" 2>/dev/null | awk -F ' = ' '/"PID"/ { gsub(/;/, "", $2); print $2 }' || true
}
rpc_owner_pid() {
  lsof -nP -iTCP:"$rpc_port" -sTCP:LISTEN -t 2>/dev/null || true
}
existing_pid=""
if [[ "$(uname -s)" == "Darwin" ]]; then
  existing_pid="$(launchd_pid)"
elif [[ -f "$validator_pid_file" ]] && kill -0 "$(cat "$validator_pid_file")" 2>/dev/null; then
  existing_pid="$(cat "$validator_pid_file")"
fi
if [[ -n "$existing_pid" && "$(rpc_owner_pid)" == "$existing_pid" ]]; then
  echo "$existing_pid" > "$validator_pid_file"
  echo "Reusing local validator process $existing_pid"
else
  if port_in_use "$rpc_port"; then
    echo "RPC port $rpc_port is occupied by an untracked process; stop it or restore $validator_pid_file" >&2
    exit 1
  fi
  if [[ "$(uname -s)" == "Darwin" ]]; then
    launchctl remove "$validator_label" >/dev/null 2>&1 || true
    launchctl submit -l "$validator_label" -o "$validator_log" -e "$validator_error_log" -- \
      "$(command -v solana-test-validator)" --ledger "$ledger_dir" --rpc-port "$rpc_port" --faucet-port "$faucet_port"
    validator_pid=""
    for _attempt in $(seq 1 30); do
      validator_pid="$(launchd_pid)"
      [[ -n "$validator_pid" ]] && break
      sleep 1
    done
    if [[ -z "$validator_pid" ]]; then
      echo "Validator launchd job did not start; inspect $validator_error_log" >&2
      exit 1
    fi
    echo "$validator_pid" > "$validator_pid_file"
  else
    nohup solana-test-validator --ledger "$ledger_dir" --rpc-port "$rpc_port" --faucet-port "$faucet_port" \
      > "$validator_log" 2>&1 < /dev/null &
    echo $! > "$validator_pid_file"
  fi
  echo "Started persistent local validator process $(cat "$validator_pid_file")"
fi

ready=0
for _attempt in $(seq 1 90); do
  if solana cluster-version --url "$rpc_url" >/dev/null 2>&1; then ready=1; break; fi
  sleep 1
done
if [[ "$ready" != 1 ]]; then
  echo "Validator did not become ready; inspect $validator_log and $validator_error_log" >&2
  exit 1
fi

assert_validator_owner() {
  local expected_pid owner_pid
  if [[ "$(uname -s)" == "Darwin" ]]; then
    expected_pid="$(launchd_pid)"
  else
    expected_pid="$(cat "$validator_pid_file")"
  fi
  owner_pid="$(rpc_owner_pid)"
  if [[ "$owner_pid" != "$expected_pid" ]] || ! kill -0 "$expected_pid" 2>/dev/null; then
    echo "RPC port $rpc_port is no longer owned by the local validator ($expected_pid); aborting setup" >&2
    exit 1
  fi
  echo "$expected_pid" > "$validator_pid_file"
}
assert_validator_owner
genesis_hash_file="$local_dir/genesis-hash"
genesis_hash="$(solana genesis-hash --url "$rpc_url")"
if [[ -f "$genesis_hash_file" ]]; then
  if [[ "$(cat "$genesis_hash_file")" != "$genesis_hash" ]]; then
    echo "RPC genesis hash changed since bootstrap; the encrypted engine database belongs to another local ledger" >&2
    exit 1
  fi
else
  printf '%s\n' "$genesis_hash" > "$genesis_hash_file"
  chmod 0600 "$genesis_hash_file"
fi

assert_genesis() {
  if [[ "$(solana genesis-hash --url "$rpc_url")" != "$genesis_hash" ]]; then
    echo "RPC genesis hash changed during bootstrap; aborting setup" >&2
    exit 1
  fi
}

ensure_balance() {
  local keypair_path="$1" minimum_lamports="$2" airdrop_sol="$3"
  local pubkey balance
  assert_validator_owner
  assert_genesis
  pubkey="$(solana-keygen pubkey "$keypair_path")"
  balance="$(solana balance "$pubkey" --url "$rpc_url" --lamports | awk '{print $1}')"
  if [[ "$balance" -lt "$minimum_lamports" ]]; then
    solana airdrop "$airdrop_sol" "$pubkey" --url "$rpc_url" >/dev/null
  fi
}
ensure_balance "$local_dir/admin.json" 20000000000 100
ensure_balance "$local_dir/operator.json" 10000000000 30
ensure_balance "$local_dir/lp.json" 20000000000 30

# A running engine is refused above. For an existing vault, this confirmed
# pause and quiescence check keeps old and new instruction layouts apart.
# If an earlier upgrade stopped after pausing, this action is idempotent.
assert_validator_owner
assert_genesis
ENGINE_SETUP_ACTION=pause-if-initialized npm run setup-vault -w @crash/engine

anchor build
cp target/idl/crash_bankroll.json packages/idl/crash_bankroll.json
assert_validator_owner
assert_genesis
solana program deploy target/deploy/crash_bankroll.so \
  --program-id "$program_keypair" \
  --url "$rpc_url" \
  --keypair "$local_dir/admin.json" \
  --upgrade-authority "$local_dir/admin.json"

# Deployment confirmation can precede RPC visibility of the executable account.
deployed=0
for _attempt in $(seq 1 30); do
  if solana program show "$fixture_program_id" --url "$rpc_url" --commitment confirmed \
    --keypair "$local_dir/admin.json" >/dev/null 2>&1; then
    deployed=1
    break
  fi
  sleep 1
done
if [[ "$deployed" != 1 ]]; then
  echo "Program deployment did not become visible at confirmed commitment" >&2
  exit 1
fi

setup_after_deploy() {
  local action="$1" setup_log="$local_dir/setup-$1.log" ready=0
  for _attempt in $(seq 1 10); do
    assert_validator_owner
    assert_genesis
    if ENGINE_SETUP_ACTION="$action" npm run setup-vault -w @crash/engine > "$setup_log" 2>&1; then
      cat "$setup_log"
      ready=1
      break
    fi
    if ! grep -q 'Program is not deployed' "$setup_log"; then
      cat "$setup_log" >&2
      exit 1
    fi
    sleep 2
  done
  if [[ "$ready" != 1 ]]; then
    cat "$setup_log" >&2
    echo "Vault setup action $action did not succeed after deployment became visible" >&2
    exit 1
  fi
}
setup_after_deploy initialize
setup_after_deploy initialize-exit-guard
setup_after_deploy fund-bond
setup_after_deploy stake-if-empty
setup_after_deploy unpause

cat > apps/web/.env.local <<EOF
NEXT_PUBLIC_ENGINE_URL=http://localhost:8787
NEXT_PUBLIC_PROGRAM_ID=$fixture_program_id
NEXT_PUBLIC_SOLANA_RPC_URL=$rpc_url
NEXT_PUBLIC_SOLANA_NETWORK=localnet
NEXT_PUBLIC_ALLOW_MAINNET_TRANSACTIONS=false
EOF

echo "Localnet ready. Validator PID: $(cat "$validator_pid_file")"
echo "Localnet RPC: $rpc_url (point your browser wallet here)"
echo "Validator ledger and logs: $validator_state_dir"
if [[ "$(uname -s)" == "Darwin" ]]; then
  echo "Stop validator: launchctl remove $validator_label"
else
  echo "Stop validator: kill $(cat "$validator_pid_file")"
fi
echo "Engine environment: $engine_env (mode 0600, contains seed encryption key)"
echo "In one terminal: set -a; source '$engine_env'; set +a; npm run dev:engine"
echo "In another terminal: npm run dev:web"
echo "Web URL: http://localhost:3000"
