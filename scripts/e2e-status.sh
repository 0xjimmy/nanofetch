#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

STAGE="${1:-${NANOFETCH_STAGE:-e2e-nitro}}"
PARENT_PORT="${NANOFETCH_PARENT_PORT:-8080}"

"$ROOT_DIR/scripts/e2e-check-aws.sh"

PROFILE_ARGS=()
if [[ -n "${AWS_PROFILE:-}" ]]; then
  PROFILE_ARGS=(--profile "$AWS_PROFILE")
fi

echo ""
echo "==> Nitro EC2 instances for stage '${STAGE}':"
aws "${PROFILE_ARGS[@]}" ec2 describe-instances \
  --filters \
    "Name=tag:Project,Values=nanofetch" \
    "Name=tag:Stage,Values=${STAGE}" \
    "Name=tag:Role,Values=nitro-prover" \
  --query 'Reservations[].Instances[].{InstanceId:InstanceId,State:State.Name,Type:InstanceType,PublicIp:PublicIpAddress,EnclaveEnabled:EnclaveOptions.Enabled}' \
  --output table

PUBLIC_IP="$(aws "${PROFILE_ARGS[@]}" ec2 describe-instances \
  --filters \
    "Name=tag:Project,Values=nanofetch" \
    "Name=tag:Stage,Values=${STAGE}" \
    "Name=tag:Role,Values=nitro-prover" \
    "Name=instance-state-name,Values=running" \
  --query 'Reservations[0].Instances[0].PublicIpAddress' \
  --output text 2>/dev/null || true)"

if [[ -n "$PUBLIC_IP" && "$PUBLIC_IP" != "None" ]]; then
  echo ""
  echo "==> Probing parent /health at http://${PUBLIC_IP}:${PARENT_PORT}/health ..."
  if curl -fsS --max-time 5 "http://${PUBLIC_IP}:${PARENT_PORT}/health"; then
    echo ""
  else
    echo "(Parent API not listening yet — expected until Stage 1 Go binaries are deployed to the host.)"
  fi
fi
