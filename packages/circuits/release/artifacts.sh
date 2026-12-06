#!/usr/bin/env bash
# Add reproducible executables to a directory from nitro-proof finalize.
set -euo pipefail
if (($# != 3)); then
  echo "usage: artifacts.sh FINALIZED_DIR TRANSCRIPT_DIR CEREMONY_SHA256" >&2
  exit 2
fi
release_dir=$(realpath "$1")
transcript_dir=$(realpath "$2")
root=$(cd "$(dirname "$0")/../../.." && pwd)
export GOTOOLCHAIN=go1.26.8
cd "$root/packages/circuits"
solc_bin=${SOLC:-solc}
"$solc_bin" --version | grep -F '0.8.30+commit.73712a01' >/dev/null
echo "$3  $release_dir/ceremony.json" | sha256sum -c -
circuit_digest=$(jq -er '.circuitSha256' "$release_dir/ceremony.json")
echo "$circuit_digest  $transcript_dir/observation.r1cs" | sha256sum -c -
cp --reflink=auto "$transcript_dir/observation.r1cs" "$release_dir/"
CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -buildvcs=false -trimpath -ldflags='-s -w' -o "$release_dir/nitro-proof" ./cmd/nitro-proof
GOOS=js GOARCH=wasm go build -buildvcs=false -trimpath -ldflags='-s -w' -o "$release_dir/verify.wasm" ./cmd/verify-wasm
cp "$(go env GOROOT)/lib/wasm/wasm_exec.js" "$release_dir/"
consumers/solana/build.sh "$release_dir/consumer.so"
# Fixed source paths keep the Solidity metadata reproducible across checkout paths.
cp consumers/evm/PriceConsumer.sol "$release_dir/"
(cd "$release_dir" && "$solc_bin" --via-ir --optimize --evm-version prague --combined-json abi,bin,bin-runtime PriceConsumer.sol Verifier.sol > evm.json)
cd "$root"
pnpm nf proof manifest --dir "$release_dir" --ceremony-sha256 "$3" --json
