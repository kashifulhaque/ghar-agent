// Shared contract between the Claude bot server (src/) and the web UI (web/).
// Both sides import this file. Change it only in step with both sides.

export type Account = "personal" | "work";

export type EffortLevel = "low" | "medium" | "high" | "xhigh" | "max";

// "summarized" shows readable summaries of Claude's thinking; "omitted" hides
// them. Thinking itself stays on for current models either way.
export type ThinkingDisplay = "summarized" | "omitted";

// How tool calls get approved. The deny rules apply in every mode.
// - "default": risky calls ask in the UI (Manual).
// - "acceptEdits": file edits run without asking; other risky calls ask.
// - "auto": a classifier approves safe calls and asks only when it can't decide.
// - "plan": Claude explores read-only and proposes a plan for approval.
// - "bypassPermissions": nothing asks; only the deny rules stop a call.
export type PermissionMode = "default" | "acceptEdits" | "auto" | "plan" | "bypassPermissions";

// "chat": an ordinary conversation. "bot": a bot's main thread. "run": one routine run of a bot.
export type ConversationKind = "chat" | "bot" | "run";

export interface ContextCategory {
  id?: string; // stable SDK row ID, for example "messages"
  name: string; // display name, for example "Messages"
  tokens: number;
  kind: "used" | "free" | "buffer" | "deferred";
}

// A snapshot of the context window, taken after each turn.
export interface ContextUsage {
  totalTokens: number;
  maxTokens: number; // the window usage is measured against (the auto-compact window)
  percentage: number; // 0..100+
  model: string;
  categories: ContextCategory[];
  memoryFiles: { path: string; tokens: number }[];
  detail: "summary" | "full"; // "full" counts each category with the token-count API
  at: string; // ISO 8601
}

export interface Attachment {
  id: string; // server-generated
  name: string; // original file name
  mime: string;
  size: number; // bytes
  kind: "image" | "file"; // images go to Claude as image blocks; files by path
  path: string; // absolute path on the server, under the workspace uploads folder
}

export type ConversationState =
  | "idle" // no turn running; the SDK query may be live or closed
  | "running" // a turn is in progress
  | "waiting_approval" // a tool call waits for an approve or deny
  | "error";

export interface Conversation {
  id: string; // server-generated UUID; not the SDK session ID
  title: string;
  account: Account;
  model: string; // alias or full ID, for example "sonnet"
  effort: EffortLevel | null; // null means the model's default
  thinkingDisplay: ThinkingDisplay;
  permissionMode: PermissionMode;
  cwd: string; // absolute real path of the folder the agent works in
  // Per-chat tool selection (chats only). null follows each server's or connector's "enabled in chats"
  // setting; a list loads exactly those. Bot threads and runs always use the bot's lists.
  mcpServers: string[] | null;
  connectors: ConnectorId[] | null;
  kind: ConversationKind;
  botId: string | null; // set for "bot" and "run" conversations
  context: ContextUsage | null; // last snapshot; null before the first turn
  state: ConversationState;
  live: boolean; // true while an SDK query process is attached
  pinned: boolean;
  archived: boolean;
  lastSeq: number;
  costUsd: number; // estimated, cumulative for this conversation
  createdAt: string; // ISO 8601
  updatedAt: string;
}

export interface ModelOption {
  value: string; // what to pass to setModel, for example "sonnet"
  resolved?: string; // for example "claude-sonnet-5-5"
  label: string; // with the version, for example "Sonnet 5.5"
  description?: string;
  featured: boolean; // shown at the top of the picker
  effortLevels: EffortLevel[]; // empty when the model has no effort control
}

export interface FileSuggestion {
  path: string; // absolute
  display: string; // shortened for the menu, for example "~/projects/app/src/main.ts"
  isDir: boolean;
}

export interface CommandOption {
  name: string; // without the slash, for example "compact"
  description: string;
  argumentHint?: string;
  source: "app" | "claude"; // "app" commands run in the UI; "claude" ones are sent as text
}

