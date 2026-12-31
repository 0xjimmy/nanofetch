#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
unset NANOFETCH_SVM_RELEASE_DIR
build=(cargo +1.95.0-sbpf-solana-v1.58 build --locked --target sbpf-solana-solana --release --features test-pins)
NANOFETCH_SVM_KEY_BINDING=keyset-v1 "${build[@]}"
out=target/sbpf-solana-solana/release
cp "$out/nanofetch_svm.so" "$out/nanofetch_dual.so"
NANOFETCH_SVM_KEY_BINDING=single-keccak256 "${build[@]}"
cargo test --manifest-path vm/Cargo.toml --locked -- --nocapture
