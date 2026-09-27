#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."
rpc_file=target/devnet/private-rpc-url.txt
engine_env=target/devnet/engine.env

if [[ ! -s "$rpc_file" || ! -s "$engine_env" ]]; then
  echo "Devnet engine environment or private RPC URL is missing" >&2
  exit 1
fi

set -a
# Both files are local, ignored, owner-only operator configuration.
source "$engine_env"
set +a
export ENGINE_RPC_URL="$(cat "$rpc_file")"
exec npm run start -w @crash/engine
