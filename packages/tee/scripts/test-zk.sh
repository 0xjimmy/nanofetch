#!/usr/bin/env bash
# Request and verify both a cold (chain + observation) proof and a cached-chain
# observation proof (with inline caPem) after the parent installs the proof release.
set -euo pipefail
export PATH="$HOME/.bb:$HOME/.nargo/bin:$PATH"

endpoint=$1
out=$2
instance=$3
release_dir=$4
measurements=$5
dir="$out/zk"
feed=hyperliquid-perp-btc-mark

cp "../policies/feeds/$feed.json" "$dir/policy.json"
cp "$measurements" "$dir/measurements.json"
cp "$out/bundle.pem" "$dir/ca.pem"
read -r date ca_hash < "$out/ca-info"
hash=$(go run ./policy verify | awk -v feed="$feed" '$1==feed {print $2}')

cp "$release_dir/nitro_observation.vk" "$release_dir/nitro_chain.vk" "$release_dir/profile.json" "$release_dir/SHA256SUMS" "$dir/"
(cd ../circuits && go build -o "$dir/nitro-proof" ./cmd/nitro-proof)
cp "${BB_BIN:-$(command -v bb)}" "$dir/bb"

# Confirm the raw format still works with the proof release installed.
raw_challenge=$(openssl rand -hex 32)
jq -n --arg feed "$feed" --arg date "$date" --arg ca "$ca_hash" --arg hash "$hash" --arg challenge "$raw_challenge" \
  '{evidenceKind:"raw-nitro-v2",feed:$feed,caDate:$date,expectedCaHash:$ca,expectedPolicyHash:$hash,challenge:$challenge}' > "$dir/request-raw.json"
curl --fail-with-body --max-time 45 -sS -H 'Content-Type: application/json' --data-binary "@$dir/request-raw.json" \
  -o "$dir/response-raw.json" "$endpoint/observe"
jq -e 'keys == ["attestationDoc", "canonicalPayload", "evidenceKind"] and .evidenceKind == "raw-nitro-v2"' \
  "$dir/response-raw.json" >/dev/null
go run ./verify --response "$dir/response-raw.json" --policy "$dir/policy.json" --ca "$dir/ca.pem" \
  --measurements "$dir/measurements.json" --challenge "$raw_challenge" > "$dir/verified-raw.json"

# The cold request proves all four certificate links and the observation.
challenge=$(openssl rand -hex 32)
jq -n --arg feed "$feed" --arg date "$date" --arg ca "$ca_hash" --arg hash "$hash" --arg challenge "$challenge" \
  '{evidenceKind:"zk",feed:$feed,caDate:$date,expectedCaHash:$ca,expectedPolicyHash:$hash,challenge:$challenge}' > "$dir/request.json"
http=$(curl --max-time 360 -sS -H 'Content-Type: application/json' --data-binary "@$dir/request.json" -o "$dir/response.json" -w '%{http_code} %{time_total}' "$endpoint/observe")
echo "$http" > "$dir/http-time"
if [[ ${http%% *} != 200 ]]; then jq -c . "$dir/response.json" >&2; exit 1; fi
jq -e '(.chainLinks | length) == 4 and all(.chainLinks[]; .cached == false and (.proof | length) > 0)' \
  "$dir/response.json" >/dev/null
scripts/verify-zk.sh "$dir" live > "$dir/verified.json"
date +%s%3N > "$dir/verified-at-ms"
jq -r '"cold:   \(.feed) markPrice=\(.decoded.markPrice) scale=8 observedAtMs=\(.observedAtMs)"' "$dir/verified.json"

# The next request uses inline CA bytes and the saved chain links.
leaf_binding=$(jq -er .leafBindingHash "$dir/response.json")
challenge2=$(openssl rand -hex 32)
jq -n --arg feed "$feed" --arg ca "$ca_hash" --arg hash "$hash" --arg challenge "$challenge2" \
  --arg binding "$leaf_binding" --rawfile pem "$dir/ca.pem" \
  '{evidenceKind:"zk",feed:$feed,caPem:$pem,expectedCaHash:$ca,expectedPolicyHash:$hash,challenge:$challenge,knownChainStates:[$binding]}' > "$dir/request-cached.json"
http2=$(curl --max-time 360 -sS -H 'Content-Type: application/json' --data-binary "@$dir/request-cached.json" -o "$dir/response-cached.json" -w '%{http_code} %{time_total}' "$endpoint/observe")
echo "$http2" > "$dir/http-time-cached"
if [[ ${http2%% *} != 200 ]]; then jq -c . "$dir/response-cached.json" >&2; exit 1; fi
jq -e '(.chainLinks | length) == 4 and all(.chainLinks[]; .cached == true and (.proof // "") == "")' \
  "$dir/response-cached.json" >/dev/null
scripts/verify-zk.sh "$dir" live-cached > "$dir/verified-cached.json"
jq -r '"cached: \(.feed) markPrice=\(.decoded.markPrice) scale=8 observedAtMs=\(.observedAtMs)"' "$dir/verified-cached.json"

metrics=$(jq -nc --arg logs 'journalctl -u nanofetch-parent --no-pager -o cat | grep -F "nanofetch proof " | tail -2 || true' \
  --arg enclave "nitro-cli describe-enclaves | jq -c '.[0] | {NumberOfCPUs,MemoryMiB}'" '{commands:["set -eu",$logs,$enclave]}')
metrics_id=$(aws ssm send-command --instance-ids "$instance" --document-name AWS-RunShellScript --parameters "$metrics" --query Command.CommandId --output text)
aws ssm wait command-executed --instance-id "$instance" --command-id "$metrics_id"
aws ssm get-command-invocation --instance-id "$instance" --command-id "$metrics_id" --query StandardOutputContent --output text > "$dir/prover-metrics"
aws ec2 describe-instances --instance-ids "$instance" --query 'Reservations[0].Instances[0].InstanceType' --output text >> "$dir/prover-metrics"
echo "Full responses and verifier inputs: $dir"
