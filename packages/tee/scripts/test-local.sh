#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

runs="$(realpath -m ../../.tmp/local-e2e)"
mkdir -p "$runs"
out=$(mktemp -d "$runs/direct-XXXXXXXX")

if ! node ../policies/scripts/ca.ts "${NANOFETCH_CA_DATE:-latest}" >"$out/bundle.pem" 2>"$out/ca-info"; then
  cat "$out/ca-info" >&2
  exit 1
fi
read -r ca_date _ <"$out/ca-info"
ln "$out/bundle.pem" "$out/cacert-$ca_date.pem"

go build -o "$out/nanofetch-enclave" ./enclave
go build -o "$out/nanofetch-parent" ./parent
go build -tags dev_nsm -o "$out/nanofetch-verify" ./verify

cleanup() {
  if [[ -n "${parent_pid:-}" ]]; then kill "$parent_pid" 2>/dev/null || true; fi
  if [[ -n "${enclave_pid:-}" ]]; then kill "$enclave_pid" 2>/dev/null || true; fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM HUP

enclave="127.0.0.1:${NANOFETCH_LOCAL_ENCLAVE_PORT:-15000}"
proxy="127.0.0.1:${NANOFETCH_LOCAL_PROXY_PORT:-15001}"
parent="127.0.0.1:${NANOFETCH_LOCAL_HTTP_PORT:-18080}"

"$out/nanofetch-enclave" -listen-tcp "$enclave" -relay-tcp "$proxy" \
  -dev-root-out "$out/dev-nitro-root.pem" >"$out/enclave.log" 2>&1 &
enclave_pid=$!
"$out/nanofetch-parent" -listen "$parent" -enclave-tcp "$enclave" -proxy-tcp "$proxy" \
  -ca-dir "$out" >"$out/parent.log" 2>&1 &
parent_pid=$!

echo "Testing fixed feeds. Local evidence directory: $out"
curl --retry 6 --retry-delay 1 --retry-all-errors --max-time 3 -fsS "http://$parent/health" >/dev/null
pcrs=$(node -e 'const {createHash}=require("node:crypto"); console.log([0,1,2].map(i=>createHash("sha384").update("nanofetch:dev-pcr"+i).digest("hex")).join(","))')
scripts/test-observations.sh "http://$parent" "$out" "$out/nanofetch-verify" \
  --dev-nitro-root "$out/dev-nitro-root.pem" --pcrs "$pcrs"
