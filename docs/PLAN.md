# Claude bot: architecture and design plan

A private, single-user Claude agent that runs on `bazzite`, uses your Claude
subscriptions, and is reachable from a web UI at home and over your WireGuard
VPN.

Status: built and deployed to `bazzite` on 2026-11-26. Two setup steps remain
for you; see the [README](../README.md#finish-setup). The Milestone 0 spikes
passed; see [Spike results](#spike-results).

## Goals

- Chat with a Claude agent that can work on `bazzite` (shell, files, web) and
  reach `ifkash-vm` over SSH.
- Use the web UI from a desktop browser and from an iPhone, installed as a
  Progressive Web App (PWA). A native app stays optional.
- Reach the UI on the home LAN, and away from home only while the WireGuard VPN
  is connected. Nothing is reachable from the public internet.
- Switch models per conversation. Sonnet is the default.
- Switch between the personal and work Claude accounts, with a prompt when the
  personal quota runs out.

Non-goals: other users, public sign-up, API-key billing, and a native mobile
app in the first version.

## Decisions

| Topic | Decision | Why |
|---|---|---|
| Runtime | Bun + TypeScript, Claude Agent SDK (`@anthropic-ai/claude-agent-sdk`) | Your stack choice. The SDK is the Claude Code harness as a library. |
| Sign-in | Passkey (WebAuthn) built into the app | Works on the LAN path, which never touches `ifkash-vm`. |
| Bot access | Runs as user `ifkash`. Read-only tools run freely; risky tools ask in the UI. | Useful for managing `bazzite`, with a human check on side effects. |
| Quota | When personal quota runs out, the UI asks, then switches to the work account. | Uses work quota only by deliberate choice. |
| Network | One hostname, `bot.ifkash.dev`, that resolves to `192.168.1.4` everywhere. Away from home, WireGuard carries that address to `bazzite` over Tailscale. | One URL, one certificate, and no public exposure. |
| TLS | Caddy on `bazzite` with Cloudflare DNS-01 | Built locally with the Cloudflare DNS module. No inbound port is needed for certificates. |
| Frontend | Preact (`preact/compat`) bundled by Bun's HTML imports | Small bundle for the iPhone, no Vite. |
| Storage | `bun:sqlite` | One file, no extra service. |

The plan first used `claude.ifkash.dev`, but that name is already a proxied
Cloudflare record behind Cloudflare Access, so the bot uses `bot.ifkash.dev`.

## Facts this plan relies on

These were checked on the machines, not assumed.

**`bazzite`**

- Bazzite 44 (Fedora Atomic, immutable base). Bun 1.4.5, Node 26, Claude Code
  2.1.326, all from Linuxbrew. Podman is available; Docker isn't.
- LAN `192.168.1.4` on `wlp6s0`; Tailscale `100.115.46.42`. It also has public
  IPv6 addresses, so the bot must not listen on IPv6 wildcards.
- Two Claude Code logins:
  - Personal: `CLAUDE_CONFIG_DIR=~/.claude-personal`, Claude Pro.
  - Work: default `~/.claude`, Claude Team for your work organization. This
    directory carries organization-managed policy limits and remote settings.
- 16 cores and 14 GiB RAM, with only about 3 GiB free while the llama.cpp
  models are loaded.
- The `firewalld` zone `FedoraWorkstation` opens TCP and UDP 1025-65535 on the
  LAN. Port 443 is closed. `tailscale0` has no zone, so it falls into the
  default zone.
- Ports in use include 3000, 8080 (AdGuard Home), 8082, 8083, 8090, 8096, and
  8099. Port 443 and 8787 are free.

**`ifkash-vm`**

- Ubuntu 26.04 on Hetzner, public IP `167.233.243.236`, Tailscale
  `100.66.123.74`.
- Caddy (`caddy-cloudflare`) on 80 and 443 with Authelia. It already proxies
  `voice`, `llm`, and `run` to `bazzite` over Tailscale.
- WireGuard runs in the `linuxserver/wireguard` container on UDP 51820. Its
  tunnel subnet is `10.66.66.0/24`, the iPhone is `10.66.66.2`, and the
  container sits on Docker network `wireguard_wg` (`172.30.66.0/24`).
- The container already masquerades tunnel traffic
  (`-s 10.66.66.0/24 -o eth0 -j MASQUERADE`), and it can reach `bazzite`'s
  Tailscale IP.

**DNS**

- `ifkash.dev` is on Cloudflare. Both the home router (`192.168.1.1`) and
  `1.1.1.1` return private-IP answers for public names, so a public A record
  that points at `192.168.1.4` resolves at home.

## Architecture

The following diagram shows the request path and the main server components:

```text
 iPhone / laptop
   │  home: LAN directly
   │  away: WireGuard ─► ifkash-vm (wireguard container, DNAT) ─► Tailscale
   ▼
 bazzite
 ┌──────────────────────────────────────────────────────────────────────┐
 │ Caddy (rootful Podman, host network)                                 │
 │   https://bot.ifkash.dev, bound to 192.168.1.4 and 100.115.46.42  │
 │   allows sources 192.168.1.0/24 and 100.66.123.74 only              │
 │        │ reverse_proxy                                               │
 │        ▼                                                             │
 │ claude-bot server (Bun, systemd user service, 127.0.0.1:8787)        │
 │   HTTP routes ── auth (passkey) ── static UI (HTML imports)          │
 │   WebSocket hub ── event log with sequence numbers (replay)          │
 │   Session manager ── one live SDK Query per open conversation        │
 │   Account manager ── personal / work env, quota state                │
 │   Permission broker ── canUseTool ⇄ UI approve/deny                  │
 │   SQLite ── conversations, events, approvals, passkeys, audit log    │
 │        │ spawns                                                      │
 │        ▼                                                             │
 │ Claude Code subprocesses (one per live conversation)                 │
 │   CLAUDE_CONFIG_DIR = ~/.claude-personal or ~/.claude                │
 │   cwd = ~/claude-bot/workspace                                       │
 │   tools: Read, Grep, Glob, Bash, Edit, Write, WebSearch, WebFetch,   │
 │          SSH to ifkash-vm, Haiku subagents                           │
 └──────────────────────────────────────────────────────────────────────┘
```

### Agent runtime

The Agent SDK spawns one Claude Code process for each `query()` call and talks
to it over standard input and output. The bundled binary ships with the npm
package, so update the SDK and the CLI together by pinning the SDK version.

**Conversations.** Each open conversation is one `query()` in streaming-input
mode. Its prompt is an async generator fed by the WebSocket. The server
consumes the message stream, writes every event to SQLite with a sequence
number, and publishes it to connected clients. The run continues if the browser
disconnects.

**Models.** Pass `model: 'sonnet'` explicitly; without it, subscription
accounts default to Opus. The model picker calls `setModel()` on the live
query. After each `system/init` message, the server calls `supportedModels()`
and sends the list to the UI, because the two accounts can offer different
models. A model change discards the prompt cache for the next request.

**Subagents.** Define two subagents through the `agents` option with
`model: 'haiku'`: a read-only `explorer` (Read, Grep, Glob) and a `researcher`
(WebSearch, WebFetch). The main agent hands off wide searches to them.

**Accounts.** The account is fixed for the life of a Claude Code process. In
TypeScript, `options.env` replaces the whole environment, so build it from
`process.env`:

```ts
const base = { ...process.env };
delete base.ANTHROPIC_API_KEY; // a key would override the subscription login
delete base.ANTHROPIC_AUTH_TOKEN;
delete base.CLAUDE_CODE_OAUTH_TOKEN;

const envFor = {
  personal: { ...base, CLAUDE_CONFIG_DIR: "/var/home/ifkash/.claude-personal" },
  work: (({ CLAUDE_CONFIG_DIR, ...rest }) => rest)(base),
};
```

To switch accounts, the server does the following:

1. Calls `close()` on the live query.
2. Copies the session transcript from
   `<old config dir>/projects/<encoded cwd>/<session id>.jsonl` to the same
   path under the new config dir.
3. Starts a new `query()` with the other environment and `resume: sessionId`.

Cross-account resume by copying the transcript isn't documented, but Spike 2
confirmed it works: the session keeps its ID, and the other account recalls
the earlier turns. The copy in the active account's directory is the newest,
so each switch copies from the current account to the target. If a future SDK
release breaks this, the fallback is a new session that starts from a summary
of the old one, which the server builds from its own event log.

`total_cost_usd` on a resumed session includes the cost saved in its
transcript, so the server records the difference between results, never the
sum.

**Quota.** The server treats any of the following as "quota reached":

- A `rate_limit_event` message with `rate_limit_info.status` of `rejected`.
- An assistant message with `error: 'rate_limit'`.
- A `result` message with `api_error_status: 429`.

It records `resetsAt` and shows the quota banner. A `status` of
`allowed_warning` with `utilization` shows an earlier warning.

Spike 3 confirmed the event's shape on both accounts. A `rate_limit_event`
arrives on every turn, not only near the limit:

```json
{
  "status": "allowed",
  "resetsAt": 1795726200,
  "rateLimitType": "five_hour",
  "overageStatus": "rejected",
  "isUsingOverage": false,
  "unifiedWindows": {
    "five_hour": { "utilization": 0, "resetsAt": 1795726200, "status": "allowed" },
    "seven_day": { "utilization": 0.48, "resetsAt": 1796050800, "status": "allowed" }
  }
}
```

- `resetsAt` is in Unix seconds.
- `rateLimitType` names the window that binds: `five_hour`, `seven_day`,
  `seven_day_opus`, `seven_day_sonnet`, `seven_day_overage_included`, or
  `overage`.
- `unifiedWindows` gives utilization for both windows, which feeds the quota
  meter. It isn't in the SDK's type definitions, so the server reads it
  defensively and falls back to `utilization` and `resetsAt`.
- Overage is off on both accounts, so a `rejected` status means the turn
  stops. Neither account can run into paid overage by accident.

The `rejected` case itself wasn't triggered; exhausting a quota on purpose
wasn't worth the cost. Test it when a quota runs out naturally.

**Login expiry.** Result messages can carry `credential_expires_at`. When a
login is close to expiring, the UI shows which account needs a new login and
the command to run over SSH (`claude-personal`, then `/login`).

**Settings isolation.** Set `settingSources: ['project']` so the bot reads only
`~/claude-bot/workspace/.claude/` and its `CLAUDE.md`, not either account's
user settings. The work account's managed policy still applies when the bot
runs on it, because managed policy always loads.

**Capacity.** The hosting guide suggests about 1 GiB of RAM per agent as a
starting point. Spike 4 measured about 300 MiB peak for the whole process
tree during a turn with 6 tool calls, and `bazzite` has about 3 GiB free.
Allow four live conversations at once, and revisit the cap after watching
long sessions, because memory grows with session length. Close a query after
15 minutes without activity; it resumes from its session ID on the next
message.

### Permissions

Tool calls pass through the SDK's rules first and reach `canUseTool` only when
no rule decides them. The rules are as follows:

| Tool | Rule |
|---|---|
| Read, Grep, Glob, WebSearch, `explorer` and `researcher` subagents | Allowed without asking |
| Bash commands Claude Code classifies as read-only, such as `uname -r` | Allowed without asking (Claude Code's own rule) |
| Other Bash, Edit, Write, WebFetch, SSH to `ifkash-vm` | Ask in the UI |
| `Bash(sudo *)`, `Bash(rm -rf /*)`, `Bash(rpm-ostree *)` | Denied in every mode |
| Reading secrets: `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.config/gh`, `~/.docker`, `~/.kube`, `~/.netrc`, Claude credentials, the bot's data and config, `/etc/claude-bot` | Denied in every mode |
| Editing `**/.claude/**`, `~/.ssh`, shell start-up files, `~/.config/systemd`, the bot's own code and data | Denied in every mode |

WebFetch asks because a fetched URL can carry data out. Each `~/` rule is
also written with `/home/ifkash` and `/var/home/ifkash`, because on Bazzite
the two spellings of home differ. "Allow for this conversation" remembers the
exact command, or the tool and file path; it never forwards the SDK's broader
rule suggestions. A live check of these rules is in
[spikes/deny.ts](../spikes/deny.ts).

The permission broker works like this:

1. `canUseTool` stores a pending approval in SQLite and publishes it to the UI.
2. The UI shows an approval card with the command or a diff of the edit.
3. You choose **Allow once**, **Allow for this conversation** (returned as
   `updatedPermissions`), or **Deny** with an optional note.
4. The broker resolves the promise. It honors the SDK's abort signal, and it
   denies automatically after 30 minutes.

Pending approvals live in the database, so they survive a reconnect. In a
later milestone, a Web Push notification announces an approval while the PWA
is in the background.

### Permission modes

Each conversation has a permission mode, set from the header: **Manual**
(`default`, the table in [Permissions](#permissions)), **Accept edits**,
**Auto** (a classifier decides and asks through `canUseTool` when it can't),
**Plan**, and **Bypass**. The deny rules apply in every mode. Every query
starts with `allowDangerouslySkipPermissions: true` so that the picker can
switch to bypass without a restart. The server records the mode Claude Code
reports in `system/init`, `system/status`, and the `setPermissionMode()`
reply, because an account's managed policy can refuse a mode. Approving an
`ExitPlanMode` request returns the conversation to the mode it had before
planning.

### Bots (agent mode)

Bots follow xAI's Grok Bot: a named, persistent agent that you message like a
colleague, that runs routines on a schedule, and that comes back only when it
needs approval or has something to report.

- **Parts:** a bot row (instructions, account, model, mode, memory sharing),
  a main thread, a folder with `MEMORY.md`, routines, and reports.
- **Context:** one ever-growing thread would fill the context window, so each
  routine run is a separate conversation. A run starts with the bot's
  instructions, its `MEMORY.md`, and its recent reports in the system prompt.
  Only `notify` reports reach the thread, as short entries.
- **Sharing:** bots are separate by default. With sharing on, a bot also gets
  `bots/shared/MEMORY.md` and the recent reports of other sharing bots.
- **Tools:** an in-process MCP server per query. `notify`, `list_routines`,
  and `set_routine_enabled` run without asking; `schedule_routine` asks the
  user from inside its handler, so it asks in every mode. Allow rules let a
  bot edit its own folder (and the shared one) without asking.
- **Scheduler:** a 20-second tick starts due routines while a live slot is
  free. A routine skips a run when its account's quota is used up or its
  previous run is still going. Missed runs during downtime run once at
  start-up. Intervals are at least 15 minutes.
- **Notifications:** a report sends a Web Push. A successful run without a
  report sends nothing; a failed run does.

### Access to `ifkash-vm`

The purpose of this access is still open, so the first version gives the agent
plain SSH through Bash, and every SSH command asks for approval.

- Create a dedicated key on `bazzite` (`~/.ssh/id_ed25519_claude_bot`) and add
  `Host ifkash-vm` to `bazzite`'s `~/.ssh/config`. Connect over Tailscale
  (`100.66.123.74`), not the public name.
- Add the public key to `ifkash-vm` with a `from="100.115.46.42"` restriction.
- Later, once you know what the bot does there, replace raw SSH with a small
  custom tool (`createSdkMcpServer`) that exposes only those actions, or with a
  forced command on the key.

### Data model

All state lives in `~/claude-bot/data/bot.sqlite` (WAL mode).

| Table | Columns |
|---|---|
| `conversations` | `id`, `title`, `session_id`, `account`, `model`, `status`, `created_at`, `updated_at`, `archived` |
| `events` | `conversation_id`, `seq`, `type`, `payload` (JSON), `created_at` |
| `approvals` | `id`, `conversation_id`, `tool_use_id`, `tool`, `input`, `status`, `decided_at`, `note` |
| `usage` | `conversation_id`, `account`, `model`, `input_tokens`, `output_tokens`, `cost_usd`, `created_at` |
| `accounts` | `name`, `quota_status`, `resets_at`, `utilization`, `credential_expires_at` |
| `passkeys` | `id`, `public_key`, `counter`, `transports`, `label`, `created_at` |
| `sessions` | `id`, `passkey_id`, `expires_at` |
| `audit` | `id`, `conversation_id`, `tool`, `input`, `decision`, `created_at` |

`total_cost_usd` is a client-side estimate. On a subscription it only shows
relative weight, so the UI labels it "estimated".

### WebSocket protocol

One WebSocket per browser tab at `/ws`. Messages are JSON with a `type` field.

From the client:

- `hello { conversationId, lastSeq }`: subscribe and replay events after
  `lastSeq`.
- `send { conversationId, text, attachments? }`
- `interrupt { conversationId }`
- `approve { approvalId, decision, scope?, note? }`
- `setModel { conversationId, model }`
- `switchAccount { conversationId, account }`

From the server:

- `event { conversationId, seq, event }`: an SDK message, slimmed for the UI.
- `delta { conversationId, text }`: streaming text from `stream_event`. Deltas
  aren't stored; the final assistant message is.
- `approval { approval }`
- `status { conversationId, state, model, account }`
- `quota { account, status, resetsAt, utilization }`

The server checks the `Origin` header against `https://bot.ifkash.dev`
before upgrading, and the upgrade requires a valid session cookie.

## Networking and connectivity

### DNS

Add one Cloudflare record, DNS-only (grey cloud): `bot.ifkash.dev A
192.168.1.4`. Don't add an AAAA record.

### TLS and proxy on `bazzite`

Run Caddy as a rootful Podman Quadlet with host networking. The
`ghcr.io/kashifulhaque/caddy-cloudflare` image is private, so
[deploy/Containerfile.caddy](../deploy/Containerfile.caddy) builds an
equivalent image on `bazzite`. Rootful avoids lowering
`net.ipv4.ip_unprivileged_port_start` (currently 1024) to bind 443. Create a
new Cloudflare API token limited to `Zone:Read` and `DNS:Edit` on
`ifkash.dev`; the Caddy token on `ifkash-vm` can't edit DNS records.

The deployed Caddyfile is [deploy/Caddyfile](../deploy/Caddyfile). It also
supports Caddy's internal CA (`TLS_MODE=internal`) until the token is in
place. The following is the core of it:

```caddyfile
{
	auto_https disable_redirects
	servers {
		protocols h1 h2
	}
}

bot.ifkash.dev {
	bind 192.168.1.4 100.115.46.42

	tls {
		dns cloudflare {env.CF_API_TOKEN}
		resolvers 1.1.1.1
	}

	# LAN clients, and VPN clients after NAT on ifkash-vm.
	@outside not remote_ip 192.168.1.0/24 100.66.123.74/32
	abort @outside

	header Strict-Transport-Security "max-age=31536000"

	reverse_proxy 127.0.0.1:8787 {
		flush_interval -1
		stream_close_delay 5m
	}
}
```

The `remote_ip` list blocks other tailnet devices, such as `mochi`. HTTP/3 is
off because UDP 443 stays closed.

### Firewall on `bazzite`

Port 443 isn't in the open range, so open it only to the two sources:

```bash
sudo firewall-cmd --permanent --zone=FedoraWorkstation --add-rich-rule='rule family="ipv4" source address="192.168.1.0/24" port port="443" protocol="tcp" accept'
```

```bash
sudo firewall-cmd --permanent --zone=FedoraWorkstation --add-rich-rule='rule family="ipv4" source address="100.66.123.74/32" port port="443" protocol="tcp" accept'
```

```bash
sudo firewall-cmd --reload
```

The Bun server listens on `127.0.0.1:8787` only, so the open high-port range
doesn't expose it.

### VPN path through `ifkash-vm`

Away from home, the phone sends traffic for `192.168.1.4` into the tunnel. The
WireGuard container rewrites the destination to `bazzite`'s Tailscale IP, and
its existing MASQUERADE rule makes `bazzite` see the VM's Tailscale address.

1. Add DNAT rules to the tunnel's `PostUp` and `PostDown`. Your container
   runs `wg0.conf` as-is (`PEERS` is unset), so they go in
   `~/docs/infra/wireguard/config/wg_confs/wg0.conf` on `ifkash-vm`. Done on
   2026-11-26, with a backup at `wg0.conf.bak-2026-11-26`:

   ```ini
   PostUp = iptables -t nat -A PREROUTING -i %i -d 192.168.1.4 -p tcp --dport 443 -j DNAT --to-destination 100.115.46.42:443
   PostDown = iptables -t nat -D PREROUTING -i %i -d 192.168.1.4 -p tcp --dport 443 -j DNAT --to-destination 100.115.46.42:443
   ```

   The container's MASQUERADE rule currently matches `-o eth0` with source
   `10.66.66.0/24`, which covers this path.

2. On the iPhone, in the WireGuard tunnel:
   - If `AllowedIPs` is `0.0.0.0/0`, leave it, and turn off **Exclude private
     IPs**.
   - If you use a split list, add `192.168.1.4/32`.
   - Set **Persistent keepalive** to 25 seconds.

3. Optional: set the iPhone's **On-Demand** rules to connect on cellular and
   on Wi-Fi networks other than your home network.

Known limit: on a foreign Wi-Fi network that also uses `192.168.1.0/24`, the
`/32` route through the tunnel normally wins, but test it. If it causes
trouble, add a second record (for example `claude-vpn.ifkash.dev A
100.115.46.42`) and route `100.115.46.42/32` instead.

### Defense in depth

Each layer stands alone if another fails:

1. No public DNS target and no listener on a public address.
2. `firewalld` rules on 443 limited to the LAN and `ifkash-vm`.
3. Caddy's `remote_ip` gate.
4. The Bun server bound to loopback.
5. Passkey sign-in, with a `__Host-` session cookie (`Secure`, `HttpOnly`,
   `SameSite=Strict`) that lasts 30 days.
6. An `Origin` check on the WebSocket and on every state-changing request.
7. Approval for every side effect, plus deny rules for the dangerous ones.
8. An audit log of every tool call and decision.

Prompt injection is the main remaining risk: a web page or file can tell the
agent to run a command. Approvals are the control, so the approval card shows
the exact command and never a summary written by the model.

## UI and UX

### Layout

- **Desktop:** a sidebar with conversations (search, pin, archive) and the
  chat in the main column. The header holds the model picker, the account
  picker, and a quota meter.
- **iPhone:** the chat fills the screen. The conversation list is a sheet
  opened from the header. The input bar sticks to the bottom and follows the
  keyboard.

### Message stream

- Assistant text streams in as rendered Markdown. Use `remend` to close
  unfinished Markdown during streaming, and Shiki (fine-grained imports,
  JavaScript regex engine) for code highlighting.
- Each tool call is a collapsible card: icon, tool name, a one-line summary
  (the command, file path, or URL), status, and duration. Expand it to see the
  full input and output. Edits show a diff.
- Subagent work groups under its parent card with a Haiku badge.
- A **Stop** button replaces **Send** while a turn runs, and calls
  `interrupt()`.

### Approvals

- An approval card appears in the stream and is pinned above the input bar
  until you decide. On the iPhone it's a bottom sheet with large buttons.
- **Allow once** is the default button. **Deny** asks for an optional reason,
  which goes back to the agent.

### Models and accounts

- Model picker: Sonnet (default), Opus, Haiku, and Fable at the top, with
  the rest of `supportedModels()` under **More models**. The work account
  also lists Mythos models; the personal account doesn't.
- Account picker: **Personal** and **Work**, each with its quota status.
- Quota banner: "Personal quota reached. Resets at 18:40." with a **Continue
  on work account** button. Switching adds a divider in the conversation that
  shows the change.
- The header shows a coloured account badge so you always know which account
  is in use.

### PWA on the iPhone

- A web app manifest with `display: standalone`, icons, and a theme colour.
- `viewport-fit=cover` with `env(safe-area-inset-*)` padding.
- iOS ignores `interactive-widget`, so the input bar uses `visualViewport`
  resize and scroll events to stay above the keyboard.
- iOS suspends WebSockets in the background. On `visibilitychange`, the client
  drops the old socket, opens a new one, sends `hello` with its last sequence
  number, and receives the missed events.
- Web Push (iOS 16.4 and later, installed PWA only, permission asked after a
  tap) for "approval needed" and "turn finished". Planned for Milestone 4.

### Accessibility

- The thread is a `role="log"` region with `aria-live="polite"`. It announces
  a finished reply once, not each streamed token.
- Focus doesn't move when messages arrive.
- Touch targets are at least 44 points.
- Test with VoiceOver on the iPhone.

## Project layout

```text
claude-bot/
├── docs/PLAN.md
├── package.json            # pinned @anthropic-ai/claude-agent-sdk version
├── src/
│   ├── server.ts           # Bun.serve: routes, /ws, static UI
│   ├── auth/passkey.ts     # @simplewebauthn/server
│   ├── agent/session.ts    # one live Query per conversation
│   ├── agent/accounts.ts   # env per account, transcript copy, quota state
│   ├── agent/permissions.ts
│   ├── agent/agents.ts     # Haiku subagent definitions
│   ├── db/schema.sql
│   ├── db/index.ts         # bun:sqlite
│   └── ws/hub.ts           # sequence numbers, replay, publish
├── web/
│   ├── index.html
│   ├── app.tsx             # Preact
│   ├── components/         # Message, ToolCard, ApprovalSheet, pickers
│   ├── manifest.webmanifest
│   └── sw.ts               # service worker for push
├── workspace/.claude/      # project settings and CLAUDE.md for the bot
├── deploy/
│   ├── claude-bot.service  # systemd user unit
│   ├── caddy.container     # Podman Quadlet
│   └── Caddyfile
└── scripts/
    └── enroll-passkey.ts   # prints a one-time enrollment link
```

Develop on the Mac and deploy to `bazzite` with `rsync`, or work directly on
`bazzite` over SSH.

## Operations

- **Service:** a systemd user unit runs `bun run src/server.ts` with
  `loginctl enable-linger ifkash`, so it starts at boot without a login.
- **Passkey enrollment:** no open sign-up endpoint. Running
  `bun run scripts/enroll-passkey.ts` on `bazzite` prints a single-use link
  that is valid for 10 minutes. The same script recovers access if you lose a
  device.
- **Logs:** `journalctl --user -u claude-bot`, plus the audit table.
- **Backups:** copy `data/bot.sqlite` nightly. The session transcripts are in
  the two config directories.
- **Updates:** pin the SDK. Update deliberately and read the SDK changelog
  first, because the bundled CLI changes with it.
- **Health:** `/healthz` reports the database, each account's login state, and
  live sessions. Glance on `home.ifkash.dev` can link to it.

## Milestones

### Milestone 0: spikes (done)

Four spikes answered the unknowns before building on them. See
[Spike results](#spike-results).

### Milestone 1: network and skeleton

- DNS record, Caddy Quadlet, firewall rules, and WireGuard DNAT.
- A Bun server with passkey sign-in and a "hello" page.
- Done when every check in [Verification](#verification) passes.

### Milestone 2: core chat

- Conversations, streaming, tool cards, the event log with replay, and
  interrupt.
- The permission broker and approval cards.

### Milestone 3: models, accounts, and quota

- Model picker with `setModel()`, account switch with transcript copy, the
  quota banner, and the login-expiry warning.
- Haiku subagents.

### Milestone 4: iPhone polish

- PWA manifest, keyboard handling, reconnect on resume, and Web Push for
  approvals.

### Milestone 5: `ifkash-vm` and hardening

- Dedicated SSH key and restrictions, nightly backups, `/healthz`, and a
  review of the deny rules.

## Verification

Run these after Milestone 1 and again after any network change:

1. At home, with the VPN off: the site loads, and Caddy logs a `192.168.1.x`
   source.
2. On cellular, with the VPN on: the site loads, and Caddy logs `100.66.123.74`.
3. On cellular, with the VPN off: the connection fails.
4. From `mochi` or another tailnet device: the connection is refused.
5. A port scan of `167.233.243.236` from outside shows nothing new.
6. A WebSocket left idle for 5 minutes stays connected, and after the iPhone
   app returns from the background, missed events replay.
7. In the WireGuard container, `iptables -t nat -S` shows the DNAT and
   MASQUERADE rules.

## Risks and open questions

- **Subscription use with the SDK.** The SDK docs ask third-party products not
  to offer claude.ai login, and the legal page says plan limits assume
  ordinary, individual use of Claude Code and the Agent SDK. A private bot for
  yourself fits that, but the docs don't state it outright. A bot that runs
  long background jobs can go beyond "ordinary".
- **Work account.** The work account is a Claude Team plan with
  organization-managed settings. Using it for a personal bot is between you
  and your employer. Its managed policy also applies to the bot while you use it.
- **Cross-account resume.** Works with SDK 0.3.332, but it relies on
  undocumented behaviour. Re-run Spike 2 after each SDK update; the summary
  hand-off is the fallback.
- **Quota rejection.** The `rejected` event was not triggered in the spikes.
  Test the banner when a quota runs out naturally.
- **Memory.** Measured on a short session only. Watch peak memory on long
  sessions before raising the cap above four.
- **iOS routing.** The **Exclude private IPs** toggle and foreign networks
  that use `192.168.1.0/24` can stop `192.168.1.4` from entering the tunnel.
  The `100.115.46.42` record is the fallback.
- **SSH scope.** What the bot does on `ifkash-vm` is undecided; the first
  version asks before every command.

## Spike results

The spikes ran on `bazzite` on 2026-11-26 with
`@anthropic-ai/claude-agent-sdk` 0.3.332 (bundled Claude Code 2.1.332) under
Bun 1.4.5. The runner is [spikes/run.ts](../spikes/run.ts); the spike project
is `~/claude-bot-spike` on `bazzite`.

| Spike | Result |
|---|---|
| 1. Each account under Bun | Pass. Both accounts answer, with `apiKeySource: "none"`, which means the subscription login. `accountInfo()` reports Claude Pro and Claude Team (work). A trivial turn takes 2-3.5 seconds. |
| 2. Resume across accounts | Pass. A personal-account session, copied to `~/.claude/projects/<encoded cwd>/`, resumed on the work account with the same session ID and recalled the earlier turn. |
| 3. Quota event shape | Partly done. The `allowed` shape and its fields are recorded under [Agent runtime](#agent-runtime). `resetsAt` is Unix seconds. The `rejected` case wasn't triggered. |
| 4. Peak memory | Pass. About 300 MiB for Bun plus the Claude Code process during a 7-turn, 6-tool-call run. |

Other findings:

- The encoded project directory uses the real path:
  `-var-home-ifkash-claude-bot-spike-workspace`. On Bazzite, `/home` is a link
  to `/var/home`, so the server must resolve `cwd` with `realpath` before it
  builds transcript paths.
- The SDK warns that bare `allowedTools` entries skip `canUseTool`. That's the
  intended behaviour for the read-only tools; risky tools stay out of
  `allowedTools`.
- Claude Code makes a small Haiku call on some turns (it shows up in
  `modelUsage`), even when the conversation model is Sonnet.
- Both logins expire about a month out (personal 2026-12-23, work
  2026-12-25), and `credential_expires_at` reports it on every result.

## Sources

- [Agent SDK overview](https://code.claude.com/docs/en/agent-sdk/overview)
- [Agent SDK TypeScript reference](https://code.claude.com/docs/en/agent-sdk/typescript)
- [Agent SDK sessions](https://code.claude.com/docs/en/agent-sdk/sessions)
- [Agent SDK permissions](https://code.claude.com/docs/en/agent-sdk/permissions)
- [Agent SDK hosting](https://code.claude.com/docs/en/agent-sdk/hosting)
- [Claude Code authentication](https://code.claude.com/docs/en/authentication)
- [Claude Code legal and compliance](https://code.claude.com/docs/en/legal-and-compliance)
- [Bun fullstack dev server](https://bun.com/docs/bundler/fullstack)
- [Bun WebSockets](https://bun.com/docs/runtime/http/websockets)
- [Caddy request matchers](https://caddyserver.com/docs/caddyfile/matchers)
- [Caddy reverse_proxy](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy)
- [caddy-dns/cloudflare](https://github.com/caddy-dns/cloudflare)
- [linuxserver/wireguard](https://docs.linuxserver.io/images/docker-wireguard)
- [Web Push for web apps on iOS](https://webkit.org/blog/13878/web-push-for-web-apps-on-ios-and-ipados/)
- [OWASP WebSocket security](https://cheatsheetseries.owasp.org/cheatsheets/WebSocket_Security_Cheat_Sheet.html)