export interface QuotaWindow {
  utilization: number; // 0..1
  resetsAt?: number; // Unix seconds
  status: "allowed" | "allowed_warning" | "rejected";
}

export interface AccountState {
  account: Account;
  label: string; // "Personal" or "Work"
  plan?: string; // for example "Claude Pro"
  status: "allowed" | "allowed_warning" | "rejected" | "unknown";
  rateLimitType?: string; // binding window, for example "five_hour"
  resetsAt?: number; // Unix seconds, for the binding window
  windows: Record<string, QuotaWindow>; // keyed "five_hour", "seven_day", ...
  credentialExpiresAt?: string; // ISO 8601
  updatedAt?: string;
}

export interface Approval {
  id: string;
  conversationId: string;
  toolUseId: string;
  tool: string; // SDK tool name, for example "Bash" or "Edit"
  input: Record<string, unknown>; // exact tool input; never a model summary
  title: string; // short server-made label, for example the command
  status: "pending" | "allowed" | "denied" | "expired";
  createdAt: string;
}

// Events stored in the conversation log. Each has a sequence number that
// increases by one per conversation, starting at 1.
export type UiEvent =
  | { kind: "user_message"; text: string; account: Account; model: string; attachments?: Attachment[] }
  | { kind: "assistant_text"; messageId: string; text: string; parentToolUseId?: string }
  // A summary of Claude's thinking, present when thinkingDisplay is "summarized".
  | { kind: "thinking"; messageId: string; text: string; parentToolUseId?: string }
  | {
      kind: "tool_use";
      toolUseId: string;
      name: string;
      input: Record<string, unknown>;
      parentToolUseId?: string; // set when a subagent made the call
    }
  | {
      kind: "tool_result";
      toolUseId: string;
      isError: boolean;
      content: string; // text, truncated by the server to 20,000 characters
      truncated: boolean;
    }
  | { kind: "approval_request"; approval: Approval }
  | {
      kind: "approval_resolved";
      approvalId: string;
      decision: "allowed" | "denied" | "expired";
      scope?: "once" | "conversation";
      note?: string;
    }
  | {
      kind: "turn_result";
      ok: boolean;
      subtype: string; // SDK result subtype
      costUsd: number; // this turn only (difference between results)
      durationMs: number;
      numTurns: number;
      errors?: string[];
    }
  | { kind: "model_changed"; model: string }
  | { kind: "effort_changed"; effort: EffortLevel | null }
  | { kind: "thinking_display_changed"; display: ThinkingDisplay }
  | { kind: "account_switched"; from: Account; to: Account }
  | { kind: "cwd_changed"; from: string; to: string } // absolute paths
  | { kind: "permission_mode_changed"; mode: PermissionMode; requested?: PermissionMode }
  // A bot's report, from its notify tool. In a bot's main thread it also links the run it came from.
  | { kind: "bot_report"; report: BotReport }
  | { kind: "routine_started"; routineId: string; name: string; runConversationId?: string }
  | { kind: "session_reset" }
  | { kind: "notice"; level: "info" | "warning" | "error"; text: string };

// ---- Bots: persistent named agents with memory and scheduled routines. ----

// "interval": every N minutes. "daily": at a local time, optionally only on some weekdays
// (0 = Sunday). "once": at one moment. Times use the server's time zone.
export type Schedule =
  | { kind: "interval"; minutes: number }
  | { kind: "daily"; time: string; days?: number[] } // time "HH:MM"
  | { kind: "once"; at: string }; // ISO 8601

export interface Routine {
  id: string;
  botId: string;
  name: string;
  prompt: string;
  schedule: Schedule;
  enabled: boolean;
  createdBy: "user" | "bot";
  nextRunAt: string | null; // null when disabled or a "once" routine already ran
  lastRunAt: string | null;
  lastRunConversationId: string | null;
  lastStatus: "ok" | "error" | "skipped" | null;
  createdAt: string;
}

export interface BotReport {
  id: string;
  botId: string;
  conversationId: string; // where the bot called notify
  title: string;
  body: string; // Markdown
  level: "info" | "success" | "warning" | "action";
  createdAt: string;
}

