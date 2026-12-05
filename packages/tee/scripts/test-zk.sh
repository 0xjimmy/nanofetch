#!/usr/bin/env bash
# Request and verify one observation after the parent installs the proof release.
set -euo pipefail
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
challenge=$(openssl rand -hex 32)
jq -n --arg feed "$feed" --arg date "$date" --arg ca "$ca_hash" --arg hash "$hash" --arg challenge "$challenge" \
 '{evidenceKind:"zk",feed:$feed,caDate:$date,expectedCaHash:$ca,expectedPolicyHash:$hash,challenge:$challenge}' > "$dir/request.json"
cp "$release_dir/observation.pkv" "$release_dir/profile.json" "$release_dir/SHA256SUMS" "$dir/"
go build -o "$dir/nanofetch-verify" ./verify
(cd ../circuits && go build -o "$dir/nitro-proof" ./cmd/nitro-proof)
cp "$(command -v "${PROVEKIT_CLI:-provekit-cli}")" "$dir/provekit-cli"
http=$(curl --max-time 360 -sS -H 'Content-Type: application/json' --data-binary "@$dir/request.json" -o "$dir/response.json" -w '%{http_code} %{time_total}' "$endpoint/observe")
echo "$http" > "$dir/http-time"
if [[ ${http%% *} != 200 ]]; then jq -c . "$dir/response.json" >&2; exit 1; fi
scripts/verify-zk.sh "$dir" live > "$dir/verified.json"
date +%s%3N > "$dir/verified-at-ms"
jq -r '"\(.feed) markPrice=\(.decoded.markPrice) scale=8 observedAtMs=\(.observedAtMs)"' "$dir/verified.json"
metrics=$(jq -nc --arg logs 'journalctl -u nanofetch-parent --no-pager -o cat | grep -F "nanofetch proof duration_ms=" | tail -1' \
  --arg enclave "nitro-cli describe-enclaves | jq -c '.[0] | {NumberOfCPUs,MemoryMiB}'" '{commands:["set -eu",$logs,$enclave]}')
metrics_id=$(aws ssm send-command --instance-ids "$instance" --document-name AWS-RunShellScript --parameters "$metrics" --query Command.CommandId --output text)
aws ssm wait command-executed --instance-id "$instance" --command-id "$metrics_id"
aws ssm get-command-invocation --instance-id "$instance" --command-id "$metrics_id" --query StandardOutputContent --output text > "$dir/prover-metrics"
aws ec2 describe-instances --instance-ids "$instance" --query 'Reservations[0].Instances[0].InstanceType' --output text >> "$dir/prover-metrics"
echo "Full response and verifier inputs: $dir"
