#!/usr/bin/env bash
# Cloudflare domains can serve several stages. Keep the domain when a stage is removed.
set -euo pipefail
domain=${SENDER_DOMAIN:?Set the sender domain}
domain=$(printf '%s' "$domain" | tr '[:upper:]' '[:lower:]')
enabled() {
  pnpm exec wrangler email sending list "$domain" | awk -F '│' -v target="$domain" '
    { gsub(/^[[:space:]]+|[[:space:]]+$/, "", $2); gsub(/^[[:space:]]+|[[:space:]]+$/, "", $3) }
    $2 == target && $3 == "yes" { found=1 }
    END { exit !found }'
}
if enabled; then exit 0; fi
# The production zone is managed manually. Never enable sending during deploy.
if [[ "$domain" == nanofetch.dev ]]; then
  echo "Cannot verify Cloudflare Email Sending for $domain. Keep the existing AUTH_EMAIL_FROM." >&2
  exit 1
fi
# A concurrent stage can create the domain between the list and create calls.
pnpm exec wrangler email sending enable "$domain" || enabled
