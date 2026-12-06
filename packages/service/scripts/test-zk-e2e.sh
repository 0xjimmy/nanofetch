#!/usr/bin/env bash
set -euo pipefail
umask 077

if [[ $# != 2 ]]; then
  echo "Usage: pnpm test:zk:e2e <local-gateway-url> <result-directory>" >&2
  exit 1
fi
base=${1%/}
dir=$2
api_key=${DEMO_API_KEY:-nf_demo_local_key}
feed=hyperliquid-perp-btc-mark
mkdir -p "$dir"

curl -fsS --max-time 10 "$base/v1/health" | jq -e '
  .ok and .storage.kind == "d1-r2" and .storage.d1Ready and .storage.r2Ready and
  .prover.reachable and .prover.supportedEvidenceKinds == ["zk-nitro-v2"]' >/dev/null
curl -fsS --max-time 10 "$base/v1/cache" | jq -e '.activeEntries == 0' >/dev/null || {
  echo "Use fresh local D1 and R2 state for the cold proof." >&2
  exit 1
}

for run in cold warm; do
  curl --fail-with-body -sS --max-time 400 -o "$dir/$run.json" \
    -H "X-API-Key: $api_key" -H 'Content-Type: application/json' \
    --data "$(jq -nc --arg feed "$feed" '{feed:$feed}')" "$base/v1/observe"
  reused=0
  [[ "$run" != warm ]] || reused=4
  jq -e --arg reuse "Reused $reused of 4 certificate proofs." '
    .evidenceKind == "zk-nitro-v2" and (.evidence.observationProof | length) > 0 and
    (.evidence.chainLinks | length) == 4 and
    all(.evidence.chainLinks[]; .cached == false and (.proof | length) > 0) and
    any(.steps[]; .name == "cache_checked" and .status == "ok" and .detail == $reuse)
  ' "$dir/$run.json" >/dev/null
  curl -fsS --max-time 10 "$base/v1/cache" | tee "$dir/cache-$run.json" | jq -e '.activeEntries == 4' >/dev/null
  jq -r --arg run "$run" '"\($run) \(.timings.totalMs) ms. " + (.steps[] | select(.name == "cache_checked").detail)' "$dir/$run.json"
done

jq -se '.[0].commitments.challenge != .[1].commitments.challenge and
  .[0].evidence.observationProof != .[1].evidence.observationProof and
  .[0].evidence.chainLinks == .[1].evidence.chainLinks' "$dir/cold.json" "$dir/warm.json" >/dev/null

id=$(jq -er '.observationId' "$dir/warm.json")
curl -fsS --max-time 10 "$base/v1/archive/$id" > "$dir/archive.json"
jq -se '.[0].evidence == .[1].evidence' "$dir/warm.json" "$dir/archive.json" >/dev/null
jq --slurpfile archive "$dir/archive.json" '{feed:.feedName, evidence:$archive[0].evidence,
  expectedCaHash:.commitments.caBundleHash, expectedChallenge:.commitments.challenge}' \
  "$dir/warm.json" > "$dir/verify-request.json"
curl --fail-with-body -sS --max-time 40 -H 'Content-Type: application/json' \
  --data-binary "@$dir/verify-request.json" "$base/v1/verify" > "$dir/verified.json"
jq -e '.ok and any(.checks[]; .name == "barretenberg_proof" and .ok)' "$dir/verified.json" >/dev/null

jq '.evidence.observationProof |= ((if startswith("A") then "B" else "A" end) + .[1:])' \
  "$dir/verify-request.json" > "$dir/modified-proof.json"
code=$(curl -sS --max-time 40 -w '%{http_code}' -o "$dir/rejected-proof.json" \
  -H 'Content-Type: application/json' --data-binary "@$dir/modified-proof.json" "$base/v1/verify")
[[ "$code" == 400 ]]
jq -e '.ok == false and any(.checks[]; .name == "request_commitments" and .ok)' "$dir/rejected-proof.json" >/dev/null

code=$(curl -sS --max-time 10 -w '%{http_code}' -o "$dir/rejected-raw.json" \
  -H "X-API-Key: $api_key" -H 'Content-Type: application/json' \
  --data "$(jq -nc --arg feed "$feed" '{feed:$feed,evidenceKind:"raw-nitro-v2"}')" "$base/v1/observe")
[[ "$code" == 400 ]]
echo "Verified the archive and rejected modified and raw evidence. Results in $dir."
