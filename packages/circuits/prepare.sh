#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")"
export PATH="$HOME/.bb:$HOME/.nargo/bin:$PATH"

release=${1:-"$PWD/target/release"}
release=$(realpath -m "$release")
if [[ -e "$release" ]]; then echo "Release directory already exists: $release" >&2; exit 1; fi
mkdir -p "$(dirname "$release")"
tmp=$(mktemp -d "$(dirname "$release")/.prepare-XXXXXXXX")
trap 'rm -rf "$tmp"' EXIT

bb_bin=${BB_BIN:-$(command -v bb)}
noir_exec=${NOIR_EXECUTE_BIN:-$(command -v noir-execute)}

nargo_version=$(nargo --version)
grep -Fxq 'nargo version = 1.0.0' <<< "$nargo_version"
bb_version=$("$bb_bin" --version)
[[ "$bb_version" == "6.0.0" ]] || { echo "Expected Barretenberg 6.0.0, got $bb_version" >&2; exit 1; }
noir_version=$("$noir_exec" --version)
[[ "$noir_version" == "noir-execute version = 1.0.0" ]] || { echo "Expected noir-execute 1.0.0, got $noir_version" >&2; exit 1; }

nargo check --workspace
nargo test --workspace

nargo_home=${NARGO_HOME:-"$HOME/nargo"}
while read -r dep revision; do
  checkout="$nargo_home/$dep"
  [[ $(git -C "$checkout" rev-parse HEAD) == "$revision" ]]
  [[ -z $(git -C "$checkout" status --porcelain -- Nargo.toml src) ]]
done < <(jq -r '.dependencies | to_entries[] | "\(.key) \(.value)"' observation/profile.json)

for pkg in nitro_observation nitro_chain; do
  nargo compile --package "$pkg" --force
  cp "target/$pkg.json" "$tmp/$pkg.json"
  vk_dir="$tmp/vk-$pkg"
  mkdir -p "$vk_dir"
  "$bb_bin" write_vk -b "$tmp/$pkg.json" -t evm -o "$vk_dir"
  mv "$vk_dir/vk" "$tmp/$pkg.vk"
  rm -rf "$vk_dir"
done

"$bb_bin" write_solidity_verifier -k "$tmp/nitro_observation.vk" -t evm --optimized -o "$tmp/ObservationVerifier.sol"
"$bb_bin" write_solidity_verifier -k "$tmp/nitro_chain.vk" -t evm --optimized -o "$tmp/ChainVerifier.sol"

install -m 755 "$bb_bin" "$tmp/bb"
install -m 755 "$noir_exec" "$tmp/noir-execute"

export GOOS=linux GOARCH=amd64 CGO_ENABLED=0
go build -trimpath -o "$tmp/nitro-proof" ./cmd/nitro-proof

cp observation/profile.json "$tmp/"
(cd "$tmp" && sha256sum nitro_observation.json nitro_observation.vk nitro_chain.json nitro_chain.vk \
  ObservationVerifier.sol ChainVerifier.sol bb noir-execute nitro-proof profile.json > SHA256SUMS)
mv -T "$tmp" "$release"
echo "$release"
