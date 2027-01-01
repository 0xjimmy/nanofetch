#!/usr/bin/env bash
set -euo pipefail
cd packages/tee
bash -n deploy/host.sh
bash -n deploy/build.sh
cargo fmt --check
cargo test --locked --no-default-features --features parent
cargo test --locked --no-default-features --features enclave

parent=$(cargo tree --locked --no-default-features --features parent -e normal)
if grep -E 'blst |ml-dsa |rustls |aws-nitro-enclaves-nsm-api ' <<< "$parent"; then
  echo "Parent includes measured dependencies" >&2
  exit 1
fi
