#!/usr/bin/env bash
set -euo pipefail
umask 077

cd "$(dirname "$0")"
case "${1:-}" in
  witness|proof) mode=$1 ;;
  *) echo "Usage: $0 witness|proof" >&2; exit 2 ;;
esac

nargo_version=$(nargo --version)
if ! grep -Fxq 'nargo version = 1.0.0-beta.26' <<< "$nargo_version"; then
  echo 'Install Nargo 1.0.0-beta.26 for this circuit.' >&2
  exit 1
fi

mkdir -p target
run=$(mktemp -d "$PWD/target/qualification.XXXXXXXX")
echo "Qualification files: $run"

fixture() {
  (cd ../tee && go run ../circuits/testdata/fixture.go -signature "$1") > "$run/$1.toml"
}

fixture recorded
if [[ $mode == witness ]]; then
  fixture equivalent
  fixture invalid
  for form in recorded equivalent; do
    nargo execute --package nitro_es384 --prover-name "$run/$form.toml"
  done
  if nargo execute --package nitro_es384 --prover-name "$run/invalid.toml" > "$run/invalid.log" 2>&1; then
    echo 'The circuit accepted the damaged signature.' >&2
    exit 1
  fi
  if ! grep -Fq "Cannot satisfy constraint" "$run/invalid.log"; then
    cat "$run/invalid.log" >&2
    exit 1
  fi
  echo 'The damaged signature failed its constraint.'
else
  # The CLI has no version flag. Cargo checks the pinned installation.
  tools_dir=${PROVEKIT_INSTALL_ROOT:-"${XDG_CACHE_HOME:-$HOME/.cache}/nanofetch/provekit-1.0.3"}
  cargo +nightly-2026-03-04 install --locked --root "$tools_dir" --version '=1.0.3' provekit-cli
  prover="$tools_dir/bin/provekit-cli"
  "$prover" prepare . --package nitro_es384 --pkp "$run/signature.pkp" --pkv "$run/signature.pkv"
  "$prover" prove -p "$run/signature.pkp" -i "$run/recorded.toml" -o "$run/signature.np"
  "$prover" verify -v "$run/signature.pkv" --proof "$run/signature.np"
  wc -c "$run/signature.np"
fi
