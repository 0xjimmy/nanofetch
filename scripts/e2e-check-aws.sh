#!/usr/bin/env bash
set -euo pipefail

if ! command -v aws >/dev/null 2>&1; then
  echo "ERROR: aws CLI is not installed. Install AWS CLI v2 first." >&2
  exit 1
fi

PROFILE_ARGS=()
if [[ -n "${AWS_PROFILE:-}" ]]; then
  PROFILE_ARGS=(--profile "$AWS_PROFILE")
fi

if ! IDENTITY="$(aws "${PROFILE_ARGS[@]}" sts get-caller-identity --output json 2>&1)"; then
  echo "ERROR: AWS CLI is not authenticated or session expired." >&2
  echo "$IDENTITY" >&2
  echo "" >&2
  echo "Reauthenticate with:" >&2
  if [[ -n "${AWS_PROFILE:-}" ]]; then
    echo "  aws login --profile $AWS_PROFILE" >&2
  else
    echo "  aws login" >&2
  fi
  exit 1
fi

REGION="$(aws "${PROFILE_ARGS[@]}" configure get region 2>/dev/null || echo "${AWS_REGION:-${AWS_DEFAULT_REGION:-us-east-1}}")"
echo "AWS authentication succeeded (region=${REGION})."
