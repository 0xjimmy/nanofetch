#!/usr/bin/env bash
set -euo pipefail
[[ -d packages/contracts/evm/node_modules ]] || npm --prefix packages/contracts/evm ci --prefer-offline --no-audit --no-fund
npm --prefix packages/contracts/evm test
cargo test --manifest-path packages/contracts/svm/Cargo.toml --locked
cargo test --manifest-path packages/contracts/stellar/Cargo.toml --locked
(cd packages/contracts/stellar/demo && bun install --frozen-lockfile && bun run tsc && bun test)
