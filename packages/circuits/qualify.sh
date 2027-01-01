#!/usr/bin/env bash
# Run on a qualification host with the release mounted read-only.
set -euo pipefail
if (($# != 2)); then
  echo "usage: qualify.sh RELEASE_DIR MANIFEST_DIGEST < private-job.json" >&2
  exit 2
fi
dir=$(realpath "$1")
args=(--dir "$dir" --manifest-digest "$2")
cd "$(dirname "$0")"
go run ./cmd/prover check "${args[@]}"
jq -e '(.proof // .proofs["gnark-groth16-bls12381-pedersen1-v1"]).artifacts["nitro-prover"]' "$dir/manifest.json" >/dev/null
stat --printf='%n %s bytes\n' "$dir"/registration.{r1cs,pk,vk}
exec /usr/bin/time -v "$dir/nitro-prover" benchmark "${args[@]}" --attempts 100
