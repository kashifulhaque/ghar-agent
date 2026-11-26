# Claude bot

A private Claude agent that runs on `bazzite` with your Claude subscriptions.
You use it from a web app at `https://bot.ifkash.dev`, on the home LAN or over
your WireGuard VPN. It can work on `bazzite` (shell, files, web) and reach
`ifkash-vm` over SSH, and it asks before every action with a side effect.

For the design and the reasons behind it, see [docs/PLAN.md](docs/PLAN.md).

## Finish setup

Four steps need you, because they need your Cloudflare account, your passkey,
or your iPhone.

### 1. Add the DNS record

In the Cloudflare dashboard for `ifkash.dev`, add this record:

| Type | Name | Content | Proxy status |
|---|---|---|---|
| A | `bot` | `192.168.1.4` | DNS only |

Don't add an AAAA record. The name points at a private address on purpose:
it works only on your LAN and through the VPN.

### 2. Turn on the trusted certificate

Caddy on `bazzite` uses its own untrusted CA until it has a Cloudflare token.

1. In Cloudflare, create an API token with **Zone > Zone > Read** and
   **Zone > DNS > Edit**, limited to the `ifkash.dev` zone.
2. On `bazzite`, run the following command and paste the token when asked:

   ```bash
   sudo ~/claude-bot/deploy/enable-cloudflare-tls.sh
   ```

   The script checks the token, stores it in `/etc/claude-bot/caddy.env`
   (root only), restarts Caddy, and waits for a Let's Encrypt certificate.

### 3. Enroll your passkeys

On `bazzite`, create a single-use enrollment link:

```bash
cd ~/claude-bot && bun run enroll
```

Open the link within 10 minutes on your iPhone and save the passkey. Run the
command again for each device, for example your Mac.

### 4. Set up the iPhone

1. In the WireGuard app, edit your tunnel:
   - If **Allowed IPs** is `0.0.0.0/0`, turn off **Exclude private IPs**.
   - Otherwise, add `192.168.1.4/32` to **Allowed IPs**.
   - Set **Persistent keepalive** to `25`.
2. Optional: in **On-Demand activation**, connect on cellular and on Wi-Fi
   except your home network.
3. In Safari, open `https://bot.ifkash.dev`, sign in, tap **Share**, and then
   tap **Add to Home Screen**.
4. Optional: in the app, open **Settings** and turn on **Notify me about
   approvals**.

To check the VPN path, turn off Wi-Fi, connect the VPN, and open the app. With
the VPN off, the app must not load.

## Use it

- **Models:** pick a model in the header. Sonnet 5.5 is the default.
  Switching mid-conversation keeps the conversation.
- **Effort and thinking:** the model menu sets effort (**Default**, **Low**
  to **Max**; higher thinks longer and uses more quota) and **Show thinking**,
  which shows summaries of Claude's reasoning above each reply. Thinking
  itself is always on; Claude decides how much to think, so easy questions
  often have no summary.
- **Composer:** Markdown with shortcuts (Cmd+B, Cmd+I, Cmd+E, Cmd+K) and a
  preview; attach files with the paperclip, drag and drop, or paste (images go
  to Claude directly, other files by path); type `@` to mention a file on
  `bazzite`, `/` for commands such as `/effort high` or `/new`, and use the
  mic for dictation where the browser supports it.
- **Accounts:** **Personal** (Claude Pro) or **Work** (Claude Team). When the
  personal quota runs out, a banner offers **Continue on work account**.
- **Approvals:** read-only work (reading files, searching, web search, and
  commands Claude Code classifies as read-only, such as `uname`) runs without
  asking. Anything else, including fetching a web page, shows the exact
  command, URL, or diff and waits for **Allow once**, **Allow for this
  conversation**, or **Deny**. Unanswered approvals expire after 30 minutes.
