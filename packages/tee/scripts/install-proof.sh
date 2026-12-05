#!/usr/bin/env bash
# Install the pinned Barretenberg proof release after the caller checks the enclave PCRs.
set -euo pipefail
endpoint=$1
out=$2
instance=$3
bucket=$4
release_dir=$5
age=${NANOFETCH_PROOF_MAX_AGE_MS:-60000}
[[ $age =~ ^[1-9][0-9]*$ ]] || { echo 'Invalid proof freshness window' >&2; exit 1; }

dir="$out/zk"
mkdir -p "$dir"
(cd "$release_dir" && sha256sum -c SHA256SUMS)

obs_vk_sha=$(sha256sum "$release_dir/nitro_observation.vk" | cut -f1 -d' ')
chain_vk_sha=$(sha256sum "$release_dir/nitro_chain.vk" | cut -f1 -d' ')

tar -C "$release_dir" -czf "$dir/release.tgz" \
  nitro_observation.json nitro_observation.vk \
  nitro_chain.json nitro_chain.vk \
  ObservationVerifier.sol ChainVerifier.sol \
  bb noir-execute nitro-proof profile.json SHA256SUMS
sha=$(sha256sum "$dir/release.tgz" | cut -f1 -d' ')
aws s3 cp "$dir/release.tgz" "s3://$bucket/zk/release.tgz" --only-show-errors

jq -n --arg bucket "$bucket" --arg sha "$sha" --arg obs_vk "$obs_vk_sha" --arg chain_vk "$chain_vk_sha" --arg age "$age" '{executionTimeout:["600"],commands:[
  "set -eu",
  "install -d -m 755 /opt/nanofetch/proof",
  "cd /opt/nanofetch/proof",
  ("aws s3 cp s3://" + $bucket + "/zk/release.tgz release.tgz --only-show-errors"),
  ("echo " + $sha + "  release.tgz | sha256sum -c -"),
  "tar -xzf release.tgz",
  "sha256sum -c SHA256SUMS",
  "./bb --version | grep -Fxq 6.0.0",
  "./noir-execute --version | grep -Fxq \"noir-execute version = 1.0.0\"",
  "warmup=$(mktemp -d); trap '\''rm -rf \"$warmup\"'\'' EXIT",
  "HOME=/opt/nanofetch ./bb write_vk -b nitro_observation.json -t evm -o \"$warmup\"",
  "cmp \"$warmup/vk\" nitro_observation.vk",
  "HOME=/opt/nanofetch ./bb write_vk -b nitro_chain.json -t evm -o \"$warmup\"",
  "cmp \"$warmup/vk\" nitro_chain.vk",
  "mkdir -p /etc/systemd/system/nanofetch-parent.service.d",
  ("printf \"[Service]\\nEnvironment=HOME=/opt/nanofetch\\nEnvironment=NANOFETCH_PROOF_DIR=/opt/nanofetch/proof\\nEnvironment=NANOFETCH_PROOF_OBS_VK_SHA256=" + $obs_vk + "\\nEnvironment=NANOFETCH_PROOF_CHAIN_VK_SHA256=" + $chain_vk + "\\nEnvironment=NANOFETCH_MEASUREMENTS=/opt/nanofetch/measurements.json\\nEnvironment=NANOFETCH_PROOF_MAX_AGE_MS=" + $age + "\\n\" > /etc/systemd/system/nanofetch-parent.service.d/proof.conf"),
  "systemctl daemon-reload && systemctl restart nanofetch-parent"
]}' > "$dir/install.json"

cmd=$(aws ssm send-command --instance-ids "$instance" --document-name AWS-RunShellScript --parameters "file://$dir/install.json" --query Command.CommandId --output text)
deadline=$((SECONDS+620))
while :; do
  if aws ssm get-command-invocation --instance-id "$instance" --command-id "$cmd" \
      --output json >"$dir/install-result.json" 2>"$dir/install-error.log"; then
    case "$(jq -r .Status "$dir/install-result.json")" in
      Success) break ;;
      Pending|InProgress|Delayed) ;;
      *) jq -r '.Status, .StandardErrorContent, .StandardOutputContent' "$dir/install-result.json" >&2; exit 1 ;;
    esac
  elif ! grep -q 'InvocationDoesNotExist' "$dir/install-error.log"; then
    cat "$dir/install-error.log" >&2
    exit 1
  fi
  if (( SECONDS >= deadline )); then echo 'Timed out installing the proof release' >&2; exit 1; fi
  sleep 5
done
curl -fsS --retry 6 --retry-delay 1 --retry-all-errors "$endpoint/health" | jq -e '.ok == true and .zkEnabled == true' >/dev/null
printf '%s\n' "$obs_vk_sha" > "$dir/obs-vk.sha256"
printf '%s\n' "$chain_vk_sha" > "$dir/chain-vk.sha256"
printf '%s\n' "$age" > "$dir/max-age-ms"
