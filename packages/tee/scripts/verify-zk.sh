#!/usr/bin/env bash
set -euo pipefail
dir=$1
mode=$2
extra=()
req="$dir/request.json"
resp="$dir/response.json"
case "$mode" in
  live)
    extra+=(--save-chain-cache "$dir/chain-cache" --abi-out "$dir/arguments.bin")
    ;;
  live-cached)
    req="$dir/request-cached.json"
    resp="$dir/response-cached.json"
    extra+=(--chain-cache-dir "$dir/chain-cache" --abi-out "$dir/arguments-cached.bin")
    ;;
  historical)
    extra+=(--historical)
    ;;
  historical-cached)
    req="$dir/request-cached.json"
    resp="$dir/response-cached.json"
    extra+=(--historical --chain-cache-dir "$dir/chain-cache")
    ;;
  *)
    echo "Use live, live-cached, historical, or historical-cached." >&2
    exit 1
    ;;
esac

read -r pin < "$dir/release.sha256"
read -r age < "$dir/max-age-ms"
ca_hash=$(sha256sum "$dir/ca.pem" | cut -d' ' -f1)
challenge=$(jq -er .challenge "$req")
"$dir/nitro-proof" verify \
  --release "$dir" --release-sha256 "$pin" \
  --policy "$dir/policy.json" \
  --measurements "$dir/measurements.json" \
  --ca-hash "$ca_hash" \
  --challenge "$challenge" \
  --max-age-ms "$age" \
  "${extra[@]}" < "$resp"
