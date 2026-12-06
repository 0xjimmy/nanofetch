#!/usr/bin/env bash
set -euo pipefail
cd /opt/nanofetch
bucket=$1
archive_sha=$2
manifest_sha=$3
max_age_ms=$4
[[ $archive_sha =~ ^[a-f0-9]{64}$ && $manifest_sha =~ ^[a-f0-9]{64}$ && $max_age_ms =~ ^[1-9][0-9]*$ ]]
mkdir -p releases
target="releases/$manifest_sha"
temp=$(mktemp -d releases/.install-XXXXXXXX)
trap 'rm -rf "$temp"' EXIT
if [[ ! -d $target ]]; then
  aws s3 cp "s3://$bucket/zk/$archive_sha.tgz" "$temp/archive" --only-show-errors
  echo "$archive_sha  $temp/archive" | sha256sum -c -
  tar -xzf "$temp/archive" -C "$temp"
  rm "$temp/archive"
  echo "$manifest_sha  $temp/manifest.json" | sha256sum -c -
  chmod 755 "$temp/nitro-proof"
  mv -T "$temp" "$target"
fi
# Recheck a cached installation before executing any of its files.
echo "$manifest_sha  $target/manifest.json" | sha256sum -c -
for name in nitro-proof observation.r1cs observation.pk observation.vk; do
  digest=$(jq -er --arg name "$name" '.sha256[$name]' "$target/manifest.json")
  [[ $digest =~ ^[a-f0-9]{64}$ ]]
  echo "$digest  $target/$name" | sha256sum -c -
done
ln -s "$target" "$temp-link"
trap 'rm -rf "$temp"; rm -f "$temp-link"' EXIT
# The first install can have a directory at the service path.
if [[ -d proof && ! -L proof ]]; then mv proof "releases/saved-$(date +%s%N)"; fi
mv -Tf "$temp-link" proof
cat >proof.env <<ENV
NANOFETCH_PROOF_DIR=/opt/nanofetch/proof
NANOFETCH_MANIFEST_SHA256=$manifest_sha
NANOFETCH_MEASUREMENTS=/opt/nanofetch/approved-measurements.json
NANOFETCH_PROOF_MAX_AGE_MS=$max_age_ms
ENV
install -m 644 src/build/nanofetch-prover.service /etc/systemd/system/
mkdir -p /etc/systemd/system/nanofetch-parent.service.d
printf '[Service]\nEnvironmentFile=/opt/nanofetch/proof.env\n' > /etc/systemd/system/nanofetch-parent.service.d/proof.conf
systemctl daemon-reload
systemctl enable nanofetch-prover
systemctl restart nanofetch-prover nanofetch-parent
