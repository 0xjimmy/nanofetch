#!/usr/bin/env bash
# Run on the caller after aws.sh checks the fresh enclave's PCRs.
set -euo pipefail
endpoint=$1
out=$2
instance=$3
bucket=$4
release_dir=$5
measurements=$6
age=${NANOFETCH_PROOF_MAX_AGE_MS:-60000}
[[ $age =~ ^[1-9][0-9]{0,6}$ ]] || { echo 'Invalid proof freshness window' >&2; exit 1; }
dir="$out/zk"
mkdir -p "$dir"
(cd "$release_dir" && sha256sum -c SHA256SUMS)
diff -q "$release_dir/measurements.json" "$measurements"
vk_sha=$(sha256sum "$release_dir/observation.pkv" | cut -f1 -d' ')
tar -C "$release_dir" -czf "$dir/release.tgz" observation.pkp observation.pkv measurements.json profile.json provekit-cli nitro-proof nanofetch-verify SHA256SUMS
sha=$(sha256sum "$dir/release.tgz" | cut -f1 -d' ')
aws s3 cp "$dir/release.tgz" "s3://$bucket/zk/release.tgz" --only-show-errors
jq -n --arg bucket "$bucket" --arg sha "$sha" --arg vk "$vk_sha" --arg age "$age" '{commands:[
  "set -eu",
  "install -d -m 755 /opt/nanofetch/proof",
  "cd /opt/nanofetch/proof",
  ("aws s3 cp s3://" + $bucket + "/zk/release.tgz release.tgz --only-show-errors"),
  ("echo " + $sha + "  release.tgz | sha256sum -c -"),
  "tar -xzf release.tgz",
  "sha256sum -c SHA256SUMS",
  "./provekit-cli --help >/dev/null",
  "mkdir -p /etc/systemd/system/nanofetch-parent.service.d",
  ("printf \"[Service]\\nEnvironment=NANOFETCH_PROOF_DIR=/opt/nanofetch/proof\\nEnvironment=NANOFETCH_PROOF_VK_SHA256=" + $vk + "\\nEnvironment=NANOFETCH_PROOF_MAX_AGE_MS=" + $age + "\\n\" > /etc/systemd/system/nanofetch-parent.service.d/proof.conf"),
  "systemctl daemon-reload && systemctl restart nanofetch-parent"
]}' > "$dir/install.json"
cmd=$(aws ssm send-command --instance-ids "$instance" --document-name AWS-RunShellScript --parameters "file://$dir/install.json" --query Command.CommandId --output text)
aws ssm wait command-executed --instance-id "$instance" --command-id "$cmd" || {
  aws ssm get-command-invocation --instance-id "$instance" --command-id "$cmd" --query StandardErrorContent >&2
  exit 1
}
curl -fsS --retry 6 --retry-delay 1 --retry-all-errors "$endpoint/health" >/dev/null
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
printf '%s\n' "$vk_sha" > "$dir/vk.sha256"
printf '%s\n' "$age" > "$dir/max-age-ms"
go build -o "$dir/nanofetch-verify" ./verify
(cd ../circuits && go build -o "$dir/nitro-proof" ./cmd/nitro-proof)
cp "$(command -v "${PROVEKIT_CLI:-provekit-cli}")" "$dir/provekit-cli"
http=$(curl --max-time 360 -sS -H 'Content-Type: application/json' --data-binary "@$dir/request.json" -o "$dir/response.json" -w '%{http_code} %{time_total}' "$endpoint/observe")
echo "$http" > "$dir/http-time"
if [[ ${http%% *} != 200 ]]; then jq -c . "$dir/response.json" >&2; exit 1; fi
scripts/verify-zk.sh "$dir" live > "$dir/verified.json"
jq -r '"\(.feed) markPrice=\(.decoded.markPrice) scale=8 observedAtMs=\(.observedAtMs)"' "$dir/verified.json"
metrics=$(jq -nc --arg logs 'journalctl -u nanofetch-parent --no-pager -o cat | grep -F "nanofetch proof duration_ms=" | tail -1' \
  --arg enclave "nitro-cli describe-enclaves | jq -c '.[0] | {NumberOfCPUs,MemoryMiB}'" '{commands:["set -eu",$logs,$enclave]}')
metrics_id=$(aws ssm send-command --instance-ids "$instance" --document-name AWS-RunShellScript --parameters "$metrics" --query Command.CommandId --output text)
aws ssm wait command-executed --instance-id "$instance" --command-id "$metrics_id"
aws ssm get-command-invocation --instance-id "$instance" --command-id "$metrics_id" --query StandardOutputContent --output text > "$dir/prover-metrics"
aws ec2 describe-instances --instance-ids "$instance" --query 'Reservations[0].Instances[0].InstanceType' --output text >> "$dir/prover-metrics"
echo "Full response and verifier inputs: $dir"
