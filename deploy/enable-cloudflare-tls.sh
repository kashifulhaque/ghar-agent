#!/usr/bin/env bash
# Switches the Claude bot's Caddy on bazzite from its internal CA to a trusted
# Let's Encrypt certificate through a Cloudflare DNS-01 challenge.
#
# Run on bazzite:  sudo ~/claude-bot/deploy/enable-cloudflare-tls.sh
# You need a Cloudflare API token with Zone:Read and DNS:Edit on ifkash.dev.
# The script reads it without echoing and stores it only in
# /etc/claude-bot/caddy.env (root, mode 0600).
set -euo pipefail

ENV_FILE=/etc/claude-bot/caddy.env
[ "$(id -u)" -eq 0 ] || { echo "Run this with sudo." >&2; exit 1; }

read -rsp "Cloudflare API token: " TOKEN; echo
[ -n "$TOKEN" ] || { echo "No token entered." >&2; exit 1; }

STATUS=$(curl -fsS -H "Authorization: Bearer $TOKEN" \
  https://api.cloudflare.com/client/v4/user/tokens/verify | grep -o '"status":"[a-z]*"' || true)
[ "$STATUS" = '"status":"active"' ] || { echo "Cloudflare didn't accept the token." >&2; exit 1; }

umask 077
{
  echo "BOT_HOST=bot.ifkash.dev"
  echo "TLS_MODE=cloudflare"
  echo "CF_API_TOKEN=$TOKEN"
} > "$ENV_FILE"
chmod 0600 "$ENV_FILE"

systemctl restart claude-bot-caddy
echo "Waiting for the certificate (up to 2 minutes)..."
for _ in $(seq 1 24); do
  sleep 5
  ISSUER=$(echo | openssl s_client -connect 192.168.1.4:443 -servername bot.ifkash.dev 2>/dev/null \
    | openssl x509 -noout -issuer 2>/dev/null || true)
  case "$ISSUER" in
    *"Let's Encrypt"*|*"ZeroSSL"*) echo "Done. Issuer: $ISSUER"; exit 0 ;;
  esac
done
echo "No trusted certificate yet. Check: journalctl -u claude-bot-caddy -n 50" >&2
exit 1
