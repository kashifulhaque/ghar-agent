#!/bin/bash
# Install the computer runtime on the host (bazzite). Idempotent.
# Builds the image from the deployed copy of this folder and installs the
# user Quadlet. Run provision.sh afterward to create the disk.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DIR="${COMPUTER_DIR:-$HOME/.local/share/claude-bot-computer}"
QUADLETS="$HOME/.config/containers/systemd"

mkdir -p "$DIR/run" "$QUADLETS"
chmod 700 "$DIR"

podman build -q -t localhost/claude-computer:latest "$HERE" >/dev/null
echo "install: built localhost/claude-computer:latest"

if ! cmp -s "$HERE/claude-computer.container" "$QUADLETS/claude-computer.container"; then
  install -m 644 "$HERE/claude-computer.container" "$QUADLETS/claude-computer.container"
  echo "install: updated the Quadlet"
fi
systemctl --user daemon-reload
# Fails loudly if Quadlet rejected the file.
systemctl --user cat claude-computer.service >/dev/null
echo "install: claude-computer.service is ready"

if [ ! -f "$DIR/disk.qcow2" ]; then
  echo "install: no disk yet; run $HERE/provision.sh"
fi
