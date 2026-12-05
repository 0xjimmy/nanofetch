#!/usr/bin/env bash
# Run from packages/tee. Give the verifier the inputs selected by the caller.
set -euo pipefail
endpoint=$1
out=$2
read -r ca_date ca_hash <"$out/ca-info"
verifier=$3
shift 3
go run ./policy verify >"$out/policy-hashes"
mkdir -p "$out/feeds"
verified=0
blocked=0
failed=0
while read -r feed policy_hash; do
  dir="$out/feeds/$feed"
  mkdir -p "$dir"
  cp "../policies/feeds/$feed.json" "$dir/policy.json"
  challenge=$(openssl rand -hex 32)
  jq -n --arg feed "$feed" --arg date "$ca_date" --arg ca "$ca_hash" \
    --arg hash "$policy_hash" --arg challenge "$challenge" --slurpfile policy "$dir/policy.json" \
    '{caDate:$date,expectedCaHash:$ca,expectedPolicyHash:$hash,challenge:$challenge} +
     (if $feed=="hyperliquid-perp-btc-mark" then {policy:$policy[0]} else {feed:$feed} end)' >"$dir/request.json"
  if ! status=$(curl -sS --max-time 45 -o "$dir/response.json" -w '%{http_code}' \
      -H 'Content-Type: application/json' --data-binary "@$dir/request.json" "$endpoint/observe"); then
    echo "$feed failed to reach the parent API" >&2
    failed=$((failed+1))
    continue
  fi
  if [[ "$status" == 200 ]]; then
    if "$verifier" "$@" --policy "$dir/policy.json" --ca-hash "$ca_hash" --response "$dir/response.json" \
        --challenge "$challenge" >"$dir/verified.json"; then
      verified=$((verified+1))
      echo "$feed verified"
      continue
    fi
  elif [[ "$feed" == binance-* && "$status" == 502 ]] &&
      jq -e '.stage=="http" and .code=="upstream_status" and (.upstreamStatus==451 or .upstreamStatus==403)' "$dir/response.json" >/dev/null; then
    blocked=$((blocked+1))
    echo "$feed unavailable (upstream HTTP $(jq .upstreamStatus "$dir/response.json"))"
    continue
  else
    echo "$feed failed (HTTP $status): $(jq -c '{stage,code,upstreamStatus}' "$dir/response.json")" >&2
  fi
  failed=$((failed+1))
done <"$out/policy-hashes"
jq -n --argjson verified "$verified" --argjson blocked "$blocked" --argjson failed "$failed" \
  '{verified:$verified,blocked:$blocked,failed:$failed}' | tee "$out/results.json"
(( failed == 0 && verified > 0 ))
