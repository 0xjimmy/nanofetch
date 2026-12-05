#!/usr/bin/env bash
set -euo pipefail
endpoint=$1
dir="$2/zk"
instance=$3
bucket=$4
release=$5
age=${NANOFETCH_PROOF_MAX_AGE_MS:-60000}
[[ $age =~ ^[1-9][0-9]*$ ]] || { echo 'Invalid proof freshness window' >&2; exit 1; }
mkdir -p "$dir"
(cd "$release" && sha256sum -c SHA256SUMS)
pin=$(sha256sum "$release/profile.json" | cut -d' ' -f1)
tar -C "$release" -czf "$dir/release.tgz" prepared-chain profile.json SHA256SUMS nitro-proof prove-worker verify-proof \
  {chain,observation,leaf-feed}.{pkp,pkv}
sha=$(sha256sum "$dir/release.tgz" | cut -d' ' -f1)
aws s3 cp "$dir/release.tgz" "s3://$bucket/zk/$sha.tgz" --only-show-errors

# Keep the running release intact until the replacement passes its checks.
remote="/opt/nanofetch/proof/$sha"
socket=/run/nanofetch-prover/prover.sock
unit=$(cat <<UNIT
[Unit]
Description=NanoFetch resident ProveKit worker
[Service]
RuntimeDirectory=nanofetch-prover
RuntimeDirectoryMode=0700
UMask=0077
ExecStartPre=-/bin/rm -f $socket
ExecStart=$remote/prove-worker --serve $remote $socket
Restart=on-failure
[Install]
WantedBy=multi-user.target
UNIT
)
config=$(cat <<CONFIG
[Unit]
Requires=nanofetch-prover.service
After=nanofetch-prover.service
[Service]
StateDirectory=nanofetch-chain
StateDirectoryMode=0700
Environment=NANOFETCH_PROOF_CACHE_DIR=/var/lib/nanofetch-chain
Environment=NANOFETCH_PROOF_DIR=$remote
Environment=NANOFETCH_PROOF_RELEASE_SHA256=$pin
Environment=NANOFETCH_PROVER_SOCKET=$socket
Environment=NANOFETCH_MEASUREMENTS=/opt/nanofetch/measurements.json
Environment=NANOFETCH_PROOF_MAX_AGE_MS=$age
CONFIG
)
jq -n --arg pin "$pin" --arg path "$remote" --arg uri "s3://$bucket/zk/$sha.tgz" --arg sha "$sha" --arg unit "$unit" --arg config "$config" '{commands:[
  "set -eu",
  ("install -d -m 755 "+$path+" && cd "+$path),
  ("aws s3 cp "+$uri+" release.tgz --only-show-errors"),
  ("echo "+$sha+"  release.tgz | sha256sum -c -"),
  "tar -xzf release.tgz && sha256sum -c SHA256SUMS",
  ("./nitro-proof check-release --release . --release-sha256 "+$pin),
  "mkdir -p /etc/systemd/system/nanofetch-parent.service.d",
  ("printf \"%s\\n\" "+($unit|@sh)+" > /etc/systemd/system/nanofetch-prover.service"),
  ("printf \"%s\\n\" "+($config|@sh)+" > /etc/systemd/system/nanofetch-parent.service.d/proof.conf"),
  "systemctl daemon-reload && systemctl enable nanofetch-prover && systemctl restart nanofetch-prover",
  "for i in $(seq 1 60); do test ! -S /run/nanofetch-prover/prover.sock || break; sleep 1; done; test -S /run/nanofetch-prover/prover.sock",
  "systemctl restart nanofetch-parent"
]}' > "$dir/install.json"
cmd=$(aws ssm send-command --instance-ids "$instance" --document-name AWS-RunShellScript --parameters "file://$dir/install.json" --query Command.CommandId --output text)
aws ssm wait command-executed --instance-id "$instance" --command-id "$cmd" || {
  aws ssm get-command-invocation --instance-id "$instance" --command-id "$cmd" --query StandardErrorContent >&2
  exit 1
}
curl -fsS --retry 6 --retry-delay 1 --retry-all-errors "$endpoint/health" | jq -e '.ok == true and .zkEnabled == true' >/dev/null
printf '%s\n' "$pin" > "$dir/release.sha256"
printf '%s\n' "$age" > "$dir/max-age-ms"