export interface Bot {
  id: string;
  name: string;
  avatar: string; // seed for the generated avatar
  instructions: string; // standing instructions, the bot's role
  account: Account;
  model: string;
  effort: EffortLevel | null;
  permissionMode: PermissionMode; // for its thread and new runs
  cwd: string; // absolute path of the folder its thread and new runs work in; defaults to the workspace
  shareMemory: boolean; // reads and writes the shared memory, and sees other sharing bots' reports
  connectors: ConnectorId[]; // connectors this bot may use; only connected ones load
  mcpServers: string[]; // IDs of custom MCP servers this bot may use; only enabled, working ones load
  paused: boolean; // paused bots run no routines
  threadId: string; // its main conversation
  folder: string; // absolute path of its folder on the server
  createdAt: string;
  updatedAt: string;
}

// What the Bots view lists: the bot plus its routines, latest reports, and current activity.
export interface BotSummary extends Bot {
  routines: Routine[];
  reports: BotReport[]; // newest first, at most 5
  activeRuns: number; // run conversations that are running or waiting
  state: ConversationState; // of the main thread
}

// ---- Connectors: OAuth-linked services whose tools the agent can call. ----

export type ConnectorId = "gmail" | "gcalendar" | "gdrive" | "github";
export type OAuthProvider = "google" | "github";

// "read": runs without asking. "write": follows the conversation's permission mode.
// "sensitive" (send, delete, share, merge): asks in every mode while confirmSensitive is on;
// otherwise it behaves like "write".
export type ToolRisk = "read" | "write" | "sensitive";

export interface ConnectorTool {
  name: string; // without the prefix; the SDK name is mcp__<connectorId>__<name>
  description: string;
  risk: ToolRisk;
}

export interface Connector {
  id: ConnectorId;
  name: string; // "Gmail"
  description: string; // one line for the card
  provider: OAuthProvider;
  configured: boolean; // the provider's OAuth client ID and secret are set
  status: "disconnected" | "connected" | "error"; // "error": the token stopped working; reconnect
  accountLabel: string | null; // the connected account, for example an email address or GitHub login
  scopes: string[]; // granted scopes
  enabledInChats: boolean; // ordinary chats get its tools; bots choose their own list
  confirmSensitive: boolean;
  error: string | null;
  connectedAt: string | null; // ISO 8601
  tools: ConnectorTool[];
}

// An OAuth client the owner registers once per provider (Google Cloud, GitHub).
export interface OAuthProviderInfo {
  provider: OAuthProvider;
  label: string; // "Google" or "GitHub"
  configured: boolean;
  source: "env" | "ui" | null; // env vars win over values saved in the UI
  clientId: string | null; // shown so the owner can recognize it; the secret never leaves the server
  redirectUri: string; // what to register at the provider
  setupUrl: string; // where to create the client
}

export interface ConnectorsState {
  connectors: Connector[];
  providers: OAuthProviderInfo[];
}

// ---- Custom MCP servers: any MCP server the owner adds, remote or a local command. ----

export type McpTransport = "http" | "sse" | "stdio";

// "none": no auth. "headers": fixed headers, for example an API key. "oauth": the MCP
// authorization flow (discovery, dynamic client registration, PKCE), done through the browser.
export type McpAuth = "none" | "headers" | "oauth";

export interface McpToolInfo {
  name: string;
  description: string;
  autoApprove: boolean; // runs without asking; otherwise the call follows the permission mode
}

export interface McpServer {
  id: string; // server-generated
  name: string; // lowercase slug; tools are mcp__<name>__<tool>. Not "bot" or a connector ID.
  label: string; // display name
  transport: McpTransport;
  url: string | null; // http and sse
  command: string | null; // stdio: the executable
  args: string[]; // stdio
  auth: McpAuth;
  headerNames: string[]; // names only; values stay on the server
  envNames: string[]; // stdio env var names only; values stay on the server
  enabledInChats: boolean;
  enabled: boolean; // off: never loads
  status: "unknown" | "ok" | "needs_auth" | "error";
  error: string | null;
  tools: McpToolInfo[]; // from the last successful check; empty before one
  checkedAt: string | null; // ISO 8601
  createdAt: string;
}

