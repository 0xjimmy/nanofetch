#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
ROOT_DIR=$PWD
stage=${1:-${NANOFETCH_STAGE:-demo-$(openssl rand -hex 5)}}
if [[ ! "$stage" =~ ^[a-z][a-z0-9-]{0,31}$ || "$stage" == production ]]; then
  echo "Use a temporary stage name of up to 32 lowercase letters, digits and hyphens." >&2
  exit 1
fi
release=$(realpath -e "${NANOFETCH_MEASUREMENTS:-packages/tee/measurements.json}")
mkdir -p ".tmp/aws-e2e/$stage"
exec 9>".tmp/aws-e2e/$stage/run.lock"
if ! flock -n 9; then echo "Another demo is using stage $stage." >&2; exit 1; fi
out=$(mktemp -d "$ROOT_DIR/.tmp/aws-e2e/$stage/run-XXXXXXXX")
echo "Stage $stage. Evidence and cleanup log: $out"

scripts/e2e-check-aws.sh
# The same profile and region must be used for the state check, deploy and remove.
credentials=$(aws configure export-credentials --format env)
eval "$credentials"
unset credentials
export AWS_REGION=${AWS_REGION:-${AWS_DEFAULT_REGION:-$(aws configure get region)}}
export NANOFETCH_ALLOWED_CIDR=${NANOFETCH_ALLOWED_CIDR:-$(curl -4fsS https://checkip.amazonaws.com)/32}
# Check SST state before arming cleanup. A named demo must never adopt an existing deployment.
stages=$(pnpm exec sst state list)
if sed -n '/^Stages:/,$p' <<<"$stages" | grep -Eq "(^|[[:space:],])$stage([[:space:],(]|$)"; then
  echo "Stage $stage is already in SST. Choose a fresh stage." >&2
  exit 1
fi
# The tagging index can retain terminated instances and deleted volumes. Ask EC2 for live VPCs.
vpcs=$(aws ec2 describe-vpcs --filters "Name=tag:Project,Values=nanofetch" "Name=tag:Stage,Values=$stage" \
  --query 'length(Vpcs)' --output text)
if [[ "$vpcs" != 0 ]]; then echo "Stage $stage already has a VPC." >&2; exit 1; fi

cleanup() {
  local result=$?
  trap - EXIT
  trap '' INT TERM HUP
  if [[ "${NANOFETCH_KEEP_INFRA:-0}" == 1 && "$result" == 0 ]]; then
    echo "Stage retained by request. Remove it with pnpm e2e:destroy $stage"
  elif ! NANOFETCH_HOST_FILE="$out/host.json" scripts/e2e-destroy.sh "$stage" 2>&1 | tee "$out/teardown.log"; then
    echo "Teardown failed. Retry pnpm e2e:destroy $stage" >&2
    result=1
  fi
  exit "$result"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM HUP
NANOFETCH_CA_RUN_DIR="$out" scripts/e2e-up.sh "$stage"
mv "$out/info" "$out/ca-info"
instance=$(jq -er .instanceId "$out/host.json")
bucket=$(jq -er .artifactBucket "$out/host.json")
endpoint="http://$(jq -er .publicIp "$out/host.json"):${NANOFETCH_PARENT_PORT:-8080}"

tar --sort=name --mtime='@0' --owner=0 --group=0 --numeric-owner -czf "$out/tee-src.tar.gz" \
  -C packages/tee go.mod go.sum build protocol enclave parent verify
sha=$(sha256sum "$out/tee-src.tar.gz" | cut -d' ' -f1)
aws s3 cp "$out/tee-src.tar.gz" "s3://$bucket/src/tee-src.tar.gz" --only-show-errors
params=$(jq -nc --arg sha "$sha" '{executionTimeout:["900"],commands:[
  "set -eu", "cd /opt/nanofetch", ". ./config.env", "mkdir -p src",
  "aws s3 cp \"s3://$NANOFETCH_ARTIFACT_BUCKET/src/tee-src.tar.gz\" tee-src.tar.gz --only-show-errors",
  ("echo \""+$sha+"  tee-src.tar.gz\" | sha256sum -c -"), "tar -xzf tee-src.tar.gz -C src",
  "bash src/build/start-host.sh"
]}')
command_id=$(aws ssm send-command --instance-ids "$instance" --document-name AWS-RunShellScript \
  --parameters "$params" --query Command.CommandId --output text)
echo "Building the enclave and testing restart on $instance"
deadline=$((SECONDS+920))
while (( SECONDS < deadline )); do
  if aws ssm get-command-invocation --command-id "$command_id" --instance-id "$instance" \
      --output json >"$out/setup.json" 2>"$out/ssm-error.log"; then
    case "$(jq -r .Status "$out/setup.json")" in
      Success) break ;;
      Pending|InProgress|Delayed) ;;
      *) jq -r '.StandardOutputContent,.StandardErrorContent' "$out/setup.json" >&2; exit 1 ;;
    esac
  elif ! grep -q 'InvocationDoesNotExist' "$out/ssm-error.log"; then
    cat "$out/ssm-error.log" >&2
    exit 1
  fi
  sleep 5
done
jq -er 'select(.Status=="Success") | .StandardOutputContent' "$out/setup.json" |
  sed -n '/^===MEASUREMENTS_JSON_BEGIN===$/,/^===MEASUREMENTS_JSON_END===$/{ /^===/!p; }' |
  jq -e 'select(.Measurements.PCR0 and .Measurements.PCR1 and .Measurements.PCR2)' >"$out/measurements.json"
[[ -s "$out/measurements.json" ]]
diff -u <(jq -ec '.Measurements|[.PCR0,.PCR1,.PCR2]' "$release") \
        <(jq -ec '.Measurements|[.PCR0,.PCR1,.PCR2]' "$out/measurements.json")
(cd packages/tee && go build -o "$out/nanofetch-verify" ./verify)
scripts/test-observations.sh "$endpoint" "$out" "$out/nanofetch-verify" --measurements "$release"
