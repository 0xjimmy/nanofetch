#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

action=${1:-}
stage=${2:-}
case "$action" in
  up|status|destroy) ;;
  test) stage=${stage:-demo-$(openssl rand -hex 5)} ;;
  test-zk) stage=${stage:-zk-$(openssl rand -hex 5)} ;;
  *) echo "Usage: pnpm nitro <up|status|destroy> <stage> or pnpm nitro <test|test-zk> [stage]" >&2; exit 1 ;;
esac
if (( $# > 2 )) || [[ ! "$stage" =~ ^[a-z][a-z0-9-]{0,31}$ || "$stage" == production ]]; then
  echo "Use a temporary stage name of up to 32 lowercase letters, digits and hyphens." >&2
  exit 1
fi

proof_release=
if [[ "$action" == test-zk || ( "$action" == up && -n "${NANOFETCH_PROOF_RELEASE:-}" ) ]]; then
  proof_release=$(realpath -e "${NANOFETCH_PROOF_RELEASE:-../circuits/target/release}")
  (cd "$proof_release" && sha256sum -c SHA256SUMS)
  # The cold test proves the observation and all four certificate links.
  if [[ "$action" == test-zk ]]; then
    export NANOFETCH_PROOF_MAX_AGE_MS=${NANOFETCH_PROOF_MAX_AGE_MS:-360000}
  fi
  [[ ${NANOFETCH_PROOF_MAX_AGE_MS:-60000} =~ ^[1-9][0-9]*$ ]] || {
    echo 'Invalid NANOFETCH_PROOF_MAX_AGE_MS' >&2; exit 1;
  }
  export NANOFETCH_INSTANCE_TYPE=${NANOFETCH_INSTANCE_TYPE:-c6i.2xlarge}
  export NANOFETCH_ENCLAVE_MEMORY_MIB=${NANOFETCH_ENCLAVE_MEMORY_MIB:-512}
fi

if [[ "$action" == test-zk ]]; then
  export PATH="$HOME/.bb:$HOME/.nargo/bin:$PATH"
  bb_bin=${BB_BIN:-$(command -v bb || true)}
  if [[ -z "$bb_bin" ]] || [[ "$("$bb_bin" --version)" != "6.0.0" ]]; then
    echo "Install Barretenberg 6.0.0 (bbup) or set BB_BIN." >&2
    exit 1
  fi
fi

# Give SST the same session and region that the AWS CLI uses. Do not create keys.
AWS_REGION=${AWS_REGION:-${AWS_DEFAULT_REGION:-$(aws configure get region)}}
export AWS_REGION AWS_DEFAULT_REGION="$AWS_REGION" AWS_PAGER=""
credentials=$(aws configure export-credentials --format process)
AWS_ACCESS_KEY_ID=$(jq -er .AccessKeyId <<<"$credentials")
AWS_SECRET_ACCESS_KEY=$(jq -er .SecretAccessKey <<<"$credentials")
AWS_SESSION_TOKEN=$(jq -r '.SessionToken // empty' <<<"$credentials")
export AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN
unset credentials

tags=("Name=tag:Project,Values=nanofetch" "Name=tag:Stage,Values=$stage")
runs="$(realpath -m ../../.tmp/aws-e2e)/$stage"

stage_is_listed() {
  local pattern="(^|[[:space:],])$stage([[:space:],(]|$)"
  [[ "${1#*Stages:}" =~ $pattern ]]
}

destroy() {
  local state stages resources attached volumes interfaces resource count cleared deadline
  local host= candidate kind id missing error
  local -a lookup

  stages=$(sst state list)
  resources='[]'
  if stage_is_listed "$stages"; then
    state=$(sst state export --stage "$stage")
    resources=$(jq -c '[ (.latest.resources // .deployment.resources // .resources)[] |
      select(.custom and (.type | startswith("aws:"))) | {type,id} ]' <<<"$state")
  fi

  # Keep the bucket and IAM identifiers available when a previous removal has no SST state.
  for candidate in "$runs"/run-*/host.json; do
    if [[ -f "$candidate" && ( -z "$host" || "$candidate" -nt "$host" ) ]]; then host=$candidate; fi
  done
  if [[ -n "$host" ]]; then
    resources=$(jq -c --argjson state "$resources" --arg region "$AWS_REGION" '
      $state + (if (.region // $region) == $region then [
        {type:"aws:s3/bucket:Bucket",id:.artifactBucket},
        {type:"aws:iam/role:Role",id:.roleName},
        {type:"aws:iam/instanceProfile:InstanceProfile",id:.instanceProfileName}
      ] else [] end)' "$host")
  fi

  attached=$(aws ec2 describe-instances --filters "${tags[@]}" --output json \
    --query 'Reservations[].Instances[].{volumes:BlockDeviceMappings[].Ebs.VolumeId,interfaces:NetworkInterfaces[].NetworkInterfaceId}')
  volumes=$(jq -r '[.[].volumes[]?] | unique | join(",")' <<<"$attached")
  interfaces=$(jq -r '[.[].interfaces[]?] | unique | join(",")' <<<"$attached")

  if stage_is_listed "$stages"; then
    NANOFETCH_ALLOWED_CIDR=127.0.0.1/32 sst remove --stage "$stage"
  fi

  deadline=$((SECONDS+180))
  while :; do
    cleared=1
    count=$(aws ec2 describe-instances --filters "${tags[@]}" \
      'Name=instance-state-name,Values=pending,running,stopping,stopped,shutting-down' \
      --query 'length(Reservations[].Instances[])' --output text)
    [[ "$count" == 0 ]] || cleared=0
    for resource in volumes:Volumes vpcs:Vpcs subnets:Subnets security-groups:SecurityGroups \
        route-tables:RouteTables internet-gateways:InternetGateways network-interfaces:NetworkInterfaces; do
      count=$(aws ec2 "describe-${resource%:*}" --filters "${tags[@]}" --query "length(${resource#*:})" --output text)
      [[ "$count" == 0 ]] || cleared=0
    done
    if [[ -n "$volumes" ]]; then
      count=$(aws ec2 describe-volumes --filters "Name=volume-id,Values=$volumes" --query 'length(Volumes)' --output text)
      [[ "$count" == 0 ]] || cleared=0
    fi
    if [[ -n "$interfaces" ]]; then
      count=$(aws ec2 describe-network-interfaces --filters "Name=network-interface-id,Values=$interfaces" --query 'length(NetworkInterfaces)' --output text)
      [[ "$count" == 0 ]] || cleared=0
    fi
    if (( cleared )); then break; fi
    if (( SECONDS >= deadline )); then echo "EC2 resources still present for $stage" >&2; return 1; fi
    sleep 3
  done

  # Only a not-found error confirms removal. Other AWS errors must fail the check.
  resources=$(jq -r 'unique_by([.type,.id])[] | select(.id != null) |
    [.type,.id] | @tsv' <<<"$resources")
  while IFS=$'\t' read -r kind id; do
    case "$kind" in
      aws:s3/bucket:Bucket) lookup=(s3api head-bucket --bucket "$id"); missing='[(]404[)]|NoSuchBucket' ;;
      aws:iam/role:Role) lookup=(iam get-role --role-name "$id"); missing=NoSuchEntity ;;
      aws:iam/instanceProfile:InstanceProfile) lookup=(iam get-instance-profile --instance-profile-name "$id"); missing=NoSuchEntity ;;
      *) continue ;;
    esac
    deadline=$((SECONDS+180))
    while :; do
      if error=$(aws "${lookup[@]}" 2>&1 >/dev/null); then
        if (( SECONDS >= deadline )); then echo "$kind $id still exists" >&2; return 1; fi
        sleep 3
      elif [[ "$error" =~ $missing ]]; then
        break
      else
        echo "Could not confirm removal of $kind $id: $error" >&2
        return 1
      fi
    done
    echo "Removed $kind $id"
  done <<<"$resources"
  echo "Teardown verified for $stage. No stage EC2, storage, network, bucket or IAM resources remain."
}

