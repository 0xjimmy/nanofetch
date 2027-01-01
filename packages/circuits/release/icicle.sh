#!/usr/bin/env bash
# Shared by artifacts.sh and Dockerfile.cuda. Run from packages/circuits.
set -euo pipefail
release_dir=${1:?Supply the output directory}
lib=$(realpath "${ICICLE_LIB_DIR:?Set the ICICLE library directory}")
backend=$(realpath "${ICICLE_BACKEND_INSTALL_DIR:?Set the ICICLE backend directory}")
libs=(libicicle_{device,field_bls12_381,curve_bls12_381}.so)
plugins=(cuda/libicicle_backend_cuda_device.so bls12_381/cuda/libicicle_backend_cuda_{field,curve}_bls12_381.so)
for file in "${libs[@]/#/$lib/}" "${plugins[@]/#/$backend/}"; do
  [[ -f $file && -s $file ]] || { echo "Missing ICICLE library: $file" >&2; exit 1; }
done
CGO_ENABLED=1 CGO_LDFLAGS="-L$lib" go build -tags icicle -mod=readonly -buildvcs=false -trimpath \
  -ldflags='-s -w' -o "$release_dir/nitro-prover" ./cmd/prover
tar --sort=name --mtime=@0 --owner=0 --group=0 --numeric-owner --mode=755 --dereference \
  -czf "$release_dir/icicle-backend.tar.gz" -C "$lib" "${libs[@]}" -C "$backend" "${plugins[@]}"
