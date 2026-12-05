#!/usr/bin/env bash
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
circuits=$(cd "$here/.." && pwd)
work=$(realpath -m "${1:?usage: bench.sh NEW_DIRECTORY [generic|feed|leaf|leaf-feed] [EVIDENCE.json] [REPETITIONS]}")
mode=${2:-generic}
evidence=$(realpath "${3:-$circuits/../tee/verify/testdata/nitro-v2.json}")
repetitions=${4:-1}
if [[ ! "$repetitions" =~ ^(0|[1-9][0-9]*)$ ]]; then
  echo "Use zero to prepare keys, or a positive proof count." >&2
  exit 2
fi
case "$mode" in generic|feed|leaf|leaf-feed) ;; *) echo "Unknown profile: $mode" >&2; exit 2 ;; esac
mkdir "$work"
(cd "$circuits" && go run ./cmd/nitro-proof witness-obs < "$evidence") > "$work/observation.toml"
python3 - "$work" <<'PY'
import sys, tomllib
from pathlib import Path
work = Path(sys.argv[1])
with (work / "observation.toml").open("rb") as witness:
    fields = tomllib.load(witness)["public_inputs"]
(work / "expected.txt").write_text("\n".join(fields) + "\n")
PY
args=()
case "$mode" in
  feed) args=(--feed-template "$work/observation.toml") ;;
  leaf) args=(--leaf-template "$work/observation.toml") ;;
  leaf-feed) args=(--leaf-template "$work/observation.toml" --bind-policy) ;;
esac
python3 "$here/prepare.py" "$work/circuits" "${args[@]}"
"${PROVEKIT_CLI:-provekit-cli}" prepare --skip-brillig-constraints-check \
  -p "$work/observation.pkp" -v "$work/observation.pkv" "$work/circuits/observation"
if [[ "$repetitions" == 0 ]]; then
  exit 0
fi
cargo +nightly-2026-03-04 run --manifest-path "$here/Cargo.toml" --locked --release \
  --bin nanofetch-provekit-bench -- "$work/observation.pkp" "$work/observation.pkv" \
  "$work/observation.toml" "$work/expected.txt" "$work/observation.np" "$repetitions"
