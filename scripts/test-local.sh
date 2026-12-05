#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

mkdir -p "$ROOT_DIR/.tmp/local-e2e"
TMP_RUN=$(mktemp -d "$ROOT_DIR/.tmp/local-e2e/direct-XXXXXXXX")
BIN_DIR="$TMP_RUN/bin"
mkdir -p "$BIN_DIR"

echo "==> 1. Running offline workspace checks..."
pnpm check

CA_DIR="$(mktemp -d)"
cleanup() {
  if [[ -n "${PARENT_PID:-}" ]]; then kill "$PARENT_PID" 2>/dev/null || true; fi
  if [[ -n "${ENCLAVE_PID:-}" ]]; then kill "$ENCLAVE_PID" 2>/dev/null || true; fi
  rm -rf -- "$CA_DIR"
}
trap cleanup EXIT
echo "==> 2. Fetching the HTTPS CA bundle..."
if ! node packages/policies/scripts/ca.ts latest >"$CA_DIR/bundle.pem" 2>"$CA_DIR/info"; then
  cat "$CA_DIR/info" >&2
  exit 1
fi
read -r CA_DATE CA_HASH <"$CA_DIR/info"
CA_PEM="$CA_DIR/cacert-$CA_DATE.pem"
mv "$CA_DIR/bundle.pem" "$CA_PEM"
echo "    Pinned CA bundle: date=${CA_DATE}, path=${CA_PEM}"

echo ""
echo "==> 3. Building local (!nitro) Go binaries (enclave, parent, verify)..."
(
  cd "$ROOT_DIR/packages/tee"
  go build -o "$BIN_DIR/nanofetch-enclave" ./enclave
  go build -o "$BIN_DIR/nanofetch-parent" ./parent
  go build -tags dev_nsm -o "$BIN_DIR/nanofetch-verify" ./verify
)

ENCLAVE_PORT="${NANOFETCH_LOCAL_ENCLAVE_PORT:-15000}"
PROXY_PORT="${NANOFETCH_LOCAL_PROXY_PORT:-15001}"
HTTP_PORT="${NANOFETCH_LOCAL_HTTP_PORT:-18080}"
DEV_ROOT_PEM="$TMP_RUN/dev-nitro-root.pem"


echo ""
echo "==> 4. Starting local enclave and parent (real outbound TLS 1.3 + public-IP proxy check)..."
"$BIN_DIR/nanofetch-enclave" \
  -listen-tcp "127.0.0.1:${ENCLAVE_PORT}" \
  -relay-tcp "127.0.0.1:${PROXY_PORT}" \
  -dev-root-out "$DEV_ROOT_PEM" >"$TMP_RUN/enclave.log" 2>&1 &
ENCLAVE_PID=$!

"$BIN_DIR/nanofetch-parent" \
  -listen "127.0.0.1:${HTTP_PORT}" \
  -enclave-tcp "127.0.0.1:${ENCLAVE_PORT}" \
  -proxy-tcp "127.0.0.1:${PROXY_PORT}" \
  -policies-dir "$ROOT_DIR/packages/policies/feeds" \
  -ca-dir "$CA_DIR" >"$TMP_RUN/parent.log" 2>&1 &
PARENT_PID=$!

for _ in {1..30}; do
  if curl -fsSL "http://127.0.0.1:${HTTP_PORT}/health" >/dev/null 2>&1; then
    break
  fi
  sleep 0.2
done
curl -fsSL "http://127.0.0.1:${HTTP_PORT}/health" >/dev/null

cp "$CA_DIR/info" "$TMP_RUN/ca-info"
cp "$CA_PEM" "$TMP_RUN/bundle.pem"
PCRS=$(node -e 'const {createHash}=require("node:crypto"); console.log([0,1,2].map(i=>createHash("sha384").update("nanofetch:dev-pcr"+i).digest("hex")).join(","))')
echo "Testing fixed feeds. Local evidence directory: $TMP_RUN"
scripts/test-observations.sh "http://127.0.0.1:$HTTP_PORT" "$TMP_RUN" "$BIN_DIR/nanofetch-verify" \
  --dev-nitro-root "$DEV_ROOT_PEM" --pcrs "$PCRS"
