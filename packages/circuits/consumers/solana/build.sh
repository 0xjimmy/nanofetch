#!/usr/bin/env bash
set -euo pipefail
dir=$(cd "$(dirname "$0")" && pwd)
tools_dir=${SOLANA_PLATFORM_TOOLS:-"$HOME/.cache/solana/v1.58/platform-tools"}
if ! grep -q '^1e20dd0d58d5fc0fda2a882f3638a337d51df93e ' "$tools_dir/version.md"; then
  echo "Install Solana platform tools v1.58 and set SOLANA_PLATFORM_TOOLS." >&2
  exit 1
fi
export CARGO_TARGET_DIR=${CARGO_TARGET_DIR:-"$dir/target"}
export RUSTC="$tools_dir/rust/bin/rustc"
"$tools_dir/rust/bin/cargo" build --release --target sbpf-solana-solana --locked --manifest-path "$dir/Cargo.toml"
install -m 644 "$CARGO_TARGET_DIR/sbpf-solana-solana/release/nanofetch_price_consumer.so" "${1:?specify output file}"
