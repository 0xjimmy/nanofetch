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
aws s3 sync "s3://$NANOFETCH_ARTIFACT_BUCKET/policies" /opt/nanofetch/policies --delete --only-show-errors

src_sha=""
if [[ -f /opt/nanofetch/tee-src.tar.gz ]]; then
  src_sha=$(sha256sum /opt/nanofetch/tee-src.tar.gz | cut -d' ' -f1)
fi
prev_sha=$(cat /opt/nanofetch/.installed-src-sha256 2>/dev/null || true)

if [[ -z "$src_sha" || "$src_sha" != "$prev_sha" || ! -f /opt/nanofetch/enclave.eif || ! -x /opt/nanofetch/nanofetch-parent || "${1:-}" == test ]]; then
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
  docker image prune -af >/dev/null 2>&1 || true
  docker builder prune -af >/dev/null 2>&1 || true
  if [[ -n "$src_sha" ]]; then
    printf '%s\n' "$src_sha" > /opt/nanofetch/.installed-src-sha256
  fi
fi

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
install -m 644 build/nanofetch-parent.service /etc/systemd/system/nanofetch-parent.service
systemctl daemon-reload
systemctl enable nanofetch-enclave.service nanofetch-parent.service
if [[ -n "$src_sha" && "$src_sha" == "$prev_sha" && "${1:-}" != test ]] && systemctl is-active --quiet nanofetch-enclave.service; then
  systemctl restart nanofetch-parent.service
else
  systemctl restart nanofetch-enclave.service nanofetch-parent.service
fi
ready() {
  local auth_args=()
  if [[ -f /opt/nanofetch/prover-token.env ]]; then
    local token
    token=$(sed -n 's/^NANOFETCH_PROVER_TOKEN=//p' /opt/nanofetch/prover-token.env | tail -n1)
    if [[ -n "$token" ]]; then
      auth_args=(-H "Authorization: Bearer $token")
    fi
  fi
  curl --retry 30 --retry-delay 1 --retry-all-errors --connect-timeout 2 --max-time 5 \
    "${auth_args[@]}" -fsS "http://127.0.0.1:$NANOFETCH_PARENT_PORT/health" >/dev/null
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