export interface McpServerInput {
  label: string;
  name?: string; // derived from label when missing
  transport: McpTransport;
  url?: string;
  command?: string;
  args?: string[];
  auth?: McpAuth;
  // Values to set. A key with null removes that header or variable; missing keys stay as they are.
  headers?: Record<string, string | null>;
  env?: Record<string, string | null>;
  enabledInChats?: boolean;
  enabled?: boolean;
}

// ---- Terminal: interactive shells on the server, in the browser. ----

export interface TerminalSession {
  id: string;
  title: string; // "zsh 1", or what the shell sets with an OSC title sequence
  cwd: string; // where it started
  cols: number;
  rows: number;
  alive: boolean; // false after the shell exits; the scrollback stays until closed
  exitCode: number | null;
  attached: number; // open sockets
  createdAt: string;
  lastActiveAt: string;
}

// Terminal socket: /api/terminals/:id/socket (cookie auth, same-origin Origin check).
// Server -> client: binary frames are raw PTY output (UTF-8). On connect the server first sends the
// saved scrollback (up to 256 KB) as binary, then a text frame {"type":"ready"}. Other text frames
// are TerminalServerFrame JSON. Client -> server: TerminalClientFrame JSON text frames.
export type TerminalClientFrame =
  | { type: "input"; data: string }
  | { type: "resize"; cols: number; rows: number }
  | { type: "ping" };

export type TerminalServerFrame =
  | { type: "ready" }
  | { type: "title"; title: string }
  | { type: "exit"; code: number | null }
  | { type: "pong" };

// ---- Computer: an on-demand Debian desktop VM the agent and the owner share. ----
// See docs/COMPUTER.md for the runtime contract.

export type ComputerPower = "off" | "starting" | "on" | "saving" | "error";

export interface ComputerState {
  enabled: boolean; // COMPUTER_ENABLED=1 and the image and disk exist
  power: ComputerPower;
  hasSavedState: boolean; // the disk holds a saved RAM snapshot; power on resumes it
  memoryMiB: number;
  cpus: number;
  width: number; // guest screen size in pixels
  height: number;
  // Host services stopped to free RAM and VRAM while the computer is on.
  // Power off starts again the ones that were running before.
  suspendedServices: string[];
  // The units power on stops if they're running (COMPUTER_SUSPEND_UNITS), shown before power on.
  suspendUnits: string[];
  viewers: number; // open VNC sockets
  startedAt: string | null;
  lastActiveAt: string | null; // last agent tool call or viewer input
  autoOffAt: string | null; // when idle auto-off saves and stops it; null when off or disabled
  error: string | null; // last failure, cleared on the next successful power change
}

export interface StoredEvent {
  seq: number;
  at: string; // ISO 8601
  event: UiEvent;
}

// ---- WebSocket: one socket per tab at /ws (same-origin, cookie auth). ----

export type ClientMessage =
  // Subscribe to a conversation. The server replays events with seq > lastSeq
  // (send 0 for the full log), then streams new ones.
  | { type: "subscribe"; conversationId: string; lastSeq: number }
  | { type: "unsubscribe"; conversationId: string }
  // attachments: IDs returned by POST /api/uploads for this conversation.
  | { type: "send"; conversationId: string; text: string; attachments?: string[] }
  | { type: "interrupt"; conversationId: string }
  | {
      type: "approve";
      approvalId: string;
      decision: "allow" | "deny";
      scope?: "once" | "conversation";
      note?: string;
    }
  | { type: "set_model"; conversationId: string; model: string }
  | { type: "set_effort"; conversationId: string; effort: EffortLevel | null }
  | { type: "set_thinking_display"; conversationId: string; display: ThinkingDisplay }
  | { type: "switch_account"; conversationId: string; account: Account }
  | { type: "set_permission_mode"; conversationId: string; mode: PermissionMode }
  // Recounts the context window. "full" uses the token-count API and takes a few seconds.
  | { type: "refresh_context"; conversationId: string; detail: "summary" | "full" }
  | { type: "ping"; t: number };

