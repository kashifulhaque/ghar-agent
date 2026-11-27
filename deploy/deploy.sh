#!/usr/bin/env bash
# Deploys the Claude bot from this checkout to bazzite and restarts it.
# Usage: deploy/deploy.sh [ssh-host]   (default: bazzite)
set -euo pipefail

HOST="${1:-bazzite}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"

# Prebuild Shiki, KaTeX, and Mermaid into web/public/vendor (see web/vendor/build.ts).
(cd "$ROOT" && bun web/vendor/build.ts)

rsync -az --delete \
  --exclude node_modules --exclude data --exclude .git \
  --exclude .env --exclude '.env.*' --exclude 'client_secret_*.json' \
  --include 'workspace/.claude/***' --exclude 'workspace/*' \
  "$ROOT/" "$HOST:claude-bot/"

ssh "$HOST" 'bash -s' <<'EOF'
set -euo pipefail
cd ~/claude-bot
/home/linuxbrew/.linuxbrew/bin/bun install --frozen-lockfile --production
mkdir -p ~/.config/systemd/user data
install -m 0644 deploy/claude-bot.service ~/.config/systemd/user/claude-bot.service
# The computer runtime: image and Quadlet. provision.sh builds the disk once (see README).
bash deploy/computer/install.sh
systemctl --user daemon-reload
systemctl --user enable claude-bot >/dev/null 2>&1
systemctl --user restart claude-bot
sleep 2
systemctl --user is-active claude-bot
curl -fsS http://127.0.0.1:8787/healthz && echo
EOF