- **Never allowed:** reading secrets (`~/.ssh`, cloud and GitHub credentials,
  Claude logins, the bot's own data), editing shell start-up files or
  `~/.config/systemd`, editing the bot's own code, `sudo`, and `rpm-ostree`.
  The bot's working folder, `~/claude-bot/workspace`, stays writable.
- **`ifkash-vm`:** the bot connects as `ssh ifkash-vm` with its own key, from
  `bazzite`'s Tailscale address only. Every SSH command asks first.

## Operate it

The following table lists where everything runs on `bazzite`:

| Piece | Where | Commands |
|---|---|---|
| Bot server | systemd user unit `claude-bot`, `127.0.0.1:8787` | `systemctl --user status claude-bot`, `journalctl --user -u claude-bot -f` |
| Caddy | rootful Quadlet `claude-bot-caddy`, ports 443 on `192.168.1.4` and `100.115.46.42` | `sudo systemctl status claude-bot-caddy`, `sudo journalctl -u claude-bot-caddy -f` |
| Data | `~/claude-bot/data/bot.sqlite`, `vapid.json` | Back up the folder. |
| Bot's working folder | `~/claude-bot/workspace` | Its `.claude/CLAUDE.md` holds the bot's instructions. |
| Transcripts | `~/.claude-personal/projects/` and `~/.claude/projects/` | Written by Claude Code. |
| Caddy config | `/etc/claude-bot/Caddyfile`, `/etc/claude-bot/caddy.env` | Source in [deploy/](deploy/). |

Other changes made for the bot:

- `bazzite` firewall: two rich rules in zone `FedoraWorkstation` that open TCP
  443 to `192.168.1.0/24` and `100.66.123.74/32`.
- `ifkash-vm`: a DNAT rule in the WireGuard container's `wg0.conf`
  (backup `wg0.conf.bak-2026-11-26`), and the bot's key in
  `~/.ssh/authorized_keys` (backup `authorized_keys.bak-2026-11-26`).
- `bazzite`: `~/.ssh/id_ed25519_claude_bot` and a `Host ifkash-vm` entry in
  `~/.ssh/config`.

### Deploy a change

From this checkout on the Mac:

```bash
deploy/deploy.sh
```

It copies the code to `~/claude-bot` on `bazzite`, installs dependencies,
restarts the service, and prints `/healthz`. It never copies `data/` or the
bot's working files.

### Update the Agent SDK

The SDK version is pinned, and it bundles Claude Code. After an update, run the
live checks, because switching accounts mid-conversation relies on copying
transcripts, which the SDK doesn't document:

```bash
bun test
```

```bash
deploy/deploy.sh
```

Then, on `bazzite`, start a dev instance and run the live end-to-end check
(it uses both accounts and costs a few cents):

```bash
cd ~/claude-bot && systemd-run --user --unit=claude-bot-dev --collect -p WorkingDirectory=$HOME/claude-bot -E DEV_NO_AUTH=1 -E PORT=8789 -E PUBLIC_ORIGIN=http://localhost:8789 -E RP_ID=localhost -E DATA_DIR=/tmp/cb-dev -E PATH=$PATH bun src/server.ts
```

```bash
bun spikes/e2e.ts http://localhost:8789 && bun spikes/deny.ts http://localhost:8789 sonnet
```

```bash
systemctl --user stop claude-bot-dev
```

### Develop the UI

The mock server serves the UI with scripted conversations and no Claude calls:

```bash
bun web/dev/mock-server.ts
```

Open `http://localhost:8788`. Type `/quota`, `/warn`, `/reset`, or `/error` to
trigger those states.

## Project layout

- `src/`: server. `agent/` runs the SDK, `auth/` handles passkeys, `ws/` is
  the WebSocket hub, `db/` is SQLite, and `shared/protocol.ts` is the contract
  with the UI.
- `web/`: Preact UI, PWA files in `web/public/`, and the mock server in
  `web/dev/`.
- `workspace/.claude/`: the bot's instructions.
- `deploy/`: systemd unit, Caddy Quadlet and Caddyfile, deploy and TLS scripts.
- `scripts/enroll-passkey.ts`: enrollment links.
- `spikes/`: the Milestone 0 runner and the live end-to-end check.
