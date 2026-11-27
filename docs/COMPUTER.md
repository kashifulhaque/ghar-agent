# Computer

The computer is an on-demand Debian 13 desktop that the agent and the owner
share. It runs as a KVM guest under QEMU, inside a rootless Podman container on
`bazzite`. It's off by default. Power off saves the guest's RAM into the disk,
so power on resumes open windows and browser tabs.

While the computer is on, the bot stops host services that hold a lot of RAM or
VRAM, and starts them again at power off if they were running before.

This document is the contract between the runtime files in `deploy/computer/`,
the server code in `src/computer/`, and the UI. `src/shared/protocol.ts` holds
the wire types (`ComputerState`, the `computer` server message, and the
`/api/computer*` routes).

## Host layout

All paths are on `bazzite`. `COMPUTER_DIR` defaults to
`~/.local/share/claude-bot-computer`.

| Path | Owner | Purpose |
|---|---|---|
| `COMPUTER_DIR/disk.qcow2` | runtime | Guest disk, 40 GiB sparse. Internal snapshot `saved` holds the RAM state. |
| `COMPUTER_DIR/run/qmp.sock` | QEMU | QMP control socket. |
| `COMPUTER_DIR/run/qga.sock` | QEMU | QEMU guest agent channel (virtio-serial). |
| `COMPUTER_DIR/run/vnc.sock` | QEMU | VNC server for the guest display. No password; the socket is the boundary. |
| `COMPUTER_DIR/run/` (other files) | server | Scratch, for example `screendump` output. |
| `COMPUTER_DIR/state.json` | server | Services to restore, power history. Survives bot restarts. |

The container mounts `COMPUTER_DIR` at `/computer`. A path that QEMU writes,
such as a `screendump` file name, uses the container path
(`/computer/run/shot.png`), and the server reads it at the host path.

## Runtime (`deploy/computer/`)

- `Containerfile` builds `localhost/claude-computer:latest`: a small Fedora
  image with `qemu-system-x86_64` (KVM), `qemu-img`, and `run.sh`.
- `run.sh` is the entrypoint. It reads `COMPUTER_MEMORY_MIB` (default `5120`)
  and `COMPUTER_CPUS` (default `4`). If `disk.qcow2` has an internal snapshot
  named `saved`, it adds `-loadvm saved`. It removes stale sockets before it
  starts QEMU in the foreground with `-display none` and these devices:
  q35, `-cpu host`, virtio disk, `virtio-vga` at 1280x800, `qemu-xhci` with
  `usb-tablet` (absolute pointer), virtio-net on user networking, virtio-serial
  with port `org.qemu.guest_agent.0` on `qga.sock`, `-qmp unix:...qmp.sock`,
  and `-vnc unix:...vnc.sock`.
- `claude-computer.container` is a user Quadlet that produces
  `claude-computer.service`. It has no `[Install]` section, so it never starts
  at boot. It passes `/dev/kvm`, mounts `COMPUTER_DIR` with `:Z`, reads
  `~/.config/claude-bot/env` for the memory and CPU settings, and sets
  `TimeoutStopSec=120`.
- `provision.sh` builds `disk.qcow2` once, from the Debian 13 `genericcloud`
  image and a cloud-init seed.

Changing the memory size, CPU count, or device list makes the `saved` snapshot
unusable. The server deletes the snapshot (`qemu-img snapshot -d`) when the
configured size differs from the size recorded in `state.json`, and boots cold.

## Guest

- Debian 13, user `agent` with passwordless `sudo`, hostname `computer`.
- LXQt on Xorg at 1280x800, LightDM autologin as `agent`. Screen lock,
  screensaver, and DPMS are off.
- `qemu-guest-agent` runs at boot.
- Packages: Chromium, Firefox ESR, Python 3 with `pip` and `venv`, Git, curl,
  `build-essential`, `xdotool`, and `scrot`.

## Server (`src/computer/`)

Configuration comes from the environment:

| Variable | Default | Meaning |
|---|---|---|
| `COMPUTER_ENABLED` | off | `1` turns the feature on. |
| `COMPUTER_DIR` | `~/.local/share/claude-bot-computer` | Host directory. |
| `COMPUTER_UNIT` | `claude-computer.service` | User unit to start and stop. |
| `COMPUTER_MEMORY_MIB` | `5120` | Guest RAM. |
| `COMPUTER_CPUS` | `4` | Guest vCPUs. |
| `COMPUTER_SUSPEND_UNITS` | `llama-router.service,d1.service` | User units to stop while on. |
| `COMPUTER_IDLE_MINUTES` | `60` | Idle time before auto-off; `0` disables it. |

### Power on

1. For each unit in `COMPUTER_SUSPEND_UNITS`, record whether it's active, then
   stop the active ones. Write the list to `state.json` before stopping
   anything.
2. Start `COMPUTER_UNIT`, wait for `qmp.sock`, and connect over QMP.
3. Wait for the guest agent to answer `guest-ping`. After a resume, set the
   guest clock with `guest-set-time`.
4. Report `power: "on"`.

### Power off

1. Over QMP, run `human-monitor-command` with `savevm saved`, then `quit`.
2. Stop `COMPUTER_UNIT`.
3. Start the units recorded in `state.json`, then clear the list.

If the bot starts and finds a recorded list while the unit isn't active, it
restores those units. If power on fails, the server stops the unit and restores
the units at once. A failed restore sets `power: "error"` and keeps the list,
so the next power off retries it.

### Agent tools

The in-process MCP server is named `computer`. It loads in every chat and bot
when the feature is on.

| Tool | Approval | What it does |
|---|---|---|
| `power` | On: asks inside the handler, in every mode. Off: follows the mode. | Turns the computer on or off. |
| `status` | Allowed | Returns `ComputerState` as text. |
| `computer` | `screenshot` is allowed; other actions follow the mode. | Screen actions modeled on Anthropic's computer-use tool. |
| `shell` | Follows the mode | Runs a command in the guest as `agent` (through `guest-exec` and `runuser -l agent`), with `DISPLAY=:0`. Returns exit code, stdout, and stderr. |

The `computer` tool takes an `action` and these actions:

- `screenshot`: returns a PNG image content block, from QMP `screendump`.
- `left_click`, `right_click`, `middle_click`, `double_click`, and
  `mouse_move` take `coordinate: [x, y]`.
- `left_click_drag` takes `start_coordinate` and `coordinate`.
- `scroll` takes `coordinate`, `scroll_direction`, and `scroll_amount`.
- `type` takes `text`.
- `key` takes `text` in xdotool syntax, for example `ctrl+l` or `Return`.
- `wait` takes `duration` in seconds.

Pointer input goes through QMP `input-send-event` with absolute coordinates
scaled to 0-32767. Keys use QMP qcodes. `type` sends ASCII through qcodes and
falls back to `xdotool type` through the guest agent for other characters.
Every action except `screenshot` and `wait` returns a screenshot taken about
half a second later. Tools that need the computer on return an error that
names the `power` tool when it's off.

### Idle auto-off

Activity is any agent tool call or viewer input. With no activity for
`COMPUTER_IDLE_MINUTES` and no viewer attached, the server powers off.

### VNC socket

`/api/computer/vnc` checks origin and session like the terminal socket, then
passes binary frames both ways between the browser and `vnc.sock`. It refuses
with 409 unless power is `on`. noVNC in the browser speaks RFB directly.