if [[ "$action" == status ]]; then
  aws ec2 describe-instances --filters "${tags[@]}" \
    'Name=instance-state-name,Values=pending,running,stopping,stopped,shutting-down' \
    --query 'Reservations[].Instances[].{InstanceId:InstanceId,State:State.Name,Type:InstanceType,PublicIp:PublicIpAddress,EnclaveEnabled:EnclaveOptions.Enabled}' \
    --output table
  exit 0
fi

mkdir -p "$runs"
exec 9>"$runs/run.lock"
if ! flock -n 9; then echo "Another command is using stage $stage in this checkout." >&2; exit 1; fi

if [[ "$action" == destroy ]]; then
  destroy
  exit 0
fi

# Do not deploy over a stage that this run did not create.
stages=$(sst state list)
vpcs=$(aws ec2 describe-vpcs --filters "${tags[@]}" --query 'length(Vpcs)' --output text)
if stage_is_listed "$stages" || [[ "$vpcs" != 0 ]]; then
  echo "Stage $stage already exists. Use a fresh stage name." >&2
  exit 1
fi

release=$(realpath -e "${NANOFETCH_MEASUREMENTS:-measurements.json}")
pcrs='.Measurements | [.PCR0,.PCR1,.PCR2] | select(all(.[]; type == "string" and test("^[0-9a-f]{96}$") and test("[1-9a-f]")))'
expected_pcrs=$(jq -cer "$pcrs" "$release")
out=$(mktemp -d "$runs/run-XXXXXXXX")
echo "Stage $stage in $AWS_REGION. Logs and evidence: $out"
if ! node ../policies/scripts/ca.ts "${NANOFETCH_CA_DATE:-latest}" >"$out/bundle.pem" 2>"$out/ca-info"; then
  cat "$out/ca-info" >&2
  exit 1
