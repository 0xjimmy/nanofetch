#!/usr/bin/env bash
# Build the Linux prover and print input and output hashes for independent checks.
set -euo pipefail
runner=gnark-cpu
if [[ ${1:-} == --runner && $# -ge 2 ]]; then
  runner=$2
  shift 2
fi
if (($# != 3)) || [[ $runner != gnark-cpu && $runner != gnark-icicle ]] || [[ ! $3 =~ ^[a-f0-9]{64}$ ]]; then
  echo "usage: artifacts.sh [--runner gnark-cpu|gnark-icicle] FINALIZED_DIR TRANSCRIPT_DIR CEREMONY_SHA256" >&2
  exit 2
fi
release_dir=$(realpath "$1")
transcript_dir=$(realpath "$2")
cd "$(dirname "$0")/.."
for dir in "$transcript_dir" "$release_dir"; do
  (cd "$dir" && printf '%s  ceremony.json\n' "$3" | sha256sum --check -)
done
circuit=$(jq -er '.circuitSha256 | select(test("^[a-f0-9]{64}$"))' "$release_dir/ceremony.json")
for dir in "$transcript_dir" "$release_dir"; do
  (cd "$dir" && printf '%s  registration.r1cs\n' "$circuit" | sha256sum --check -)
done
export GOTOOLCHAIN=go1.26.8 CGO_ENABLED=0 GOOS=linux GOARCH=amd64 GOAMD64=v1
extra=()
if [[ $runner == gnark-icicle ]]; then
  bash release/icicle.sh "$release_dir"
  extra+=(icicle-backend.tar.gz)
else
  go build -mod=readonly -buildvcs=false -trimpath -ldflags='-s -w' -o "$release_dir/nitro-prover" ./cmd/prover
fi
cd "$release_dir"
sha256sum ceremony.json registration.{r1cs,pk,pk.raw,vk} compact.key vk.json Verifier.sol nitro-prover "${extra[@]}"
