#!/usr/bin/env bash
# Called by SSM after it verifies the source archive on a fresh demo host.
set -euo pipefail
cd /opt/nanofetch/src
source /opt/nanofetch/config.env
for profile in /etc/profile.d/*nitro*.sh; do
  if [[ -f "$profile" ]]; then source "$profile"; fi
done
export NITRO_CLI_ARTIFACTS="${NITRO_CLI_ARTIFACTS:-/opt/nanofetch/nitro-artifacts}"
export NITRO_CLI_BLOBS="${NITRO_CLI_BLOBS:-/usr/share/nitro_enclaves/blobs}"
mkdir -p "$NITRO_CLI_ARTIFACTS"
aws s3 sync "s3://$NANOFETCH_ARTIFACT_BUCKET/policies" /opt/nanofetch/policies --only-show-errors
for target in enclave parent; do
  if ! docker build --platform linux/amd64 -f build/Dockerfile --target "$target" \
     -t "nanofetch-$target:demo" . >"/var/log/nanofetch-build-$target.log" 2>&1; then
    tail -40 "/var/log/nanofetch-build-$target.log" >&2
    exit 1
  fi
done
nitro-cli build-enclave --docker-uri nanofetch-enclave:demo \
  --output-file /opt/nanofetch/enclave.eif >/opt/nanofetch/measurements.json
nitro-cli --version
sha256sum "$NITRO_CLI_ARTIFACTS"/{bootstrap,customer}-initrd.img-initrd.img
container=$(docker create nanofetch-parent:demo)
docker cp "$container:/parent" /opt/nanofetch/nanofetch-parent
docker rm "$container" >/dev/null

cat > /etc/systemd/system/nanofetch-enclave.service <<'UNIT'
[Unit]
Description=NanoFetch Nitro enclave
Requires=nitro-enclaves-allocator.service
After=nitro-enclaves-allocator.service
[Service]
EnvironmentFile=/opt/nanofetch/config.env
ExecStart=/usr/bin/bash /opt/nanofetch/src/build/run-enclave.sh
ExecStop=-/usr/bin/nitro-cli terminate-enclave --enclave-name nanofetch
Restart=always
RestartSec=2
[Install]
WantedBy=multi-user.target
UNIT
cat > /etc/systemd/system/nanofetch-parent.service <<'UNIT'
[Unit]
Description=NanoFetch HTTP API and virtual socket relay
Wants=nanofetch-enclave.service
After=nanofetch-enclave.service network-online.target
[Service]
EnvironmentFile=/opt/nanofetch/config.env
ExecStart=/opt/nanofetch/nanofetch-parent -listen 0.0.0.0:${NANOFETCH_PARENT_PORT} -enclave-cid 16 -policies-dir /opt/nanofetch/policies/feeds -ca-dir /opt/nanofetch/policies/ca
Restart=on-failure
[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable --now nanofetch-enclave.service nanofetch-parent.service
ready() {
  curl --retry 30 --retry-delay 1 --retry-all-errors --connect-timeout 2 --max-time 5 \
    -fsS "http://127.0.0.1:$NANOFETCH_PARENT_PORT/health" >/dev/null
}
ready
if [[ "${1:-}" == test ]]; then
  first=$(nitro-cli describe-enclaves | jq -er '.[] | select(.EnclaveName=="nanofetch") | .EnclaveID')
  nitro-cli terminate-enclave --enclave-id "$first"
  ready
  second=$(nitro-cli describe-enclaves | jq -er '.[] | select(.EnclaveName=="nanofetch") | .EnclaveID')
  [[ "$second" != "$first" ]]
  echo 'The replacement enclave is ready.'
fi
echo '===MEASUREMENTS_JSON_BEGIN==='
cat /opt/nanofetch/measurements.json
echo '===MEASUREMENTS_JSON_END==='
