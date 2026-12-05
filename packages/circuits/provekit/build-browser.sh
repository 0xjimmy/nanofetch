#!/usr/bin/env bash
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
out=$(realpath -m "${1:?usage: build-browser.sh NEW_DIRECTORY}")
toolchain=nightly-2026-03-04
commit=00cbd7daba13e6ee1ee05d0b4a096a9ea0427ac4
sponge_hash=36fae7879976a7da05091f70da9652465b0dbba51adb8ae8e71731b1d47d047d
if [[ $(wasm-bindgen --version) != "wasm-bindgen 0.2.113" ]]; then
  echo "Install wasm-bindgen-cli 0.2.113." >&2
  exit 1
fi
mkdir "$out"
cd "$out"
git init --quiet upstream
git -C upstream fetch --quiet --depth 1 https://github.com/worldfnd/ProveKit.git "$commit"
git -C upstream checkout --quiet --detach "$commit"
git -C upstream apply "$here/prepare-browser-verifier.patch"
curl -fsSL https://static.crates.io/crates/provekit-spongefish/provekit-spongefish-0.2.0.crate -o spongefish.crate
echo "$sponge_hash  spongefish.crate" | sha256sum -c
tar xzf spongefish.crate
patch -s -d provekit-spongefish-0.2.0 -p1 < "$here/spongefish-transcript-u64.patch"
cd upstream
# Only this registry package changes to a local source. Keep every dependency version pinned.
python3 - "$sponge_hash" <<'PY'
from pathlib import Path
import sys
p = Path("Cargo.lock")
s = p.read_text()
entry = 'name = "provekit-spongefish"\nversion = "0.2.0"\n'
registry = 'source = "registry+https://github.com/rust-lang/crates.io-index"\n'
expected = entry + registry + f'checksum = "{sys.argv[1]}"\n'
if s.count(expected) != 1:
    raise ValueError("unexpected spongefish lock entry")
p.write_text(s.replace(expected, entry))
PY
export CARGO_TARGET_DIR=${CARGO_TARGET_DIR:-$out/target}
cargo "+$toolchain" --config 'patch.crates-io.provekit-spongefish.path="../provekit-spongefish-0.2.0"' \
  build --locked --release --target wasm32-unknown-unknown -Z build-std=panic_abort,std \
  -p provekit-wasm --features wasm-bindgen-rayon/no-bundler
wasm-bindgen --target web --out-dir "$out/pkg" "$CARGO_TARGET_DIR/wasm32-unknown-unknown/release/provekit_wasm.wasm"
cp "$here/browser/verify.mjs" "$here/browser/smoke.mjs" "$out/pkg/"
(cd "$here/.." && GOOS=js GOARCH=wasm go build -trimpath -o "$out/pkg/statement.wasm" ./cmd/browser-statement)
cp "$(go env GOROOT)/lib/wasm/wasm_exec.js" "$out/pkg/"
