#!/usr/bin/env bash
set -euo pipefail
dir=$1
mode=$2
extra=()
case "$mode" in
  live) extra+=(--abi-out "$dir/arguments.bin") ;;
  historical) extra+=(--historical) ;;
  *) echo "Use live or historical verification." >&2; exit 1 ;;
esac
read -r pin < "$dir/vk.sha256"
read -r age < "$dir/max-age-ms"
ca_hash=$(sha256sum "$dir/ca.pem" | cut -d' ' -f1)
challenge=$(jq -er .challenge "$dir/request.json")
"$dir/nitro-proof" verify --backend "$dir/provekit-cli" --raw-verifier "$dir/nanofetch-verify" \
  --vk "$dir/observation.pkv" --vk-sha256 "$pin" --policy "$dir/policy.json" \
  --measurements "$dir/measurements.json" --ca-hash "$ca_hash" --challenge "$challenge" \
  --max-age-ms "$age" "${extra[@]}" < "$dir/response.json"
