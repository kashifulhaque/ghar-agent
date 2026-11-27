#!/bin/bash
# Entrypoint of the claude-computer container. Runs QEMU in the foreground.
#
# Environment (all optional):
#   COMPUTER_MEMORY_MIB  Guest RAM in MiB. Default 5120.
#   COMPUTER_CPUS        Guest vCPUs. Default 4.
#   COMPUTER_SEED        Path of a cloud-init seed image to attach (provisioning only).
#   COMPUTER_NO_LOADVM   Set to 1 to boot cold even when a snapshot exists.
set -euo pipefail

DIR=/computer
RUN="$DIR/run"
DISK="$DIR/disk.qcow2"
MEM="${COMPUTER_MEMORY_MIB:-5120}"
CPUS="${COMPUTER_CPUS:-4}"

[ -f "$DISK" ] || { echo "run.sh: $DISK is missing; run provision.sh first" >&2; exit 1; }
mkdir -p "$RUN"
rm -f "$RUN"/qmp.sock "$RUN"/qga.sock "$RUN"/vnc.sock

args=(
  -name computer
  -machine q35,accel=kvm
  -cpu host
  -m "$MEM" -smp "$CPUS"
  -display none
  -serial "file:$RUN/console.log"
  -qmp "unix:$RUN/qmp.sock,server=on,wait=off"
  -vnc "unix:$RUN/vnc.sock"
  -drive "file=$DISK,if=none,id=disk0,format=qcow2,cache=writeback,discard=unmap"
  -device virtio-blk-pci,drive=disk0,bootindex=1
  -device virtio-vga,xres=1280,yres=800
  -device qemu-xhci,id=xhci
  -device usb-tablet,bus=xhci.0
  -device virtio-net-pci,netdev=net0
  -netdev user,id=net0
  -device virtio-serial-pci
  -chardev "socket,path=$RUN/qga.sock,server=on,wait=off,id=qga0"
  -device virtserialport,chardev=qga0,name=org.qemu.guest_agent.0
  -device virtio-balloon-pci
  -rtc base=utc,clock=host
)

if [ -n "${COMPUTER_SEED:-}" ]; then
  args+=(-drive "file=$COMPUTER_SEED,if=none,id=seed0,format=raw,readonly=on"
         -device virtio-blk-pci,drive=seed0)
fi

# Resume from the internal snapshot when there is one. Nothing else has the
# disk open at this point, so qemu-img can read it.
if [ "${COMPUTER_NO_LOADVM:-0}" != 1 ] \
   && qemu-img snapshot -l "$DISK" 2>/dev/null | awk 'NR>2 {print $2}' | grep -qx saved; then
  echo "run.sh: resuming snapshot 'saved'"
  args+=(-loadvm saved)
else
  echo "run.sh: cold boot"
fi

exec qemu-system-x86_64 "${args[@]}"
