#!/usr/bin/env bash
# Install the pinned proof release after the caller checks the enclave PCRs.
set -euo pipefail
endpoint=$1
out=$2
instance=$3
bucket=$4
release_dir=$5
measurements=$6
age=${NANOFETCH_PROOF_MAX_AGE_MS:-60000}
[[ $age =~ ^[1-9][0-9]*$ ]] || { echo 'Invalid proof freshness window' >&2; exit 1; }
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
printf '%s\n' "$vk_sha" > "$dir/vk.sha256"
printf '%s\n' "$age" > "$dir/max-age-ms"