export type ServerMessage =
  | { type: "ready"; serverTime: string }
  | { type: "event"; conversationId: string; seq: number; at: string; event: UiEvent }
  | { type: "replay_done"; conversationId: string; lastSeq: number }
  // Streaming text for the message in progress, appended to what came before.
  // Not stored; the final text arrives as an assistant_text or thinking event.
  // Clear the matching channel's buffer on that event.
  | { type: "delta"; conversationId: string; text: string; channel?: "text" | "thinking" }
  | { type: "conversation"; conversation: Conversation } // created or changed
  | { type: "conversation_deleted"; conversationId: string } // removed for good; drop it from every list
  | { type: "accounts"; accounts: AccountState[] }
  | { type: "bots"; bots: BotSummary[] } // the whole list, after any bot, routine, or report change
  | { type: "connectors"; state: ConnectorsState } // after any connect, disconnect, or setting change
  | { type: "mcp_servers"; servers: McpServer[] } // the whole list, after any change or check
  | { type: "terminals"; terminals: TerminalSession[] } // the whole list, after open, exit, close, or title change
  | { type: "computer"; state: ComputerState } // after any power, viewer, or activity change
  | { type: "error"; message: string; conversationId?: string }
  | { type: "pong"; t: number };

// ---- HTTP API (JSON). All /api routes except /api/auth/* and /api/session
// require the session cookie. State-changing requests require a matching
// Origin header.
//
// GET    /api/session                    -> SessionInfo
// POST   /api/auth/login/options         -> PublicKeyCredentialRequestOptionsJSON
// POST   /api/auth/login/verify          body: AuthenticationResponseJSON -> { ok: true }
// POST   /api/auth/register/options      body: { token } -> PublicKeyCredentialCreationOptionsJSON
// POST   /api/auth/register/verify       body: { token, label?, response: RegistrationResponseJSON } -> { ok: true }
// POST   /api/auth/logout                -> { ok: true }
// GET    /api/conversations              -> Conversation[] (newest first, archived excluded unless ?archived=1)
// POST   /api/conversations              body: { model?, account?, effort?, thinkingDisplay?, permissionMode?, cwd? } -> Conversation
//                                        (cwd defaults to the folder the last chat used, or the workspace)
// PATCH  /api/conversations/:id          body: { title?, pinned?, archived?, cwd?, mcpServers?, connectors? } -> Conversation
//                                        (cwd moves the session's transcript to the new folder; 400 while a turn runs
//                                        or when the folder isn't allowed. mcpServers and connectors take a list of
//                                        IDs, or null to follow the defaults; chats only. 400 for a bot thread or
//                                        run, for an unknown ID, or while a turn runs: "Stop the current turn first".
//                                        The next turn starts with the new set.)
// DELETE /api/conversations/:id          -> { ok: true } (permanent. Stops a running turn, then removes the events,
//                                        uploads, and SDK transcript. 400 for a bot's main thread; chats and runs
//                                        can go. Broadcasts conversation_deleted)
// GET    /api/folders?path=<abs>         -> FolderListing (subfolders only; 400 when the folder isn't allowed.
//                                        Without path, lists the folder the last chat used, or the workspace;
//                                        ?start=workspace lists the workspace instead)
// GET    /api/browse?path=<abs>          -> BrowseListing (files and folders; 403 for secrets, the server's own
//                                        folders, and paths outside home and the workspace; 404 when missing.
//                                        Without path, lists the folder the last chat used, or home)
// GET    /api/browse/file?path=<abs>[&download=1] -> the file. Inline types open in the tab; HTML and SVG
//                                        carry a CSP sandbox. download=1 sends Content-Disposition: attachment
// POST   /api/browse/upload?path=<dir>[&overwrite=1] multipart form, field "file" (max 25 MB) -> BrowseEntry
//                                        (409 when the name exists and overwrite isn't set)
// POST   /api/browse/mkdir               body: { path } -> BrowseEntry (the new folder; 409 when it exists)
// POST   /api/browse/rename              body: { path, name } -> BrowseEntry (name stays in the same folder)
// DELETE /api/browse?path=<abs>[&recursive=1] -> { ok: true } (a file, a link, or a folder; a non-empty folder
//                                        needs recursive=1 and gets a 409 without it)
// GET    /api/conversations/:id/events   ?after=<seq>&limit=<n> -> StoredEvent[]
// GET    /api/approvals                  -> Approval[] (pending only)
// GET    /api/accounts                   -> AccountState[]
// POST   /api/accounts/refresh           -> AccountState[] (reads the 5-hour and weekly usage of each logged-in
//                                        account without a turn; at most once per 2 minutes per account, and a
//                                        failed or throttled refresh returns the stored state)
// GET    /api/models?account=<a>         -> ModelOption[]
// POST   /api/uploads?conversationId=<id> multipart form, field "file" (max 25 MB) -> Attachment
// GET    /api/uploads/:id                -> the file (for image previews and downloads)
// GET    /api/files?q=<text>             -> FileSuggestion[] (max 50; for @ mentions)
// GET    /api/commands?conversationId=<id> -> CommandOption[] (app commands plus Claude Code's)
// GET    /api/bots                       -> BotSummary[]
// POST   /api/bots                       body: BotInput -> BotSummary
// PATCH  /api/bots/:id                   body: Partial<BotInput> & { paused? } -> BotSummary
// DELETE /api/bots/:id                   -> { ok: true } (archives its conversations; keeps its folder)
// POST   /api/bots/:id/reset             -> BotSummary (new session for the main thread; memory stays)
// GET    /api/bots/:id/runs              -> Conversation[] (newest first, at most 50)
// GET    /api/bots/:id/memory            -> { bot: string; shared: string | null }
// POST   /api/bots/:id/routines          body: RoutineInput -> Routine
// PATCH  /api/routines/:id               body: Partial<RoutineInput> & { enabled? } -> Routine
// DELETE /api/routines/:id               -> { ok: true }
// POST   /api/routines/:id/run           -> { conversationId } (runs now)
// GET    /api/connectors                 -> ConnectorsState
// PUT    /api/connectors/providers/:provider  body: { clientId, clientSecret } -> ConnectorsState
// DELETE /api/connectors/providers/:provider  -> ConnectorsState (removes UI-saved values only)
// POST   /api/connectors/:id/connect     -> { url } (the provider's consent page; the UI navigates there)
// GET    /api/connectors/oauth/callback  ?code&state (public: the SameSite=Strict cookie isn't sent on
//                                         the provider's redirect, so the single-use state authorizes it)
//                                         -> 303 redirect to /?view=connectors&connected=<id>
//                                         or /?view=connectors&connectError=<message>
// PATCH  /api/connectors/:id             body: { enabledInChats?, confirmSensitive? } -> Connector
// DELETE /api/connectors/:id             -> Connector (disconnects and revokes the token at the provider)
// POST   /api/connectors/:id/test        -> { ok: boolean; accountLabel?: string; error?: string }
// GET    /api/mcp-servers                -> McpServer[]
// POST   /api/mcp-servers                body: McpServerInput -> McpServer (checks it right away)
// PATCH  /api/mcp-servers/:id            body: Partial<McpServerInput> -> McpServer
// DELETE /api/mcp-servers/:id            -> { ok: true } (revokes OAuth tokens when it can)
// POST   /api/mcp-servers/:id/check      -> McpServer (connects, lists tools, updates status)
// POST   /api/mcp-servers/:id/connect    -> { url } (OAuth servers: the consent page; it returns through
//                                         /api/connectors/oauth/callback to /?view=mcp&connected=<id>
//                                         or /?view=mcp&connectError=<message>)
// PUT    /api/mcp-servers/:id/tools/:tool  body: { autoApprove: boolean } -> McpServer
// GET    /api/mcp-marketplace?q=&category=&cursor=
//                                         -> MarketplaceResult (curated matches first, then the official registry;
//                                            `category` limits to curated entries; `cursor` pages the registry only)
// GET    /api/terminals                  -> TerminalSession[]
// POST   /api/terminals                  body: { cwd?, cols, rows } -> TerminalSession (starts a login shell)
// PATCH  /api/terminals/:id              body: { title } -> TerminalSession
// DELETE /api/terminals/:id              -> { ok: true } (kills the shell and drops the scrollback)
// GET    /api/terminals/:id/socket       WebSocket upgrade; see TerminalClientFrame
// GET    /api/computer                   -> ComputerState
// POST   /api/computer/power             body: { on: boolean } -> ComputerState (returns at once with
//                                         "starting" or "saving"; progress arrives as "computer" messages)
// GET    /api/computer/vnc               WebSocket upgrade; binary RFB frames passed through to the guest
//                                         display (noVNC speaks RFB directly). Refused with 409 unless power is "on".
// GET    /api/push/key                   -> { publicKey: string | null } (VAPID; null if push is off)
// POST   /api/push/subscribe             body: PushSubscriptionJSON -> { ok: true }
// POST   /api/push/unsubscribe           body: { endpoint } -> { ok: true }
// GET    /api/home                       -> HomeStats (counts, activity, recent chats and reports, upcoming
//                                         routines, quota windows, and server info for the homepage)
// GET    /healthz                        -> Health (no auth; no personal data)
//
// Web Push: the server sends a notification for an approval_request, and for a
// turn_result, when no WebSocket is subscribed to that conversation. Payload:
// PushPayload as JSON.
//
// Pages: GET / (the app), GET /enroll?token=<t> (the app, enrollment view).

