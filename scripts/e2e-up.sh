#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

STAGE="${1:-${NANOFETCH_STAGE:-e2e-nitro}}"
if [[ "$STAGE" == "production" && "${NANOFETCH_ALLOW_PROD_E2E:-0}" != "1" ]]; then
  echo "ERROR: Refusing to run ephemeral E2E spin-up against stage 'production'." >&2
  exit 1
fi

# 1. Verify AWS CLI authentication first.
"$ROOT_DIR/scripts/e2e-check-aws.sh"

# 2. Verify all local policies, schemas, CA bundles, vectors, and SST config offline.
echo ""
echo "==> Running offline workspace checks before deploy..."
pnpm check:js

# 3. Restrict parent job API to caller's /32 unless NANOFETCH_ALLOWED_CIDR is set.
if [[ -z "${NANOFETCH_ALLOWED_CIDR:-}" ]]; then
  CALLER_IP="$(curl -fsSL https://checkip.amazonaws.com | tr -d '[:space:]')"
  if [[ ! "$CALLER_IP" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
    echo "ERROR: Failed to detect caller IPv4 address. Set NANOFETCH_ALLOWED_CIDR=<ip>/32 explicitly." >&2
    exit 1
  fi
  export NANOFETCH_ALLOWED_CIDR="${CALLER_IP}/32"
fi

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

echo ""
echo "==> Deploying Stage 1 Nitro EC2 stack (stage=${STAGE}, allowedCidr=${NANOFETCH_ALLOWED_CIDR})..."
RUN_DIR="$(mktemp -d)"
trap 'rm -rf -- "$RUN_DIR"' EXIT
DEPLOY_LOG="$RUN_DIR/deploy.log"
pnpm exec sst deploy --stage "$STAGE" | tee "$DEPLOY_LOG"

# 4. Resolve exact deployed instance & artifact bucket (never accept ambiguous 0 or >1 matches).
INSTANCE_ID="$(awk -F': ' '/^[[:space:]]*instanceId:/ {print $2; exit}' "$DEPLOY_LOG" | tr -d '[:space:]')"
if [[ -z "$INSTANCE_ID" ]]; then
  INSTANCES_JSON="$(aws "${PROFILE_ARGS[@]}" ec2 describe-instances \
    --filters \
      "Name=tag:Project,Values=nanofetch" \
      "Name=tag:Stage,Values=${STAGE}" \
      "Name=tag:Role,Values=nitro-prover" \
      "Name=instance-state-name,Values=pending,running" \
    --query 'Reservations[].Instances[].InstanceId' \
    --output json)"
  INSTANCE_ID="$(node -e '
    const ids = JSON.parse(process.argv[1]);
    if (ids.length !== 1) {
      console.error(`Expected exactly 1 Nitro EC2 instance, found ${ids.length}: ${JSON.stringify(ids)}`);
      process.exit(1);
    }
    console.log(ids[0]);
  ' "$INSTANCES_JSON")"
fi

echo "==> Waiting for EC2 instance ${INSTANCE_ID} to reach running state..."
aws "${PROFILE_ARGS[@]}" ec2 wait instance-running --instance-ids "$INSTANCE_ID"

PUBLIC_IP="$(aws "${PROFILE_ARGS[@]}" ec2 describe-instances \
  --instance-ids "$INSTANCE_ID" \
  --query 'Reservations[0].Instances[0].PublicIpAddress' \
  --output text)"

ARTIFACT_BUCKET="$(awk -F': ' '/^[[:space:]]*artifactBucket:/ {print $2; exit}' "$DEPLOY_LOG" | tr -d '[:space:]')"
if [[ -z "$ARTIFACT_BUCKET" ]]; then
  BUCKETS_JSON="$(aws "${PROFILE_ARGS[@]}" resourcegroupstaggingapi get-resources \
    --resource-type-filters s3 \
    --tag-filters "Key=Project,Values=nanofetch" "Key=Stage,Values=${STAGE}" "Key=Role,Values=artifacts" \
    --query 'ResourceTagMappingList[].ResourceARN' \
    --output json)"
  ARTIFACT_BUCKET="$(node -e '
    const arns = JSON.parse(process.argv[1]);
    if (arns.length !== 1) {
      console.error(`Expected exactly 1 artifact S3 bucket for stage, found ${arns.length}: ${JSON.stringify(arns)}`);
      process.exit(1);
    }
    console.log(arns[0].replace(/^arn:aws:s3:::/, ""));
  ' "$BUCKETS_JSON")"
fi

# Pass the identifiers of this deployment to the test and teardown.
if [[ -n "${NANOFETCH_CA_RUN_DIR:-}" ]]; then
  profile_arn=$(aws ec2 describe-instances --instance-ids "$INSTANCE_ID" --query 'Reservations[0].Instances[0].IamInstanceProfile.Arn' --output text)
  profile_name=${profile_arn##*/}
  role_name=$(aws iam get-instance-profile --instance-profile-name "$profile_name" --query 'InstanceProfile.Roles[0].RoleName' --output text)
  jq -n --arg id "$INSTANCE_ID" --arg ip "$PUBLIC_IP" --arg bucket "$ARTIFACT_BUCKET" --arg role "$role_name" --arg profile "$profile_name" \
    '{instanceId:$id,publicIp:$ip,artifactBucket:$bucket,roleName:$role,instanceProfileName:$profile}' >"$NANOFETCH_CA_RUN_DIR/host.json"
fi

# Upload the exact CA bundle selected for this run.
CA_DIR="${NANOFETCH_CA_RUN_DIR:-$RUN_DIR}"
if ! node packages/policies/scripts/ca.ts "${NANOFETCH_CA_DATE:-latest}" >"$CA_DIR/bundle.pem" 2>"$CA_DIR/info"; then
  cat "$CA_DIR/info" >&2
  exit 1
fi
read -r CA_DATE CA_HASH <"$CA_DIR/info"
echo "==> Uploading feed policies and CA bundle $CA_DATE ($CA_HASH)..."
aws "${PROFILE_ARGS[@]}" s3 sync --only-show-errors "$ROOT_DIR/packages/policies/feeds" "s3://${ARTIFACT_BUCKET}/policies/feeds"
aws "${PROFILE_ARGS[@]}" s3 cp --only-show-errors "$CA_DIR/bundle.pem" "s3://${ARTIFACT_BUCKET}/policies/ca/cacert-$CA_DATE.pem"

# 6. Wait for Nitro Enclave allocator & cloud-init bootstrap completion over SSM.
if [[ "${NANOFETCH_SKIP_BOOTSTRAP_WAIT:-0}" != "1" ]]; then
  TIMEOUT_SEC="${NANOFETCH_BOOTSTRAP_TIMEOUT_SEC:-300}"
  DEADLINE=$((SECONDS + TIMEOUT_SEC))
  echo "==> Waiting up to ${TIMEOUT_SEC}s for SSM agent on ${INSTANCE_ID}..."
  while true; do
    PING_STATUS="$(aws "${PROFILE_ARGS[@]}" ssm describe-instance-information \
      --filters "Key=InstanceIds,Values=${INSTANCE_ID}" \
      --query 'InstanceInformationList[0].PingStatus' \
      --output text 2>/dev/null || true)"
    if [[ "$PING_STATUS" == "Online" ]]; then
      break
    fi
    if (( SECONDS >= DEADLINE )); then
      echo "ERROR: Timed out waiting for SSM agent on ${INSTANCE_ID} to come Online." >&2
      exit 1
    fi
    sleep 5
  done

  echo "==> Verifying Nitro Enclaves allocator & bootstrap marker on ${INSTANCE_ID}..."
  while true; do
    CMD_ID="$(aws "${PROFILE_ARGS[@]}" ssm send-command \
      --instance-ids "$INSTANCE_ID" \
      --document-name "AWS-RunShellScript" \
      --parameters 'commands=["test -f /var/log/nanofetch-bootstrap.done && systemctl is-active --quiet nitro-enclaves-allocator.service && ls -la /dev/nitro_enclaves"]' \
      --query 'Command.CommandId' \
      --output text)"

    while true; do
      CMD_STATUS="$(aws "${PROFILE_ARGS[@]}" ssm get-command-invocation \
        --command-id "$CMD_ID" \
        --instance-id "$INSTANCE_ID" \
        --query 'Status' \
        --output text 2>/dev/null || echo "Pending")"
      if [[ "$CMD_STATUS" == "Success" || "$CMD_STATUS" == "Failed" || "$CMD_STATUS" == "Cancelled" || "$CMD_STATUS" == "TimedOut" ]]; then
        break
      fi
      if (( SECONDS >= DEADLINE )); then
        echo "ERROR: Timed out waiting for SSM bootstrap check on ${INSTANCE_ID}." >&2
        exit 1
      fi
      sleep 3
    done

    if [[ "$CMD_STATUS" == "Success" ]]; then
      echo "Nitro bootstrap verified active on ${INSTANCE_ID}."
      break
    fi
    if (( SECONDS >= DEADLINE )); then
      echo "ERROR: Nitro bootstrap check failed on ${INSTANCE_ID} (status=${CMD_STATUS})." >&2
      echo "Inspect /var/log/nanofetch-bootstrap.log via: aws ssm start-session --target ${INSTANCE_ID}" >&2
      exit 1
    fi
    sleep 5
  done
fi

echo ""
echo "========================================"
echo "NanoFetch Stage 1 Nitro EC2 host is UP"
echo "  Stage:           ${STAGE}"
echo "  Instance ID:     ${INSTANCE_ID}"
echo "  Public IP:       ${PUBLIC_IP:-pending}"
echo "  Parent API URL:  http://${PUBLIC_IP:-<pending>}:${NANOFETCH_PARENT_PORT:-8080}"
echo "  Allowed CIDR:    ${NANOFETCH_ALLOWED_CIDR}"
echo "  Artifact Bucket: ${ARTIFACT_BUCKET}"
echo ""
echo "Useful commands:"
echo "  Status:   pnpm e2e:status ${STAGE}"
echo "  Shell:    aws ssm start-session --target ${INSTANCE_ID}"
echo "  Destroy:  pnpm e2e:destroy ${STAGE}"
echo "========================================"