fi
read -r ca_date _ <"$out/ca-info"
if [[ -z "${NANOFETCH_ALLOWED_CIDR:-}" ]]; then
  ip=$(curl -4fsS --max-time 15 https://checkip.amazonaws.com)
  export NANOFETCH_ALLOWED_CIDR="$ip/32"
fi

cleanup() {
  local result=$?
  trap - EXIT
  trap '' INT TERM HUP
  if (( result == 0 )) && [[ "$action" == up || ( "$action" == test && "${NANOFETCH_KEEP_INFRA:-0}" == 1 ) ]]; then
    echo "Stage $stage is running. Remove it with pnpm nitro destroy $stage."
  else
    destroy 2>&1 | tee "$out/teardown.log"
  fi
  if [[ "$action" == test-zk ]] && (( result == 0 )); then
    scripts/verify-zk.sh "$out/zk" historical > "$out/zk/historical.json"
    diff -u "$out/zk/verified.json" "$out/zk/historical.json"
    scripts/verify-zk.sh "$out/zk" historical-cached > "$out/zk/historical-cached.json"
    diff -u "$out/zk/verified-cached.json" "$out/zk/historical-cached.json"
    echo "Offline proof replay passed (cold + cached chain)."
  fi
  exit "$result"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM HUP

sst deploy --stage "$stage" | tee "$out/deploy.log"
jq -e --arg stage "$stage" --arg region "$AWS_REGION" '
  select(.stage == $stage and .region == $region and .instanceId and .parentApiUrl and .artifactBucket)
' .sst/outputs.json >"$out/host.json"
instance=$(jq -er .instanceId "$out/host.json")
bucket=$(jq -er .artifactBucket "$out/host.json")
endpoint=$(jq -er .parentApiUrl "$out/host.json")

aws s3 sync ../policies/feeds "s3://$bucket/policies/feeds" --only-show-errors
aws s3 cp "$out/bundle.pem" "s3://$bucket/policies/ca/cacert-$ca_date.pem" --only-show-errors
tar --sort=name --mtime='@0' --owner=0 --group=0 --numeric-owner -czf "$out/tee-src.tar.gz" \
  go.mod go.sum build protocol enclave parent
sha=$(sha256sum "$out/tee-src.tar.gz" | cut -d' ' -f1)
aws s3 cp "$out/tee-src.tar.gz" "s3://$bucket/src/tee-src.tar.gz" --only-show-errors

deadline=$((SECONDS+300))
while :; do
  status=$(aws ssm describe-instance-information --filters "Key=InstanceIds,Values=$instance" \
    --query 'InstanceInformationList[0].PingStatus' --output text)
  if [[ "$status" == Online ]]; then break; fi
  if (( SECONDS >= deadline )); then echo "SSM did not come online for $instance" >&2; exit 1; fi
  sleep 5
done

params=$(jq -nc --arg sha "$sha" --arg action "${action/test-zk/test}" '{executionTimeout:["900"],commands:[
  "set -eu", "cloud-init status --wait", "cd /opt/nanofetch", ". ./config.env", "mkdir -p src",
  "aws s3 cp \"s3://$NANOFETCH_ARTIFACT_BUCKET/src/tee-src.tar.gz\" tee-src.tar.gz --only-show-errors",
  ("echo \""+$sha+"  tee-src.tar.gz\" | sha256sum -c -"), "tar -xzf tee-src.tar.gz -C src",
  ("bash src/build/start-host.sh " + $action)
]}')
command_id=$(aws ssm send-command --instance-ids "$instance" --document-name AWS-RunShellScript \
  --parameters "$params" --query Command.CommandId --output text)
echo "Building the enclave on $instance"
deadline=$((SECONDS+920))
while (( SECONDS < deadline )); do
  if aws ssm get-command-invocation --command-id "$command_id" --instance-id "$instance" \
      --output json >"$out/setup.json" 2>"$out/ssm-error.log"; then
    case "$(jq -r .Status "$out/setup.json")" in
      Success) break ;;
      Pending|InProgress|Delayed) ;;
      *) jq -r '.Status, .StandardErrorContent, .StandardOutputContent' "$out/setup.json" >&2; exit 1 ;;
    esac
  elif ! grep -q 'InvocationDoesNotExist' "$out/ssm-error.log"; then
    cat "$out/ssm-error.log" >&2
    exit 1
  fi
  sleep 5
done

jq -er 'select(.Status=="Success") | .StandardOutputContent' "$out/setup.json" |
  sed -n '/^===MEASUREMENTS_JSON_BEGIN===$/,/^===MEASUREMENTS_JSON_END===$/ { /^===/!p; }' >"$out/measurements.json"
actual_pcrs=$(jq -cer "$pcrs" "$out/measurements.json")
diff -u <(printf '%s\n' "$expected_pcrs") <(printf '%s\n' "$actual_pcrs")
echo "The enclave matches the release measurements. Parent: $endpoint"
if [[ "$action" == test ]]; then
  go build -o "$out/nanofetch-verify" ./verify
  scripts/test-observations.sh "$endpoint" "$out" "$out/nanofetch-verify" --measurements "$release"
fi

if [[ -n "$proof_release" ]]; then
  scripts/install-proof.sh "$endpoint" "$out" "$instance" "$bucket" "$proof_release"
fi
if [[ "$action" == test-zk ]]; then
  scripts/test-zk.sh "$endpoint" "$out" "$instance" "$proof_release" "$release"
fi
