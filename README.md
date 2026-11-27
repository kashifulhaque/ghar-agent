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

### 5. Set up connectors and web search

Connectors need an OAuth client for each provider. The redirect URI for both
is `https://bot.ifkash.dev/api/connectors/oauth/callback`. The redirect
happens in your browser, so the server doesn't need to be public.

1. Create the Google client:
   1. In the [Google Cloud credentials page](https://console.cloud.google.com/apis/credentials),
      select or create a project.
   2. Enable the Gmail API, the Google Calendar API, and the Google Drive API.
   3. Configure the OAuth consent screen as **External**, then click
      **Publish app**. In testing status, Google expires refresh tokens after
      7 days. The app stays unverified, so at sign-in click **Advanced**, then
      **Go to … (unsafe)**.
   4. Create an OAuth client ID of type **Web application** with the
      redirect URI.
2. Create the GitHub client at
   [New OAuth App](https://github.com/settings/applications/new), with the
   homepage `https://bot.ifkash.dev` and the redirect URI as the callback URL.
3. Add the secrets to `~/.config/claude-bot/env` on `bazzite`, then restart the
   service:

   ```
   GOOGLE_OAUTH_CLIENT_ID=GOOGLE_CLIENT_ID
   GOOGLE_OAUTH_CLIENT_SECRET=GOOGLE_CLIENT_SECRET
   GITHUB_OAUTH_CLIENT_ID=GITHUB_CLIENT_ID
   GITHUB_OAUTH_CLIENT_SECRET=GITHUB_CLIENT_SECRET
   EXA_API_KEY=EXA_KEY
   ```

   Replace the values with your own. `GITHUB_CLIENT_ID` and
   `GITHUB_CLIENT_SECRET` (without `OAUTH_`) also work. Instead of the env
   file, you can paste the OAuth clients into **Connectors**, which stores them
   encrypted. Env values win.
4. In the app, open **Connectors** and click **Connect** on each one.

The Mac's `.env` and any `client_secret_*.json` stay on the Mac: they're
gitignored and `deploy/deploy.sh` doesn't copy them.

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
- **Permissions:** the shield menu in the header sets how tool calls get
  approved, per conversation. New chats start in the mode you used last.
  - **Manual:** read-only work (reading files, searching, web search, and
    commands Claude Code classifies as read-only, such as `uname`) runs
    without asking. Anything else, including fetching a web page, shows the
    exact command, URL, or diff and waits for **Allow once**, **Allow for this
    conversation**, or **Deny**. Unanswered approvals expire after 30 minutes.
  - **Accept edits:** file edits run without asking; commands still ask.
  - **Auto:** a classifier allows safe calls and asks only when it's unsure.
  - **Plan:** Claude reads and plans, then shows the plan for **Approve
    plan** or **Keep planning**. Approving returns to the earlier mode.
  - **Bypass:** nothing asks. Only the deny rules stop a call.

  If an account doesn't offer a mode (the work account's managed policy can
  turn off auto or bypass), the thread says so and shows the mode in effect.
- **Working folder:** the folder button in the header (next to the
  permission menu) sets where a chat works. Tap it to browse folders on
  `bazzite`, jump to **Home**, **Workspace**, or a recent folder, and tap **Use
  this folder**. It's disabled while a turn runs. A new chat starts in the
  folder the last chat used, else the workspace. The chat keeps its history
  because the server copies the session transcript to the new folder, and the
  thread shows the change. Claude reads and edits files in that folder
  without asking in **Accept edits** mode, and the folder's own `CLAUDE.md`
  loads. The workspace's standing instructions
  (`workspace/.claude/CLAUDE.md`) apply in every folder. The folder must be
  in your home folder or the workspace. The bot's data and code folders and
  secret folders are refused, and the deny rules apply everywhere.
- **Context:** the **CTX** meter in the header shows how full the context
  window is. Click it for the breakdown by category (system prompt, tools,
  memory files, messages, and free space), a precise recount, and **Compact
  now**. The snapshot updates after every turn.
- **Bots:** the **Bots** tab holds persistent agents. Each bot has a name,
  standing instructions, an account, a model, a permission mode (**Auto** by
  default), and a folder under `~/claude-bot/workspace/bots/` with a
  `MEMORY.md` that it maintains and that loads into each of its sessions.
  - **Working folder:** a separate setting from the memory folder. It's where
    the bot runs commands and edits project files, and it defaults to the
    workspace. Changing it moves the thread; runs already started keep their
    folder, and new runs use the new one.
  - **Thread:** **Talk to** opens the bot's main conversation. **Fresh
    session** starts a new session there; memory and routines stay.
  - **Routines:** a prompt on a schedule (at a time on chosen days, every few
    hours, or once). Each run is its own short conversation under **Runs**,
    so runs don't fill the thread. **Run** starts one now. A bot can propose
    its own routines; each one asks you first, in every mode.
  - **Reports:** a bot calls its `notify` tool when you should hear
    something. The report appears in its thread, on its page, and as a push
    notification. A run that ends without a report stays quiet, unless it
    fails.
  - **Share memory:** off by default. When on, the bot also reads and writes
    `bots/shared/MEMORY.md` and sees recent reports of other bots that share.
  - Routines skip a run when the account's quota is used up or the previous
    run is still going. Due routines wait while all four live slots are busy.
    Times use the server's time zone (`BOT_TIME_ZONE`, else `TZ`).
- **Never allowed:** reading secrets (`~/.ssh`, cloud and GitHub credentials,
  Claude logins, the bot's own data), editing shell start-up files or
  `~/.config/systemd`, editing the bot's own code, `sudo`, and `rpm-ostree`.
  The bot's working folder, `~/claude-bot/workspace`, stays writable.
- **`ifkash-vm`:** the bot connects as `ssh ifkash-vm` with its own key, from
  `bazzite`'s Tailscale address only. Every SSH command asks first.

### Connectors

The **Connectors** tab links Gmail, Google Calendar, Google Drive, and GitHub
through OAuth. Their tools then load as `mcp__<connector>__<tool>`.

- **Who gets them:** chats get every connected connector with **Use in
  chats** on. Each bot gets only the connectors you pick in its editor.
- **Approvals:** reads run without asking. Changes, such as a draft, a label,
  or an issue comment, follow the permission mode. Sends, deletes, shares,
  invites, closes, and merges ask in every mode, Bypass included, while **Ask
  before sending, deleting, or sharing** is on.
- **Calendar invites:** creating and editing events never emails guests.
  Inviting people is a separate tool that always counts as a send.
- **Tokens:** the server stores tokens encrypted with
  `data/connectors.key` and refreshes them when they expire. When a token stops
  working, the card shows **Reconnect**. **Disconnect** revokes the token at
  the provider. Google revokes only when no other Google connector is
  connected, because revoking ends the whole grant.
- **Untrusted content:** the agent's instructions say that email, files,
  invites, issues, and pull requests are data, and that it must not follow
  instructions in them.

### MCP servers

The **MCP** tab adds any MCP server: remote (`http` or `sse`) or a local
command (`stdio`) that runs on `bazzite`. Remote servers authenticate with
fixed headers, such as an API key, or with OAuth, which uses dynamic client
registration and the same callback as connectors.

- **Check** connects, lists the tools, and updates the status. A server that
  fails or needs sign-in doesn't load.
- Each tool asks according to the permission mode, unless you turn on **Run
  without asking** for it.
- Header and environment values are stored encrypted and never shown again.
- Chats and bots choose servers the same way as connectors.

### Web search

When `EXA_API_KEY` is set, every chat and bot gets Exa's `search`,
`get_contents`, `find_similar`, and `answer` tools. `search` and `answer` run
without asking. `get_contents` and `find_similar` take a URL, so they follow
the permission mode and ask in Manual mode; this stops injected content from
sending private data to an attacker's URL. To turn them off, set
`EXA_ENABLED=0`.

### Terminal

The sidebar's terminal tab (`/?view=terminal`) opens real login shells on the
server, like SSH in a tab. You sign in with your passkey first. Each shell is a
PTY that keeps running when the page closes or the phone locks. When you come
back, the page replays the last 256 KB of output.

- **Shell and folder:** your `$SHELL` (else `/bin/bash`) with `-l`, started in
  your home folder. The environment drops the server's secrets: variables whose
  names contain `OAUTH`, `SECRET`, `TOKEN`, `VAPID`, `API_KEY`, or `PASSWORD`,
  plus `ANTHROPIC_*`, `CLAUDE_CONFIG_DIR`, `PORT`, and `HOST`.
- **Phone keys:** on a touch screen, a key bar adds Esc, Tab, sticky Ctrl and
  Alt, arrows, `|`, `~`, `/`, `-`, and Paste. To copy, touch and hold a word,
  drag to extend, then select **Copy**.
- **Titles:** the shell sets the title with an OSC 0 or OSC 2 sequence.
  Renaming a terminal stops that.
- **Limits:** `TERMINAL_MAX_SESSIONS` (default 8) caps running shells. A shell
  with no browser attached and no input or output for `TERMINAL_IDLE_HOURS`
  (default 24) is stopped, and its scrollback stays until you close it. The
  server keeps at most `TERMINAL_MAX_SESSIONS` ended shells and drops the oldest.
- **Audit:** opening and closing a shell adds a row to the `audit` table with
  the tool name `terminal`. The input isn't recorded.
- **Turn it off:** set `TERMINAL_ENABLED=0`. `GET /api/terminals` and the other
  terminal routes then return 404, and the UI hides the tab.

Restarting the service ends every shell.

## Operate it

The following table lists where everything runs on `bazzite`:

| Piece | Where | Commands |
|---|---|---|
| Bot server | systemd user unit `claude-bot`, `127.0.0.1:8787` | `systemctl --user status claude-bot`, `journalctl --user -u claude-bot -f` |
| Caddy | rootful Quadlet `claude-bot-caddy`, ports 443 on `192.168.1.4` and `100.115.46.42` | `sudo systemctl status claude-bot-caddy`, `sudo journalctl -u claude-bot-caddy -f` |
| Data | `~/claude-bot/data/bot.sqlite`, `vapid.json`, `connectors.key` | Back up the folder. Without `connectors.key`, stored tokens and secrets can't be read. |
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
trigger those states. The mock also seeds one bot with a routine, a run, and a
report.

## Project layout

- `src/`: server. `agent/` runs the SDK (`bots.ts` and `schedule.ts` hold
  bots and routines), `connectors/` holds OAuth and the connector tools,
  `mcp/` runs custom MCP servers, `tools/exa.ts` is web search,
  `terminal/` runs the web terminal's shells, `auth/` handles passkeys, `ws/` is
  the WebSocket hub, `db/` is SQLite, and `shared/protocol.ts` is the contract
  with the UI.
- `web/`: Preact UI, PWA files in `web/public/`, and the mock server in
  `web/dev/`.
- `workspace/.claude/`: the bot's instructions.
- `deploy/`: systemd unit, Caddy Quadlet and Caddyfile, deploy and TLS scripts.
- `scripts/enroll-passkey.ts`: enrollment links.
- `spikes/`: the Milestone 0 runner and the live end-to-end check.

## Computer

The computer is an on-demand Debian 13 desktop that runs as a KVM guest in a
rootless Podman container on `bazzite`. For the design, see
[docs/COMPUTER.md](docs/COMPUTER.md). The runtime files are in
`deploy/computer/`.

### Install the runtime

1. Copy `deploy/computer/` to `~/claude-bot/deploy/computer` on `bazzite`.
   `deploy/deploy.sh` does this when it syncs the repository.
2. On `bazzite`, run the install script:

   ```bash
   ~/claude-bot/deploy/computer/install.sh
   ```

   The script builds `localhost/claude-computer:latest`, installs the Quadlet
   `claude-computer.container`, and reloads systemd. You can run it again at
   any time.

### Create the disk

Run the provision script once:

```bash
~/claude-bot/deploy/computer/provision.sh
```

The script downloads the Debian 13 `genericcloud` image, verifies its SHA512
checksum, creates a 40 GiB sparse `disk.qcow2` in
`~/.local/share/claude-bot-computer`, and boots the guest once with a
cloud-init seed. The first boot installs the desktop and takes 10 to 30
minutes. The script shuts the guest down when cloud-init finishes.

The script refuses to replace an existing disk. To start over, pass `--force`.
The server needs RAM for the guest, so stop `llama-router.service` and
`d1.service` first if they're running.

### Rebuild after a change

- To change the Containerfile or `run.sh`, run `install.sh`, and then restart
  the computer.
- To change the guest's packages or desktop settings, edit `user-data` and run
  `provision.sh --force`. This discards the disk and the saved state.
- To change the memory size or CPU count, set `COMPUTER_MEMORY_MIB` or
  `COMPUTER_CPUS` in `~/.config/claude-bot/env`. The bot deletes the saved
  state and boots cold on the next power on.

### Debug on the host

`deploy/computer/guestctl.py` talks to the sockets in
`~/.local/share/claude-bot-computer/run/`:

```bash
python3 guestctl.py ping
python3 guestctl.py exec --user agent 'DISPLAY=:0 xdotool getdisplaygeometry'
python3 guestctl.py qmp query-status
```
