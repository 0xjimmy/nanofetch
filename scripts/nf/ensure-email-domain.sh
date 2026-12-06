#!/usr/bin/env bash
# Cloudflare domains can serve several stages. Keep the domain when a stage is removed.
set -euo pipefail
domain=${SENDER_DOMAIN:?Set the sender domain}
enabled() {
  pnpm exec wrangler email sending list "$domain" | awk -F '│' -v target="$domain" '
    { gsub(/^[[:space:]]+|[[:space:]]+$/, "", $2); gsub(/^[[:space:]]+|[[:space:]]+$/, "", $3) }
    $2 == target && $3 == "yes" { found=1 }
    END { exit !found }'
}
if enabled; then exit 0; fi
# A concurrent stage can create the domain between the list and create calls.
pnpm exec wrangler email sending enable "$domain" || enabled