export interface BotInput {
  name: string;
  avatar?: string; // seed; the server picks a random one when omitted
  instructions: string;
  account?: Account;
  model?: string;
  effort?: EffortLevel | null;
  permissionMode?: PermissionMode;
  cwd?: string; // absolute; defaults to the workspace
  shareMemory?: boolean;
  connectors?: ConnectorId[];
  mcpServers?: string[];
}

// One folder in a listing, with the real path that "Use this folder" sends back.
export interface FolderEntry {
  name: string;
  path: string;
  hidden: boolean; // the name starts with "."; hidden folders come last
}

export interface FolderListing {
  path: string; // absolute real path
  name: string; // last segment, for the sheet title
  parent: string | null; // null when the parent can't be a working folder
  entries: FolderEntry[]; // subfolders only, at most 500
  truncated: boolean;
  shortcuts: { label: string; path: string }[]; // Home and Workspace
  recents: string[]; // folders chats and bots used lately, newest first
}

export interface RoutineInput {
  name: string;
  prompt: string;
  schedule: Schedule;
}

export interface PushPayload {
  title: string;
  body: string;
  conversationId: string;
  tag: string; // "approval:<id>", "turn:<conversationId>", or "report:<id>"
  url: string; // path to open, for example "/?c=<conversationId>"
}

