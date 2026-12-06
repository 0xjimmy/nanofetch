#!/usr/bin/env bash
set -euo pipefail
umask 077

secret_arn=${1:?Pass the Secrets Manager ARN that holds the tunnel token}
if [[ ! "$secret_arn" =~ ^arn:aws(-[a-z]+)?:secretsmanager:[a-z0-9-]+:[0-9]{12}:secret:[A-Za-z0-9/_+=.@-]+$ ]]; then
  echo "Invalid tunnel secret ARN" >&2
  exit 1
fi
secret_region=$(cut -d: -f4 <<<"$secret_arn")
if ! command -v cloudflared >/dev/null; then
  curl -fsS https://pkg.cloudflare.com/cloudflared.repo -o /etc/yum.repos.d/cloudflared.repo
  dnf install -y cloudflared
fi
token_file=$(mktemp /opt/nanofetch/tunnel-token.XXXXXX)
trap 'rm -f -- "$token_file"' EXIT
aws --region "$secret_region" secretsmanager get-secret-value --secret-id "$secret_arn" \
  --query 'SecretString' --output text > "$token_file"
if [[ ! -s "$token_file" ]] || grep -Fxq None "$token_file"; then
  echo "The tunnel secret has no token" >&2
  exit 1
fi
mv "$token_file" /opt/nanofetch/tunnel-token
cloudflared_path=$(command -v cloudflared)
cat > /etc/systemd/system/nanofetch-tunnel.service <<UNIT
[Unit]
Description=NanoFetch Cloudflare Tunnel
Wants=network-online.target nanofetch-parent.service
After=network-online.target nanofetch-parent.service

[Service]
ExecStart=$cloudflared_path tunnel --no-autoupdate run --token-file /opt/nanofetch/tunnel-token
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable nanofetch-tunnel.service
systemctl restart nanofetch-tunnel.service
