#!/usr/bin/env bash
set -euo pipefail

# Supply hardware evidence from the leaf and feed to optimize.
release=$(realpath -m "${1:?usage: prepare.sh NEW_RELEASE SIGNED_EVIDENCE.json}")
evidence=$(realpath -e "${2:?supply the signed observation to specialize}")
cd "$(dirname "$0")"
[[ ! -e "$release" ]] || { echo "Release already exists: $release" >&2; exit 1; }
mkdir -p "$(dirname "$release")"
work=$(mktemp -d "$(dirname "$release")/.prepare-XXXXXXXX")
trap 'rm -rf "$work"' EXIT
out="$work/release"
mkdir "$out"
cli=${PROVEKIT_CLI:-provekit-cli}
backend="$PWD/provekit"
go build -trimpath -o "$out/nitro-proof" ./cmd/nitro-proof
"$out/nitro-proof" witness-obs < "$evidence" > "$work/template.toml"
python3 "$backend/prepare.py" "$work/generic"
python3 "$backend/prepare.py" "$work/specialized" --leaf-template "$work/template.toml" --bind-policy

prepare() {
  "$cli" prepare --skip-brillig-constraints-check -p "$out/$1.pkp" -v "$out/$1.pkv" "$2"
}
prepare observation "$work/generic/observation"
prepare chain "$work/generic/chain"
prepare leaf-feed "$work/specialized/observation"

while read -r dep revision; do
  checkout="${NARGO_HOME:-$HOME/nargo}/$dep"
  [[ $(git -C "$checkout" rev-parse HEAD) == "$revision" ]]
  [[ -z $(git -C "$checkout" status --porcelain -- Nargo.toml src) ]]
done < <(jq -r '.dependencies | to_entries[] | "\(.key) \(.value)"' observation/profile.json)

export CARGO_TARGET_DIR=${CARGO_TARGET_DIR:-$backend/target}
cargo +nightly-2026-03-04 build --locked --release --manifest-path "$backend/Cargo.toml" --bin prove-worker --bin verify-proof
install -m755 "$CARGO_TARGET_DIR/release/"{prove-worker,verify-proof} "$out/"
(
  cd "$out"
  digest() { sha256sum "$1" | cut -d' ' -f1; }
  jq --slurpfile selector "$work/specialized/selector.json" \
    --arg obs "$(digest observation.pkv)" --arg chain "$(digest chain.pkv)" --arg leaf "$(digest leaf-feed.pkv)" \
    '. + {keys: {observation: $obs, chain: $chain, "leaf-feed": $leaf}, selector: $selector[0]}' \
    "$backend/../observation/profile.json" > profile.json
  ./nitro-proof prepare-chain --release "$out" --release-sha256 "$(digest profile.json)" \
    --chain-cache-dir "$out/prepared-chain" < "$evidence"
  sha256sum *.pkp *.pkv prove-worker verify-proof nitro-proof profile.json prepared-chain/*/*.proof > SHA256SUMS
)
mv -T "$out" "$release"
sha256sum "$release/profile.json"
