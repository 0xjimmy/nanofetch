#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

STAGE="${1:-${NANOFETCH_STAGE:-e2e-nitro}}"
if [[ "$STAGE" == "production" && "${NANOFETCH_ALLOW_PROD_E2E:-0}" != "1" ]]; then
  echo "ERROR: Refusing to destroy stage 'production' via e2e-destroy.sh." >&2
  exit 1
fi

"$ROOT_DIR/scripts/e2e-check-aws.sh"

# Ensure sst.config.ts evaluates cleanly during remove even if NANOFETCH_ALLOWED_CIDR is unset.
export NANOFETCH_ALLOWED_CIDR="${NANOFETCH_ALLOWED_CIDR:-127.0.0.1/32}"

PROFILE_ARGS=()
if [[ -n "${AWS_PROFILE:-}" ]]; then
  PROFILE_ARGS=(--profile "$AWS_PROFILE")
fi

# Bridge AWS CLI v2 `aws login` / SSO session credentials to SST's Go SDK.
eval "$(aws "${PROFILE_ARGS[@]}" configure export-credentials --format env)"
if [[ -z "${AWS_REGION:-}" ]]; then
  CFG_REGION="$(aws "${PROFILE_ARGS[@]}" configure get region || true)"
  if [[ -n "$CFG_REGION" ]]; then
    export AWS_REGION="$CFG_REGION"
  fi
fi

# Keep the stage inventory until we have checked each service. Export only identifiers.
inventory=$(mktemp -d)
trap 'rm -rf -- "$inventory"' EXIT
remove_stage=1
if state=$(pnpm exec sst state export --stage "$STAGE"); then
  jq -c '[(.latest.resources // .deployment.resources // .resources // [])[] | select(.custom and (.type|startswith("aws:"))) | {type,id}]' \
    <<<"$state" >"$inventory/resources"
else
  # Deploy can fail before SST writes any state. Still run removal and check the AWS inventory.
  stages=$(pnpm exec sst state list)
  if ! sed -n '/^Stages:/,$p' <<<"$stages" | grep -Eq "(^|[[:space:],])$STAGE([[:space:],(]|$)"; then
    remove_stage=0
  fi
  echo '[]' >"$inventory/resources"
fi
unset state
host=${NANOFETCH_HOST_FILE:-}
if [[ -z "$host" ]]; then
  for candidate in ".tmp/aws-e2e/$STAGE"/run-*/host.json; do
    if [[ -f "$candidate" && ( -z "$host" || "$candidate" -nt "$host" ) ]]; then host=$candidate; fi
  done
fi
if [[ -f "$host" ]]; then
  jq -c '[{type:"aws:s3/bucket:Bucket",id:.artifactBucket},{type:"aws:iam/role:Role",id:.roleName},
    {type:"aws:iam/instanceProfile:InstanceProfile",id:.instanceProfileName}]' "$host" >>"$inventory/resources"
fi
filters=("Name=tag:Project,Values=nanofetch" "Name=tag:Stage,Values=$STAGE")
aws ec2 describe-instances --filters "${filters[@]}" \
  --query 'Reservations[].Instances[].{volumes:BlockDeviceMappings[].Ebs.VolumeId,interfaces:NetworkInterfaces[].NetworkInterfaceId}' \
  --output json >"$inventory/instance-storage-network"
volumes=$(jq -r '[.[].volumes[]] | unique | join(",")' "$inventory/instance-storage-network")
interfaces=$(jq -r '[.[].interfaces[]] | unique | join(",")' "$inventory/instance-storage-network")
echo "Removing stage $STAGE"
if (( remove_stage )); then pnpm exec sst remove --stage "$STAGE"; fi

deadline=$((SECONDS+180))
while :; do
  counts=()
  counts+=("$(aws ec2 describe-instances --filters "${filters[@]}" \
    'Name=instance-state-name,Values=pending,running,stopping,stopped,shutting-down' --query 'length(Reservations[].Instances[])' --output text)")
  for pair in describe-volumes:Volumes describe-vpcs:Vpcs describe-subnets:Subnets describe-security-groups:SecurityGroups \
      describe-route-tables:RouteTables describe-internet-gateways:InternetGateways describe-network-interfaces:NetworkInterfaces; do
    counts+=("$(aws ec2 "${pair%:*}" --filters "${filters[@]}" --query "length(${pair#*:})" --output text)")
  done
  if [[ -n "$volumes" ]]; then
    counts+=("$(aws ec2 describe-volumes --filters "Name=volume-id,Values=$volumes" --query 'length(Volumes)' --output text)")
  fi
  if [[ -n "$interfaces" ]]; then
    counts+=("$(aws ec2 describe-network-interfaces --filters "Name=network-interface-id,Values=$interfaces" --query 'length(NetworkInterfaces)' --output text)")
  fi
  if ! printf '%s\n' "${counts[@]}" | grep -qvx '0'; then break; fi
  if (( SECONDS >= deadline )); then echo "Stage resources still present: ${counts[*]}" >&2; exit 1; fi
  sleep 3
done

# Only an explicit not-found response confirms removal. A permission or network failure is an error.
jq -sr 'add // [] | unique_by([.type,.id])[] | select(.type=="aws:s3/bucket:Bucket" or .type=="aws:iam/role:Role" or .type=="aws:iam/instanceProfile:InstanceProfile") | [.type,.id] | @tsv' \
  "$inventory/resources" >"$inventory/names"
while read -r kind id; do
  case "$kind" in
    aws:s3/*) check=(s3api head-bucket --bucket "$id"); absent='[(]404[)]|NoSuchBucket' ;;
    aws:iam/role:Role) check=(iam get-role --role-name "$id"); absent=NoSuchEntity ;;
    *) check=(iam get-instance-profile --instance-profile-name "$id"); absent=NoSuchEntity ;;
  esac
  deadline=$((SECONDS+180))
  while :; do
    if aws "${check[@]}" >/dev/null 2>"$inventory/error"; then
      if (( SECONDS >= deadline )); then echo "$kind $id still exists" >&2; exit 1; fi
      sleep 3
    elif grep -Eq "$absent" "$inventory/error"; then
      break
    else
      echo "Could not confirm removal of $kind $id" >&2
      cat "$inventory/error" >&2
      exit 1
    fi
  done
  echo "Confirmed removed: $kind $id"
done <"$inventory/names"
echo "Teardown verified for $STAGE. The EC2 instance, attached volumes, network interfaces and stage network resources are gone."