export interface SessionInfo {
  authenticated: boolean;
  enrollmentOpen: boolean; // true when a valid enrollment token exists
}

export interface Health {
  ok: boolean;
  db: boolean;
  liveQueries: number;
  maxLiveQueries: number;
  accounts: Record<Account, { loggedIn: boolean; credentialExpiresAt?: string }>;
  version: string;
}

// ---- Conversation deletion and per-chat MCP selection (owner: deletion/MCP agent) ----

// ---- File browser (owner: files agent) ----

// One file or folder in a browse listing.
export interface BrowseEntry {
  name: string;
  path: string; // absolute, inside the listed folder (a link keeps its own path)
  isDir: boolean;
  size: number; // bytes; 0 for folders
  modifiedAt: string; // ISO 8601
  hidden: boolean; // the name starts with "."
  isLink: boolean; // a symbolic link whose target can be browsed
}

export interface BrowseListing {
  path: string; // absolute real path
  name: string;
  parent: string | null; // null when the parent can't be browsed
  entries: BrowseEntry[]; // folders first, then files, each by name; at most 2000
  total: number; // entries before the cap
  truncated: boolean;
  shortcuts: { label: string; path: string }[]; // Home and Workspace
}

// ---- MCP marketplace (owner: marketplace agent) ----

export type MarketplaceSource = "curated" | "registry";

