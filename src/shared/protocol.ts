// Shared contract between the Claude bot server (src/) and the web UI (web/).
// Both sides import this file. Change it only in step with both sides.

export type Account = "personal" | "work";

export type EffortLevel = "low" | "medium" | "high" | "xhigh" | "max";

// "summarized" shows readable summaries of Claude's thinking; "omitted" hides
// them. Thinking itself stays on for current models either way.
export type ThinkingDisplay = "summarized" | "omitted";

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
  | { kind: "notice"; level: "info" | "warning" | "error"; text: string };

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
  | { type: "accounts"; accounts: AccountState[] }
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
// POST   /api/conversations              body: { model?, account?, effort?, thinkingDisplay? } -> Conversation
// PATCH  /api/conversations/:id          body: { title?, pinned?, archived? } -> Conversation
// GET    /api/conversations/:id/events   ?after=<seq>&limit=<n> -> StoredEvent[]
// GET    /api/approvals                  -> Approval[] (pending only)
// GET    /api/accounts                   -> AccountState[]
// GET    /api/models?account=<a>         -> ModelOption[]
// POST   /api/uploads?conversationId=<id> multipart form, field "file" (max 25 MB) -> Attachment
// GET    /api/uploads/:id                -> the file (for image previews and downloads)
// GET    /api/files?q=<text>             -> FileSuggestion[] (max 50; for @ mentions)
// GET    /api/commands?conversationId=<id> -> CommandOption[] (app commands plus Claude Code's)
// GET    /api/push/key                   -> { publicKey: string | null } (VAPID; null if push is off)
// POST   /api/push/subscribe             body: PushSubscriptionJSON -> { ok: true }
// POST   /api/push/unsubscribe           body: { endpoint } -> { ok: true }
// GET    /healthz                        -> Health (no auth; no personal data)
//
// Web Push: the server sends a notification for an approval_request, and for a
// turn_result, when no WebSocket is subscribed to that conversation. Payload:
// PushPayload as JSON.
//
// Pages: GET / (the app), GET /enroll?token=<t> (the app, enrollment view).

export interface PushPayload {
  title: string;
  body: string;
  conversationId: string;
  tag: string; // "approval:<id>" or "turn:<conversationId>"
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
