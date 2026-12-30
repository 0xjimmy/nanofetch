#!/usr/bin/env bash
# Run on a native Linux builder with Docker and the reviewed Nitro CLI.
set -euo pipefail
: "${NANOFETCH_RELEASE_TAG:?Set the release tag}"
: "${NANOFETCH_CA_BUNDLE:?Set the path to the reviewed PEM bundle}"
: "${NANOFETCH_CA_HASH:?Set the approved SHA-256 pin}"
: "${NANOFETCH_BUILDER:?Set the Rust musl builder image by digest}"
: "${NANOFETCH_NITRO_CLI_SHA256:?Set the approved nitro-cli executable digest}"
[[ $NANOFETCH_RELEASE_TAG =~ ^0x[0-9a-f]{64}$ && $NANOFETCH_CA_HASH =~ ^0x[0-9a-f]{64}$ ]]
[[ $NANOFETCH_BUILDER =~ ^[A-Za-z0-9./:_-]+@sha256:[0-9a-f]{64}$ ]]
[[ $NANOFETCH_NITRO_CLI_SHA256 =~ ^[0-9a-f]{64}$ ]]
[[ $(sha256sum "$(command -v nitro-cli)" | cut -d' ' -f1) == "$NANOFETCH_NITRO_CLI_SHA256" ]]
bundle=$(realpath "$NANOFETCH_CA_BUNDLE")
[[ 0x$(sha256sum "$bundle" | cut -d' ' -f1) == "$NANOFETCH_CA_HASH" ]]
case "$(uname -m)" in
  aarch64|x86_64) target="$(uname -m)-unknown-linux-musl" ;;
  *) echo "Unsupported architecture" >&2; exit 1 ;;
esac
output=$(realpath -m "${1:?Supply a new output directory}")
[[ ! -e "$output" ]]
cd "$(dirname "$0")/.."
temp=$(mktemp -d)
image="nanofetch-build:${NANOFETCH_RELEASE_TAG:2}-$$"
cleanup() { docker image rm "$image" >/dev/null 2>&1 || true; rm -rf -- "$temp"; }
trap cleanup EXIT
mkdir "$temp/input"
cp -r Cargo.toml Cargo.lock build.rs src "$temp/input"
cp "$bundle" "$temp/input/roots.pem"
for pass in 1 2; do
  work="$temp/$pass"
  mkdir -p "$work/image"
  docker run --rm --user "$(id -u):$(id -g)" --cap-drop ALL --security-opt no-new-privileges \
    -v "$temp/input:/source:ro" -v "$work:/out" -w /source \
    -e NANOFETCH_RELEASE_TAG -e NANOFETCH_CA_HASH -e NANOFETCH_CA_BUNDLE=/source/roots.pem \
    -e SOURCE_DATE_EPOCH=0 -e HOME=/tmp -e CARGO_HOME=/tmp/cargo -e CARGO_TARGET_DIR=/tmp/build \
    -e TARGET="$target" "$NANOFETCH_BUILDER" sh -ec '
      for bin in enclave parent; do
        cargo build --locked --release --target "$TARGET" --no-default-features --features "$bin" --bin nanofetch-"$bin"
        exe="/tmp/build/$TARGET/release/nanofetch-$bin"
        readelf -l "$exe" > /tmp/headers
        ! grep -q INTERP /tmp/headers || exit 1
        cp "$exe" /out/
      done'
  mv "$work/nanofetch-enclave" "$work/image/"
  printf 'FROM scratch\nCOPY nanofetch-enclave /enclave\nENTRYPOINT ["/enclave"]\n' > "$work/image/Dockerfile"
  touch -d @0 "$work/image/"*
  docker build --no-cache --build-arg SOURCE_DATE_EPOCH=0 -t "$image" "$work/image"
  nitro-cli build-enclave --docker-uri "$image" --output-file "$work/collector.eif" > "$work/build.json"
  nitro-cli describe-eif --eif-path "$work/collector.eif" | jq -eS '
    .Measurements | {PCR0,PCR1,PCR2} | select(all(.[]; test("^[0-9a-f]{96}$") and test("[1-9a-f]")))
  ' > "$work/measurements.json"
done
for file in image/nanofetch-enclave nanofetch-parent measurements.json; do
  cmp "$temp/1/$file" "$temp/2/$file"
done
mkdir -p "$output"
cp "$temp/1/"{nanofetch-parent,collector.eif,measurements.json} "$output"
(cd "$output" && sha256sum collector.eif nanofetch-parent && cat measurements.json)
