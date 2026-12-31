#!/usr/bin/env bash
set -euo pipefail

region=$(jq -er '.aws.region | select(type == "string" and test("^[a-z]{2}(-[a-z]+)+-[0-9]+\\z"))' nanofetch.config.json)
if [[ -n ${EXPECTED_AWS_REGION:-} && $EXPECTED_AWS_REGION != "$region" ]]; then
  echo "The AWS_REGION variable conflicts with aws.region in nanofetch.config.json." >&2
  exit 1
fi
printf 'AWS_REGION=%s\nAWS_DEFAULT_REGION=%s\n' "$region" "$region" >> "$GITHUB_ENV"