// Where a value goes when you add the server: an environment variable, a request header, or a command-line argument.
export type MarketplaceFieldKind = "env" | "header" | "arg";

export interface MarketplaceField {
  kind: MarketplaceFieldKind;
  key: string; // the variable or header name; for "arg", an ID used in the "{arg:<key>}" placeholder
  label: string;
  help: string;
  secret: boolean;
  required: boolean;
  default?: string;
  prefix?: string; // text added before the value, for example "Bearer "
  suffix?: string;
  flag?: string; // "arg": the flag that goes before the value, for example "--db-path"
}

// What to pre-fill in the add form. An "{arg:<key>}" item in `args` stands for the value of that "arg" field.
export interface MarketplaceTemplate {
  transport: McpTransport;
  url?: string;
  command?: string;
  args?: string[];
  auth: McpAuth;
  headers?: Record<string, string>; // fixed headers that need no input
}

export interface MarketplaceEntry {
  id: string; // curated: a short slug. registry: the registry name, for example "io.github.upstash/context7"
  source: MarketplaceSource;
  name: string;
  slug: string; // suggested server name
  publisher: string;
  description: string;
  category: string;
  homepage: string | null; // https only
  template: MarketplaceTemplate;
  fields: MarketplaceField[];
  available: boolean; // false: this server can't run it, or the entry can't be mapped
  unavailableHint: string | null;
  // Set when the entry runs through a different runner than the template names, for example "bunx" for "npx".
  runnerNote: string | null;
}

export interface MarketplaceResult {
  entries: MarketplaceEntry[];
  nextCursor: string | null; // for the registry results
  registryError: string | null; // the registry didn't answer; curated results still come back
}

// ---- Homepage and usage (owner: homepage agent) ----

// Totals for one span of time, from the usage table. A turn is one finished turn_result.
export interface HomeActivity {
  turns: number;
  costUsd: number; // estimated
  inputTokens: number;
  outputTokens: number;
}

export interface HomeDay {
  date: string; // YYYY-MM-DD in the server's time zone
  turns: number;
  costUsd: number;
}

export interface HomeChat {
  id: string;
  title: string;
  state: ConversationState;
  account: Account;
  pinned: boolean;
  updatedAt: string; // ISO 8601
}

export interface HomeReport {
  id: string;
  botId: string;
  botName: string;
  conversationId: string;
  title: string;
  level: BotReport["level"];
  createdAt: string;
}

export interface HomeRoutine {
  routineId: string;
  routineName: string;
  botId: string;
  botName: string;
  nextRunAt: string; // ISO 8601
}

// What GET /api/home returns: everything the homepage shows, in one request.
export interface HomeStats {
  generatedAt: string; // ISO 8601
  counts: {
    chats: { active: number; archived: number };
    bots: { total: number; paused: number };
    routines: { enabled: number; total: number }; // of active bots
    connectors: number; // connected
    mcpServers: { total: number; working: number };
  };
  activity: {
    today: HomeActivity; // since midnight in the server's time zone
    last7Days: HomeActivity; // today and the six days before
    last30Days: HomeActivity;
    daily: HomeDay[]; // the last 14 days, oldest first, with zeros for quiet days
  };
  recentChats: HomeChat[]; // at most 5, newest first, archived excluded
  recentReports: HomeReport[]; // at most 5, newest first
  upcomingRoutines: HomeRoutine[]; // at most 5, soonest first; enabled routines of unpaused bots
  pendingApprovals: number;
  runningTurns: number; // conversations in the "running" or "waiting_approval" state
  liveQueries: number;
  maxLiveQueries: number;
  accounts: AccountState[]; // as of the last rate_limit_event each account saw
  server: {
    version: string;
    uptimeSeconds: number;
    workspaceDir: string;
    timeZone: string;
    disk: { freeBytes: number; totalBytes: number } | null; // of the workspace's file system
  };
}
