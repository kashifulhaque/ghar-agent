#!/bin/bash
# Build the computer's disk from the Debian 13 genericcloud image.
# Run on the host (bazzite) after install.sh has built the image.
#
#   provision.sh [--force]
#
# Refuses to replace an existing disk.qcow2 unless you pass --force. Boots the
# VM once with a cloud-init seed attached, waits for cloud-init to finish, and
# shuts the guest down. The seed is never attached in normal runs.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DIR="${COMPUTER_DIR:-$HOME/.local/share/claude-bot-computer}"
IMAGE="${COMPUTER_IMAGE:-localhost/claude-computer:latest}"
BASE_URL="https://cloud.debian.org/images/cloud/trixie/latest"
BASE_NAME="debian-13-genericcloud-amd64.qcow2"
DISK_SIZE="${COMPUTER_DISK_SIZE:-40G}"
WAIT_MINUTES="${COMPUTER_PROVISION_MINUTES:-60}"
CTR=claude-computer-provision
UNIT="${COMPUTER_UNIT:-claude-computer.service}"

force=0
[ "${1:-}" = "--force" ] && force=1

log() { echo "provision: $*"; }
die() { echo "provision: $*" >&2; exit 1; }

# podman run with the computer directory mounted.
pr() { podman run --rm -v "$DIR:/computer:Z" "$@"; }

[ -f "$HERE/user-data" ] && [ -f "$HERE/guestctl.py" ] || die "run this script from deploy/computer"
podman image exists "$IMAGE" || die "image $IMAGE is missing; run install.sh first"
systemctl --user is-active --quiet "$UNIT" && die "$UNIT is running; stop it first"
podman container exists "$CTR" && die "container $CTR exists; remove it with: podman rm -f $CTR"

mkdir -p "$DIR/run"
if [ -e "$DIR/disk.qcow2" ]; then
  [ "$force" = 1 ] || die "$DIR/disk.qcow2 exists; pass --force to replace it"
  log "removing existing disk (--force)"
  rm -f "$DIR/disk.qcow2"
fi

mkdir -p "$DIR/provision-tmp"

cleanup() {
  podman rm -f "$CTR" >/dev/null 2>&1 || true
  rm -f "$DIR/seed.img"
}
trap cleanup EXIT

# 1. Download the base image and verify its SHA512.
TMP="$DIR/provision-tmp"
if [ ! -f "$TMP/$BASE_NAME" ]; then
  log "downloading $BASE_NAME"
  curl -fSL --retry 3 --progress-bar -o "$TMP/$BASE_NAME.part" "$BASE_URL/$BASE_NAME"
  mv "$TMP/$BASE_NAME.part" "$TMP/$BASE_NAME"
fi
curl -fsSL -o "$TMP/SHA512SUMS" "$BASE_URL/SHA512SUMS"
expected="$(awk -v n="$BASE_NAME" '$2 == n {print $1}' "$TMP/SHA512SUMS")"
[ -n "$expected" ] || die "no checksum for $BASE_NAME in SHA512SUMS"
actual="$(sha512sum "$TMP/$BASE_NAME" | awk '{print $1}')"
if [ "$expected" != "$actual" ]; then
  rm -f "$TMP/$BASE_NAME"
  die "SHA512 mismatch for $BASE_NAME; deleted the download"
fi
log "checksum verified"

# 2. Create the disk.
cp --reflink=auto "$TMP/$BASE_NAME" "$DIR/disk.qcow2.new"
pr --entrypoint qemu-img "$IMAGE" resize /computer/disk.qcow2.new "$DISK_SIZE" >/dev/null
mv "$DIR/disk.qcow2.new" "$DIR/disk.qcow2"

# 3. Build the NoCloud seed: a FAT image labeled CIDATA.
cp "$HERE/user-data" "$HERE/meta-data" "$TMP/"
pr --entrypoint sh "$IMAGE" -c '
  set -e
  cd /computer/provision-tmp
  rm -f ../seed.img
  truncate -s 4M ../seed.img
  mkfs.vfat -n CIDATA ../seed.img >/dev/null
  mcopy -i ../seed.img user-data meta-data ::
'

# 4. Boot with the seed attached. cloud-init installs the packages, swaps the
# cloud kernel for the full one, and powers the guest off. The cloud kernel has
# no virtio-console driver, so the guest agent isn't available in this phase.
start_vm() {
  podman run -d --name "$CTR" --device /dev/kvm -v "$DIR:/computer:Z" \
    -e COMPUTER_NO_LOADVM=1 "$@" \
    ${COMPUTER_MEMORY_MIB:+-e COMPUTER_MEMORY_MIB} ${COMPUTER_CPUS:+-e COMPUTER_CPUS} \
    "$IMAGE" >/dev/null
}
running() { [ "$(podman inspect -f '{{.State.Running}}' "$CTR" 2>/dev/null || echo false)" = true ]; }

log "booting the guest to run cloud-init (this takes 10 to 30 minutes)"
start_vm -e COMPUTER_SEED=/computer/seed.img
deadline=$(( $(date +%s) + WAIT_MINUTES * 60 ))
while running; do
  [ "$(date +%s)" -lt "$deadline" ] || die "timed out after $WAIT_MINUTES minutes waiting for cloud-init; see $DIR/run/console.log"
  sleep 10
done
podman rm -f "$CTR" >/dev/null
rm -f "$DIR/seed.img"
log "cloud-init finished and the guest powered off"

# 5. Boot again without the seed, on the full kernel, and check the guest.
log "booting without the seed to check the guest"
start_vm
ready=0
for _ in $(seq 120); do
  running || break
  if python3 "$HERE/guestctl.py" ping >/dev/null 2>&1; then ready=1; break; fi
  sleep 2
done
[ "$ready" = 1 ] || die "the guest agent didn't answer after the second boot; see $DIR/run/console.log"
ok=0
for _ in $(seq 60); do
  if python3 "$HERE/guestctl.py" exec --user agent \
       'test -f /var/lib/computer-provisioned && DISPLAY=:0 xdotool getdisplaygeometry' 2>/dev/null \
       | grep -qx '1280 800'; then ok=1; break; fi
  sleep 2
done
[ "$ok" = 1 ] || die "the desktop didn't come up at 1280x800; see $DIR/run/console.log"
log "the desktop is up at 1280x800; shutting down the guest"
python3 "$HERE/guestctl.py" exec 'systemctl poweroff' >/dev/null 2>&1 || true
for _ in $(seq 60); do running || break; sleep 2; done
if running; then
  log "guest did not power off; asking QEMU to quit"
  python3 "$HERE/guestctl.py" qmp quit >/dev/null || true
  sleep 3
fi
podman rm -f "$CTR" >/dev/null 2>&1 || true

pr --entrypoint qemu-img "$IMAGE" check /computer/disk.qcow2 | tail -3
rm -rf "$TMP"
log "done: $DIR/disk.qcow2"
