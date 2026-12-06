#!/usr/bin/env bash
set -euo pipefail
umask 077

if [[ $# -lt 3 || $# -gt 4 ]]; then
  echo "Usage: pnpm test:zk:fleet <gateway-url> <controller-url> <result-directory> [idle-seconds]" >&2
  exit 1
fi
base=${1%/}
control=$2
dir=$3
idle=${4:-300}
api_key=${DEMO_API_KEY:-nf_demo_local_key}
token=${NANOFETCH_FLEET_CONTROL_TOKEN:?Set the fleet controller token}
feed=hyperliquid-perp-btc-mark
[[ "$idle" =~ ^[1-9][0-9]*$ ]]
mkdir -p "$dir"

host_state() {
  curl -fsS --max-time 20 -H @- -H 'Content-Type: application/json' \
    --data '{"action":"status"}' "$control" <<< "Authorization: Bearer $token" | jq -er .state
}

job_id() { node -e 'console.log("job_" + crypto.randomUUID())'; }

submit() {
  local label=$1 proposed=$2 challenge=$3 code
  code=$(curl -sS --max-time 30 -w '%{http_code}' -o "$dir/$label-accepted.json" \
    -H "X-API-Key: $api_key" -H 'Content-Type: application/json' \
    --data "$(jq -nc --arg feed "$feed" --arg challenge "$challenge" '{feed:$feed,challenge:$challenge}')" \
    "$base/v1/observe?jobId=$proposed")
  if [[ "$code" != 202 ]]; then
    jq -c '{stage,code,message}' "$dir/$label-accepted.json" >&2
    exit 1
  fi
  jq -er 'select(.status == "accepted") | .jobId' "$dir/$label-accepted.json"
}

wait_for_job() {
  local label=$1 id=$2 deadline=$((SECONDS + 690))
  while (( SECONDS < deadline )); do
    if curl -fsS --max-time 10 "$base/v1/jobs/$id" > "$dir/$label-job.json"; then
      case "$(jq -r .status "$dir/$label-job.json")" in
        completed)
          local observation
          observation=$(jq -er .observationId "$dir/$label-job.json")
          curl -fsS --max-time 15 "$base/v1/archive/$observation" > "$dir/$label-archive.json"
          jq -e '.evidenceKind == "zk-nitro-v2" and .receipt.protocol == "api-key" and
            .receipt.status == "quota_used" and (.evidence.observationProof | length) > 0 and
            all(.evidence.chainLinks[]; (.proof | length) > 0 and .cached == false)' "$dir/$label-archive.json" >/dev/null
          return
          ;;
        failed) jq -c .error "$dir/$label-job.json" >&2; return 1 ;;
      esac
    fi
    sleep 2
  done
  echo "Timed out waiting for $label job." >&2
  return 1
}

verify_archive() {
  local label=$1 challenge=$2
  jq --arg challenge "$challenge" '{feed:.feedName,evidence,expectedChallenge:$challenge,expectedCaHash:.caBundleHash}' \
    "$dir/$label-archive.json" > "$dir/$label-verify-input.json"
  curl -fsS --max-time 40 -H 'Content-Type: application/json' --data-binary "@$dir/$label-verify-input.json" "$base/v1/verify" \
    > "$dir/$label-verified.json"
  jq -e '.ok and any(.checks[]; .name == "barretenberg_proof" and .ok)' "$dir/$label-verified.json" >/dev/null
}

[[ "$(host_state)" == stopped ]]
curl -fsS --max-time 10 "$base/v1/health" | jq -e '.ok and .storage.kind == "d1-r2"' >/dev/null
[[ "$(host_state)" == stopped ]]
challenge=$(openssl rand -hex 32)
proposed=$(job_id)
first=$(submit first "$proposed" "$challenge")
retry=$(submit retry "$proposed" "$challenge")
second=$(submit second "$(job_id)" "$challenge")
[[ "$first" == "$retry" && "$first" != "$second" ]]
wait_for_job first "$first"
wait_for_job second "$second"
jq -se '.[0].observationId != .[1].observationId and .[0].evidence == .[1].evidence' \
  "$dir/first-archive.json" "$dir/second-archive.json" >/dev/null
jq -e 'any(.steps[]; .name == "fleet_ready" and (.detail // "" | contains("Reused the in-flight proof")))' \
  "$dir/second-job.json" >/dev/null
echo "A retry reused its job ID. Two authorized jobs shared one verified ZK proof."

warm_challenge=$(openssl rand -hex 32)
warm=$(submit warm "$(job_id)" "$warm_challenge")
wait_for_job warm "$warm"
jq -e 'any(.steps[]; .name == "cache_checked" and .detail == "Reused 4 of 4 certificate proofs.")' \
  "$dir/warm-job.json" >/dev/null
jq -se '.[0].evidence.chainLinks == .[1].evidence.chainLinks and
  .[0].evidence.observationProof != .[1].evidence.observationProof' \
  "$dir/first-archive.json" "$dir/warm-archive.json" >/dev/null
echo "A fresh request on the warm host reused all four certificate proofs."

last_job_ms=$(jq -er .updatedAtMs "$dir/warm-job.json")
deadline=$((SECONDS + idle + 180))
while (( SECONDS < deadline )); do
  if [[ "$(host_state)" == stopped ]]; then break; fi
  sleep 5
done
[[ "$(host_state)" == stopped ]]
now_ms=$(node -p 'Date.now()')
if (( now_ms < last_job_ms + idle*1000 - 1000 )); then
  echo "The host stopped before the idle period elapsed." >&2
  exit 1
fi
verify_archive first "$challenge"
curl -fsS --max-time 10 "$base/v1/cache" > "$dir/stopped-cache.json"
jq -e '.adapter == "barretenberg" and .activeEntries >= 4' "$dir/stopped-cache.json" >/dev/null
[[ "$(host_state)" == stopped ]]
echo "Nitro stopped after the idle period. The cache and archive verifier stayed available."

fresh_challenge=$(openssl rand -hex 32)
fresh=$(submit fresh "$(job_id)" "$fresh_challenge")
wait_for_job fresh "$fresh"
verify_archive fresh "$fresh_challenge"
jq -se '.[0].evidence.observationProof != .[1].evidence.observationProof' \
  "$dir/first-archive.json" "$dir/fresh-archive.json" >/dev/null
echo "The next request woke Nitro and returned a fresh verified ZK proof."
