#!/usr/bin/env bash
# Generate fresh proofs on the qualification machine. Export only public test files.
set -euo pipefail
root=$(cd "$(dirname "$0")/../.." && pwd)
cd "$root"
export GOTOOLCHAIN=go1.26.8
mkdir -p .tmp
export NANOFETCH_HARDWARE_TEST_DIR
NANOFETCH_HARDWARE_TEST_DIR=$(mktemp -d "$root/.tmp/proof-qualification.XXXXXXXX")
if jq -e '.trust.proofRelease | [.vkSha256, .manifestSha256, .url] | any(. != "")' nanofetch.config.json >/dev/null; then
  release=$(pnpm nf proof fetch --json)
  export NANOFETCH_QUALIFICATION_RELEASE NANOFETCH_MANIFEST_SHA256
  NANOFETCH_QUALIFICATION_RELEASE=$(jq -er .dir <<<"$release")
  NANOFETCH_MANIFEST_SHA256=$(jq -er .trust.proofRelease.manifestSha256 nanofetch.config.json)
fi
cd packages/circuits
CGO_ENABLED=0 go test -trimpath -count=1 -v -tags qualification -timeout 115m -run '^TestFullProof$' ./proof
printf 'Public qualification files: %s\n' "$NANOFETCH_HARDWARE_TEST_DIR"
