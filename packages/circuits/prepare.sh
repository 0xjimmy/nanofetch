#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")"
release=${1:-"$PWD/target/release"}
release=$(realpath -m "$release")
if [[ -e "$release" ]]; then echo "Release directory already exists: $release" >&2; exit 1; fi
mkdir -p "$(dirname "$release")"
tmp=$(mktemp -d "$(dirname "$release")/.prepare-XXXXXXXX")
trap 'rm -rf "$tmp"' EXIT
nargo_version=$(nargo --version)
grep -Fxq 'nargo version = 1.0.0-beta.26' <<< "$nargo_version"
nargo check --package nitro_observation
while read -r dep revision; do
  checkout="$HOME/nargo/$dep"
  [[ $(git -C "$checkout" rev-parse HEAD) == "$revision" ]]
  [[ -z $(git -C "$checkout" status --porcelain -- Nargo.toml src) ]]
done < <(jq -r '.dependencies | to_entries[] | "\(.key) \(.value)"' observation/profile.json)
# Use the pinned backend for preparation. The EC2 executable can be a separate
# build of the same version for Amazon Linux 2023 on x86-64.
tools_dir=${PROVEKIT_INSTALL_ROOT:-"${XDG_CACHE_HOME:-$HOME/.cache}/nanofetch/provekit-1.0.3"}
cargo +nightly-2026-03-04 install --locked --root "$tools_dir" --version '=1.0.3' provekit-cli
"$tools_dir/bin/provekit-cli" prepare . --package nitro_observation --force --pkp "$tmp/observation.pkp" --pkv "$tmp/observation.pkv"
if [[ -n "${NANOFETCH_EC2_PROVEKIT:-}" ]]; then
  install -m 755 "$NANOFETCH_EC2_PROVEKIT" "$tmp/provekit-cli"
else
  docker buildx build --platform linux/amd64 --output "type=local,dest=$tmp" build
fi
export GOOS=linux GOARCH=amd64 CGO_ENABLED=0
go build -trimpath -o "$tmp/nitro-proof" ./cmd/nitro-proof
(cd ../tee && go build -trimpath -o "$(realpath -m "$tmp")/nanofetch-verify" ./verify)
cp ../tee/measurements.json observation/profile.json "$tmp/"
(cd "$tmp" && sha256sum observation.pk{p,v} provekit-cli nitro-proof nanofetch-verify measurements.json profile.json > SHA256SUMS)
mv -T "$tmp" "$release"
echo "$release"
