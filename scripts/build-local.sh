#!/usr/bin/env bash
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
cd "$root"
export GOTOOLCHAIN=go1.26.8
pnpm --dir packages/service build:worker
pnpm --dir packages/service build:web
mkdir -p .tmp/build
dir=$(mktemp -d "$root/.tmp/build/linux-amd64.XXXXXXXX")
cp -R packages/service/web/dist "$dir/web"
cp packages/service/.tmp/worker.mjs "$dir/"
(
  cd packages/tee
  export CGO_ENABLED=0 GOOS=linux GOARCH=amd64
  go build -trimpath -buildvcs=false -tags nitro -ldflags='-s -w -buildid=' -o "$dir/parent" ./parent
  go build -trimpath -buildvcs=false -tags nitro -ldflags='-s -w -buildid=' -o "$dir/enclave" ./enclave
)
cd packages/circuits
CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -buildvcs=false -ldflags='-s -w' -o "$dir/nitro-proof" ./cmd/nitro-proof
GOOS=js GOARCH=wasm go build -trimpath -buildvcs=false -ldflags='-s -w' -o "$dir/verify.wasm" ./cmd/verify-wasm
cp "$(go env GOROOT)/lib/wasm/wasm_exec.js" "$dir/"
(cd "$dir" && find . -type f ! -name SHA256SUMS -print0 | LC_ALL=C sort -z | xargs -0 sha256sum > SHA256SUMS)
printf 'Build files and SHA256SUMS: %s\n' "$dir"
