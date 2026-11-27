import type { Database } from "bun:sqlite";
import { boundedJson } from "../agent/limits.ts";
import type {
  Account,
  AccountState,
  Approval,
  Attachment,
  Bot,
  BotReport,
  ConnectorId,
  ContextUsage,
  ConversationKind,
  EffortLevel,
  McpAuth,
  McpToolInfo,
  McpTransport,
  PermissionMode,
  Routine,
  Schedule,
  ThinkingDisplay,
  Conversation,
  ConversationState,
  QuotaWindow,
  StoredEvent,
  UiEvent,
} from "../shared/protocol.ts";

interface ConversationRow {
  id: string;
  title: string;
  session_id: string | null;
  account: string;
  model: string;
  status: string;
  pinned: number;
  archived: number;
  last_seq: number;
  cost_usd: number;
  last_total_cost: number;
  effort: string | null;
  thinking_display: string;
  permission_mode: string;
  cwd: string | null;
  mcp_servers: string | null;
  connectors: string | null;
  kind: string;
  bot_id: string | null;
  context: string | null;
  created_at: string;
  updated_at: string;
}

export interface ConversationInternals extends Conversation {
  sessionId: string | null;
  /** Last cumulative total_cost_usd the SDK reported for this conversation's session. */
  lastTotalCost: number;
}

export interface ConversationPatch {
  title?: string;
  sessionId?: string | null;
  account?: Account;
  model?: string;
  state?: ConversationState;
  pinned?: boolean;
  archived?: boolean;
  costUsd?: number;
  lastTotalCost?: number;
  effort?: EffortLevel | null;
  thinkingDisplay?: ThinkingDisplay;
  permissionMode?: PermissionMode;
  cwd?: string;
  mcpServers?: string[] | null;
  connectors?: ConnectorId[] | null;
  context?: ContextUsage | null;
}

export interface BotPatch {
  name?: string;
  avatar?: string;
  instructions?: string;
  account?: Account;
  model?: string;
  effort?: EffortLevel | null;
  permissionMode?: PermissionMode;
  cwd?: string;
  shareMemory?: boolean;
  connectors?: ConnectorId[];
  mcpServers?: string[];
  paused?: boolean;
  archived?: boolean;
}

export interface RoutinePatch {
  name?: string;
  prompt?: string;
  schedule?: Schedule;
  enabled?: boolean;
  nextRunAt?: string | null;
  lastRunAt?: string | null;
  lastRunConversationId?: string | null;
  lastStatus?: Routine["lastStatus"];
}

export interface ConnectionRow {
  connector: ConnectorId;
  accountLabel: string | null;
  scopes: string[];
  /** The encrypted token JSON. Null when disconnected. */
  tokenEnc: string | null;
  status: "disconnected" | "connected" | "error";
  error: string | null;
  enabledInChats: boolean;
  confirmSensitive: boolean;
  connectedAt: string | null;
  updatedAt: string;
}

export type ConnectionPatch = Partial<Omit<ConnectionRow, "connector" | "updatedAt">>;

/** A custom MCP server. The `*Enc` fields hold values encrypted with the connectors key. */
export interface McpServerRow {
  id: string;
  name: string;
  label: string;
  transport: McpTransport;
  url: string | null;
  command: string | null;
  args: string[];
  auth: McpAuth;
  /** Encrypted JSON object of header names to values. */
  headersEnc: string | null;
  /** Encrypted JSON object of environment variable names to values. */
  envEnc: string | null;
  /** Encrypted JSON: discovered endpoints, client registration, and tokens. */
  oauthEnc: string | null;
  enabledInChats: boolean;
  enabled: boolean;
  status: "unknown" | "ok" | "needs_auth" | "error";
  error: string | null;
  tools: McpToolInfo[];
  checkedAt: string | null;
  createdAt: string;
}

export type McpServerPatch = Partial<Omit<McpServerRow, "id" | "createdAt">>;

export interface OAuthClientRow {
  provider: string;
  clientId: string;
  secretEnc: string;
}

export interface PasskeyRow {
  id: string;
  publicKey: Uint8Array;
  counter: number;
  transports: string[];
  label: string | null;
}

export interface AccountRecord {
  name: Account;
  quotaStatus: AccountState["status"];
  rateLimitType?: string;
  resetsAt?: number;
  utilization?: number;
  windows: Record<string, QuotaWindow>;
  plan?: string;
  credentialExpiresAt?: string;
  updatedAt?: string;
}

const nowIso = () => new Date().toISOString();

/** Reads a JSON list column. NULL, or anything that isn't a list, reads as null. */
function parseList<T>(raw: string | null): T[] | null {
  if (raw === null) return null;
  try {
    const value: unknown = JSON.parse(raw);
    return Array.isArray(value) ? (value as T[]) : null;
  } catch {
    return null;
  }
}

function parseJsonArray(raw: unknown): unknown[] {
  try {
    const v = JSON.parse(String(raw ?? "[]"));
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

/** Typed access to the SQLite database. Every SQL statement in the server lives here. */
export class Store {
  /** Set by the session manager so conversation snapshots report whether a query is attached. */
  isLive: (conversationId: string) => boolean = () => false;
  /** The working folder of rows saved before folders were choosable. The session manager sets it to the workspace. */
  defaultCwd = "";

  constructor(readonly db: Database) {}

  // ---- Conversations ----

  createConversation(input: {
    id: string;
    title: string;
    account: Account;
    model: string;
    effort?: EffortLevel | null;
    thinkingDisplay?: ThinkingDisplay;
    permissionMode?: PermissionMode;
    cwd?: string;
    kind?: ConversationKind;
    botId?: string | null;
  }): ConversationInternals {
    const now = nowIso();
    this.db
      .query(
        `INSERT INTO conversations (id, title, account, model, effort, thinking_display, permission_mode, cwd, kind, bot_id,
                                    created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.title,
        input.account,
        input.model,
        input.effort ?? null,
        input.thinkingDisplay ?? "summarized",
        input.permissionMode ?? "default",
        input.cwd ?? null,
        input.kind ?? "chat",
        input.botId ?? null,
        now,
        now,
      );
    return this.requireConversation(input.id);
  }

  getConversation(id: string): ConversationInternals | null {
    const row = this.db.query("SELECT * FROM conversations WHERE id = ?").get(id) as ConversationRow | null;
    return row ? this.mapConversation(row) : null;
  }

  requireConversation(id: string): ConversationInternals {
    const conv = this.getConversation(id);
    if (!conv) throw new Error(`Conversation ${id} does not exist.`);
    return conv;
  }

  /** Chats only. Bot threads and runs are listed through their bot. */
  listConversations(includeArchived: boolean): ConversationInternals[] {
    const rows = this.db
      .query(
        `SELECT * FROM conversations WHERE kind = 'chat' ${includeArchived ? "" : "AND archived = 0"}
         ORDER BY updated_at DESC`,
      )
      .all() as ConversationRow[];
    return rows.map((r) => this.mapConversation(r));
  }

  listBotConversations(botId: string, kind: ConversationKind, limit = 50): ConversationInternals[] {
    const rows = this.db
      .query("SELECT * FROM conversations WHERE bot_id = ? AND kind = ? ORDER BY created_at DESC LIMIT ?")
      .all(botId, kind, limit) as ConversationRow[];
    return rows.map((r) => this.mapConversation(r));
  }

  /** The folder the most recently active chat works in, or null when no chat has chosen one. */
  lastChatCwd(): string | null {
    const row = this.db
      .query("SELECT cwd FROM conversations WHERE kind = 'chat' AND cwd IS NOT NULL ORDER BY updated_at DESC LIMIT 1")
      .get() as { cwd: string } | null;
    return row?.cwd ?? null;
  }

  /** Folders that chats and bots work in, most recently used first. */
  recentCwds(limit: number): string[] {
    const rows = this.db
      .query(
        `SELECT cwd, MAX(at) AS at FROM (
           SELECT cwd, updated_at AS at FROM conversations WHERE kind = 'chat' AND cwd IS NOT NULL
           UNION ALL
           SELECT cwd, updated_at AS at FROM bots WHERE archived = 0 AND cwd IS NOT NULL
         ) GROUP BY cwd ORDER BY at DESC LIMIT ?`,
      )
      .all(limit) as { cwd: string }[];
    return rows.map((r) => r.cwd);
  }

  countActiveRuns(botId: string): number {
    const row = this.db
      .query("SELECT COUNT(*) AS n FROM conversations WHERE bot_id = ? AND kind = 'run' AND status IN ('running', 'waiting_approval')")
      .get(botId) as { n: number };
    return row.n;
  }

  updateConversation(id: string, patch: ConversationPatch, touch = true): ConversationInternals {
    const sets: string[] = [];
    const values: (string | number | null)[] = [];
    const add = (column: string, value: string | number | null) => {
      sets.push(`${column} = ?`);
      values.push(value);
    };
    if (patch.title !== undefined) add("title", patch.title);
    if (patch.sessionId !== undefined) add("session_id", patch.sessionId);
    if (patch.account !== undefined) add("account", patch.account);
    if (patch.model !== undefined) add("model", patch.model);
    if (patch.state !== undefined) add("status", patch.state);
    if (patch.pinned !== undefined) add("pinned", patch.pinned ? 1 : 0);
    if (patch.archived !== undefined) add("archived", patch.archived ? 1 : 0);
    if (patch.costUsd !== undefined) add("cost_usd", patch.costUsd);
    if (patch.lastTotalCost !== undefined) add("last_total_cost", patch.lastTotalCost);
    if (patch.effort !== undefined) add("effort", patch.effort);
    if (patch.thinkingDisplay !== undefined) add("thinking_display", patch.thinkingDisplay);
    if (patch.permissionMode !== undefined) add("permission_mode", patch.permissionMode);
    if (patch.cwd !== undefined) add("cwd", patch.cwd);
    if (patch.mcpServers !== undefined) add("mcp_servers", patch.mcpServers === null ? null : JSON.stringify(patch.mcpServers));
    if (patch.connectors !== undefined) add("connectors", patch.connectors === null ? null : JSON.stringify(patch.connectors));
    if (patch.context !== undefined) add("context", patch.context === null ? null : JSON.stringify(patch.context));
    if (touch) add("updated_at", nowIso());
    if (sets.length > 0) {
      this.db.query(`UPDATE conversations SET ${sets.join(", ")} WHERE id = ?`).run(...values, id);
    }
    return this.requireConversation(id);
  }

  /**
   * Removes a conversation for good. Its events and uploads go with it (cascade). Approvals go too, because
   * they hold tool input. The audit log and the usage history stay, and routines and reports that pointed
   * at it keep working without the link.
   */
  deleteConversation(id: string): void {
    this.db.transaction(() => {
      this.db.query("DELETE FROM approvals WHERE conversation_id = ?").run(id);
      this.db.query("UPDATE routines SET last_run_conversation_id = NULL WHERE last_run_conversation_id = ?").run(id);
      this.db.query("DELETE FROM conversations WHERE id = ?").run(id);
    })();
  }

  /** Marks conversations that were mid-turn when the server stopped as idle. */
  resetRunningStates(): void {
    this.db.query("UPDATE conversations SET status = 'idle' WHERE status != 'idle'").run();
  }

  private mapConversation(row: ConversationRow): ConversationInternals {
    return {
      id: row.id,
      title: row.title,
      account: row.account as Account,
      model: row.model,
      effort: (row.effort as EffortLevel | null) ?? null,
      thinkingDisplay: row.thinking_display as ThinkingDisplay,
      permissionMode: (row.permission_mode as PermissionMode) ?? "default",
      cwd: row.cwd ?? this.defaultCwd,
      mcpServers: parseList<string>(row.mcp_servers),
      connectors: parseList<ConnectorId>(row.connectors),
      kind: (row.kind as ConversationKind) ?? "chat",
      botId: row.bot_id ?? null,
      context: row.context ? (JSON.parse(row.context) as ContextUsage) : null,
      state: row.status as ConversationState,
      live: this.isLive(row.id),
      pinned: row.pinned === 1,
      archived: row.archived === 1,
      lastSeq: row.last_seq,
      costUsd: row.cost_usd,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      sessionId: row.session_id,
      lastTotalCost: row.last_total_cost,
    };
  }

  // ---- Bots, routines, reports ----

  insertBot(b: Bot): void {
    this.db
      .query(
        `INSERT INTO bots (id, name, avatar, instructions, account, model, effort, permission_mode, cwd, share_memory, paused,
                           connectors, mcp_servers, thread_id, folder, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        b.id,
        b.name,
        b.avatar,
        b.instructions,
        b.account,
        b.model,
        b.effort,
        b.permissionMode,
        b.cwd,
        b.shareMemory ? 1 : 0,
        b.paused ? 1 : 0,
        JSON.stringify(b.connectors),
        JSON.stringify(b.mcpServers),
        b.threadId,
        b.folder,
        b.createdAt,
        b.updatedAt,
      );
  }

  getBot(id: string): Bot | null {
    const r = this.db.query("SELECT * FROM bots WHERE id = ? AND archived = 0").get(id) as Record<string, any> | null;
    return r ? this.mapBot(r) : null;
  }

  listBots(): Bot[] {
    const rows = this.db.query("SELECT * FROM bots WHERE archived = 0 ORDER BY created_at ASC").all() as Record<string, any>[];
    return rows.map((r) => this.mapBot(r));
  }

  updateBot(id: string, patch: BotPatch): Bot | null {
    const sets: string[] = [];
    const values: (string | number | null)[] = [];
    const add = (column: string, value: string | number | null) => {
      sets.push(`${column} = ?`);
      values.push(value);
    };
    if (patch.name !== undefined) add("name", patch.name);
    if (patch.avatar !== undefined) add("avatar", patch.avatar);
    if (patch.instructions !== undefined) add("instructions", patch.instructions);
    if (patch.account !== undefined) add("account", patch.account);
    if (patch.model !== undefined) add("model", patch.model);
    if (patch.effort !== undefined) add("effort", patch.effort);
    if (patch.permissionMode !== undefined) add("permission_mode", patch.permissionMode);
    if (patch.cwd !== undefined) add("cwd", patch.cwd);
    if (patch.shareMemory !== undefined) add("share_memory", patch.shareMemory ? 1 : 0);
    if (patch.connectors !== undefined) add("connectors", JSON.stringify(patch.connectors));
    if (patch.mcpServers !== undefined) add("mcp_servers", JSON.stringify(patch.mcpServers));
    if (patch.paused !== undefined) add("paused", patch.paused ? 1 : 0);
    if (patch.archived !== undefined) add("archived", patch.archived ? 1 : 0);
    add("updated_at", nowIso());
    this.db.query(`UPDATE bots SET ${sets.join(", ")} WHERE id = ?`).run(...values, id);
    return this.getBot(id);
  }

  private mapBot(r: Record<string, any>): Bot {
    return {
      id: r.id,
      name: r.name,
      avatar: r.avatar ?? r.id,
      instructions: r.instructions,
      account: r.account as Account,
      model: r.model,
      effort: (r.effort as EffortLevel | null) ?? null,
      permissionMode: r.permission_mode as PermissionMode,
      cwd: r.cwd ?? this.defaultCwd,
      shareMemory: r.share_memory === 1,
      connectors: parseJsonArray(r.connectors) as ConnectorId[],
      mcpServers: parseJsonArray(r.mcp_servers).map(String),
      paused: r.paused === 1,
      threadId: r.thread_id,
      folder: r.folder,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  }

  insertRoutine(r: Routine): void {
    this.db
      .query(
        `INSERT INTO routines (id, bot_id, name, prompt, schedule, enabled, created_by, next_run_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(r.id, r.botId, r.name, r.prompt, JSON.stringify(r.schedule), r.enabled ? 1 : 0, r.createdBy, r.nextRunAt, r.createdAt);
  }

  getRoutine(id: string): Routine | null {
    const r = this.db.query("SELECT * FROM routines WHERE id = ?").get(id) as Record<string, any> | null;
    return r ? this.mapRoutine(r) : null;
  }

  listRoutines(botId?: string): Routine[] {
    const q = botId
      ? this.db.query("SELECT * FROM routines WHERE bot_id = ? ORDER BY created_at ASC").all(botId)
      : this.db.query("SELECT * FROM routines ORDER BY created_at ASC").all();
    return (q as Record<string, any>[]).map((r) => this.mapRoutine(r));
  }

  /** Enabled routines of active, unpaused bots whose next run is at or before the given time. */
  listDueRoutines(nowIsoTime: string): Routine[] {
    const rows = this.db
      .query(
        `SELECT r.* FROM routines r JOIN bots b ON b.id = r.bot_id
         WHERE r.enabled = 1 AND b.paused = 0 AND b.archived = 0 AND r.next_run_at IS NOT NULL AND r.next_run_at <= ?
         ORDER BY r.next_run_at ASC`,
      )
      .all(nowIsoTime) as Record<string, any>[];
    return rows.map((r) => this.mapRoutine(r));
  }

  updateRoutine(id: string, patch: RoutinePatch): Routine | null {
    const sets: string[] = [];
    const values: (string | number | null)[] = [];
    const add = (column: string, value: string | number | null) => {
      sets.push(`${column} = ?`);
      values.push(value);
    };
    if (patch.name !== undefined) add("name", patch.name);
    if (patch.prompt !== undefined) add("prompt", patch.prompt);
    if (patch.schedule !== undefined) add("schedule", JSON.stringify(patch.schedule));
    if (patch.enabled !== undefined) add("enabled", patch.enabled ? 1 : 0);
    if (patch.nextRunAt !== undefined) add("next_run_at", patch.nextRunAt);
    if (patch.lastRunAt !== undefined) add("last_run_at", patch.lastRunAt);
    if (patch.lastRunConversationId !== undefined) add("last_run_conversation_id", patch.lastRunConversationId);
    if (patch.lastStatus !== undefined) add("last_status", patch.lastStatus);
    if (sets.length > 0) this.db.query(`UPDATE routines SET ${sets.join(", ")} WHERE id = ?`).run(...values, id);
    return this.getRoutine(id);
  }

  deleteRoutine(id: string): boolean {
    return this.db.query("DELETE FROM routines WHERE id = ?").run(id).changes === 1;
  }

  private mapRoutine(r: Record<string, any>): Routine {
    return {
      id: r.id,
      botId: r.bot_id,
      name: r.name,
      prompt: r.prompt,
      schedule: JSON.parse(r.schedule) as Schedule,
      enabled: r.enabled === 1,
      createdBy: r.created_by === "bot" ? "bot" : "user",
      nextRunAt: r.next_run_at ?? null,
      lastRunAt: r.last_run_at ?? null,
      lastRunConversationId: r.last_run_conversation_id ?? null,
      lastStatus: (r.last_status as Routine["lastStatus"]) ?? null,
      createdAt: r.created_at,
    };
  }

  insertReport(r: BotReport): void {
    this.db
      .query("INSERT INTO bot_reports (id, bot_id, conversation_id, title, body, level, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(r.id, r.botId, r.conversationId, r.title, r.body, r.level, r.createdAt);
  }

  /** Newest first. With several bot IDs, the reports of all of them. */
  listReports(botIds: string[], limit: number): BotReport[] {
    if (botIds.length === 0) return [];
    const marks = botIds.map(() => "?").join(", ");
    const rows = this.db
      .query(`SELECT * FROM bot_reports WHERE bot_id IN (${marks}) ORDER BY created_at DESC LIMIT ?`)
      .all(...botIds, limit) as Record<string, any>[];
    return rows.map((r) => ({
      id: r.id,
      botId: r.bot_id,
      conversationId: r.conversation_id,
      title: r.title,
      body: r.body,
      level: r.level as BotReport["level"],
      createdAt: r.created_at,
    }));
  }

  // ---- Event log ----

  /** Appends an event and assigns the next sequence number for the conversation. */
  appendEvent(conversationId: string, event: UiEvent): StoredEvent {
    const at = nowIso();
    return this.db.transaction(() => {
      const row = this.db
        .query("UPDATE conversations SET last_seq = last_seq + 1 WHERE id = ? RETURNING last_seq")
        .get(conversationId) as { last_seq: number } | null;
      if (!row) throw new Error(`Conversation ${conversationId} does not exist.`);
      this.db
        .query("INSERT INTO events (conversation_id, seq, type, payload, created_at) VALUES (?, ?, ?, ?, ?)")
        .run(conversationId, row.last_seq, event.kind, JSON.stringify(event), at);
      return { seq: row.last_seq, at, event };
    })();
  }

  listEvents(conversationId: string, after = 0, limit = 1000): StoredEvent[] {
    const rows = this.db
      .query(
        `SELECT seq, payload, created_at FROM events
         WHERE conversation_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?`,
      )
      .all(conversationId, after, limit) as { seq: number; payload: string; created_at: string }[];
    return rows.map((r) => ({ seq: r.seq, at: r.created_at, event: JSON.parse(r.payload) as UiEvent }));
  }

  // ---- Approvals ----

  insertApproval(a: Approval): void {
    this.db
      .query(
        `INSERT INTO approvals (id, conversation_id, tool_use_id, tool, input, title, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(a.id, a.conversationId, a.toolUseId, a.tool, JSON.stringify(a.input), a.title, a.status, a.createdAt);
  }

  /** Records the decision. The stored input shrinks to the storage limit once nobody needs the full text. */
  resolveApproval(id: string, status: Approval["status"], note?: string): void {
    const row = this.db.query("SELECT input FROM approvals WHERE id = ?").get(id) as { input: string } | null;
    if (row) {
      this.db.query("UPDATE approvals SET input = ? WHERE id = ?").run(boundedJson(JSON.parse(row.input)), id);
    }
    this.db
      .query("UPDATE approvals SET status = ?, decided_at = ?, note = ? WHERE id = ?")
      .run(status, nowIso(), note ?? null, id);
  }

  listPendingApprovals(): Approval[] {
    const rows = this.db
      .query("SELECT * FROM approvals WHERE status = 'pending' ORDER BY created_at ASC")
      .all() as Record<string, string>[];
    return rows.map((r) => ({
      id: r.id!,
      conversationId: r.conversation_id!,
      toolUseId: r.tool_use_id!,
      tool: r.tool!,
      input: JSON.parse(r.input!),
      title: r.title!,
      status: r.status as Approval["status"],
      createdAt: r.created_at!,
    }));
  }

  getApprovalStatus(id: string): Approval["status"] | null {
    const row = this.db.query("SELECT status FROM approvals WHERE id = ?").get(id) as { status: string } | null;
    return (row?.status as Approval["status"]) ?? null;
  }

  // ---- Connectors ----

  getOAuthClient(provider: string): OAuthClientRow | null {
    const r = this.db.query("SELECT * FROM oauth_clients WHERE provider = ?").get(provider) as Record<string, any> | null;
    return r ? { provider, clientId: r.client_id, secretEnc: r.client_secret_enc } : null;
  }

  saveOAuthClient(provider: string, clientId: string, secretEnc: string): void {
    this.db
      .query(
        `INSERT INTO oauth_clients (provider, client_id, client_secret_enc, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (provider) DO UPDATE SET client_id = excluded.client_id,
           client_secret_enc = excluded.client_secret_enc, updated_at = excluded.updated_at`,
      )
      .run(provider, clientId, secretEnc, nowIso());
  }

  deleteOAuthClient(provider: string): void {
    this.db.query("DELETE FROM oauth_clients WHERE provider = ?").run(provider);
  }

  getConnection(connector: string): ConnectionRow | null {
    const r = this.db.query("SELECT * FROM connections WHERE connector = ?").get(connector) as Record<string, any> | null;
    return r ? this.mapConnection(r) : null;
  }

  listConnections(): ConnectionRow[] {
    const rows = this.db.query("SELECT * FROM connections").all() as Record<string, any>[];
    return rows.map((r) => this.mapConnection(r));
  }

  /** Creates the row on first use, then applies the patch. Fields you leave out keep their values. */
  saveConnection(connector: ConnectorId, patch: ConnectionPatch): ConnectionRow {
    const now = nowIso();
    this.db
      .query("INSERT INTO connections (connector, updated_at) VALUES (?, ?) ON CONFLICT (connector) DO NOTHING")
      .run(connector, now);
    const sets: string[] = ["updated_at = ?"];
    const values: (string | number | null)[] = [now];
    const add = (column: string, value: string | number | null) => {
      sets.push(`${column} = ?`);
      values.push(value);
    };
    if (patch.accountLabel !== undefined) add("account_label", patch.accountLabel);
    if (patch.scopes !== undefined) add("scopes", JSON.stringify(patch.scopes));
    if (patch.tokenEnc !== undefined) add("token_enc", patch.tokenEnc);
    if (patch.status !== undefined) add("status", patch.status);
    if (patch.error !== undefined) add("error", patch.error);
    if (patch.enabledInChats !== undefined) add("enabled_in_chats", patch.enabledInChats ? 1 : 0);
    if (patch.confirmSensitive !== undefined) add("confirm_sensitive", patch.confirmSensitive ? 1 : 0);
    if (patch.connectedAt !== undefined) add("connected_at", patch.connectedAt);
    this.db.query(`UPDATE connections SET ${sets.join(", ")} WHERE connector = ?`).run(...values, connector);
    return this.getConnection(connector)!;
  }

  private mapConnection(r: Record<string, any>): ConnectionRow {
    return {
      connector: r.connector as ConnectorId,
      accountLabel: r.account_label ?? null,
      scopes: parseJsonArray(r.scopes).map(String),
      tokenEnc: r.token_enc ?? null,
      status: r.status,
      error: r.error ?? null,
      enabledInChats: r.enabled_in_chats === 1,
      confirmSensitive: r.confirm_sensitive === 1,
      connectedAt: r.connected_at ?? null,
      updatedAt: r.updated_at,
    };
  }

  /** `kind` says what `connector` holds: a connector ID, or an MCP server ID. */
  insertOAuthState(s: { state: string; connector: string; verifier: string; expiresAt: number; kind?: "connector" | "mcp" }): void {
    this.db
      .query("INSERT INTO oauth_states (state, connector, verifier, expires_at, kind) VALUES (?, ?, ?, ?, ?)")
      .run(s.state, s.connector, s.verifier, s.expiresAt, s.kind ?? "connector");
  }

  /** Reads which flow a state belongs to without using it. Null for an unknown state. */
  oauthStateKind(state: string): "connector" | "mcp" | null {
    const r = this.db.query("SELECT kind FROM oauth_states WHERE state = ?").get(state) as { kind: string } | null;
    return r ? (r.kind === "mcp" ? "mcp" : "connector") : null;
  }

  /** Single use: the row is deleted whether or not it has expired. Returns null for an unknown or expired state. */
  consumeOAuthState(state: string, nowMs: number): { connector: string; verifier: string; kind: "connector" | "mcp" } | null {
    const r = this.db.query("SELECT * FROM oauth_states WHERE state = ?").get(state) as Record<string, any> | null;
    if (!r) return null;
    this.db.query("DELETE FROM oauth_states WHERE state = ?").run(state);
    if (r.expires_at <= nowMs) return null;
    return { connector: r.connector as string, verifier: r.verifier, kind: r.kind === "mcp" ? "mcp" : "connector" };
  }

  purgeOAuthStates(nowMs: number): void {
    this.db.query("DELETE FROM oauth_states WHERE expires_at <= ?").run(nowMs);
  }

  // ---- Custom MCP servers ----

  getMcpServer(id: string): McpServerRow | null {
    const r = this.db.query("SELECT * FROM mcp_servers WHERE id = ?").get(id) as Record<string, any> | null;
    return r ? this.mapMcpServer(r) : null;
  }

  getMcpServerByName(name: string): McpServerRow | null {
    const r = this.db.query("SELECT * FROM mcp_servers WHERE name = ?").get(name) as Record<string, any> | null;
    return r ? this.mapMcpServer(r) : null;
  }

  listMcpServers(): McpServerRow[] {
    const rows = this.db.query("SELECT * FROM mcp_servers ORDER BY created_at, id").all() as Record<string, any>[];
    return rows.map((r) => this.mapMcpServer(r));
  }

  insertMcpServer(row: McpServerRow): void {
    this.db
      .query(
        `INSERT INTO mcp_servers (id, name, label, transport, url, command, args, auth, headers_enc, env_enc, oauth_enc,
                                  enabled_in_chats, enabled, status, error, tools, checked_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row.id,
        row.name,
        row.label,
        row.transport,
        row.url,
        row.command,
        JSON.stringify(row.args),
        row.auth,
        row.headersEnc,
        row.envEnc,
        row.oauthEnc,
        row.enabledInChats ? 1 : 0,
        row.enabled ? 1 : 0,
        row.status,
        row.error,
        JSON.stringify(row.tools),
        row.checkedAt,
        row.createdAt,
        nowIso(),
      );
  }

  /** Applies the patch. Fields you leave out keep their values. Returns null for an unknown ID. */
  updateMcpServer(id: string, patch: McpServerPatch): McpServerRow | null {
    const sets: string[] = ["updated_at = ?"];
    const values: (string | number | null)[] = [nowIso()];
    const add = (column: string, value: string | number | null) => {
      sets.push(`${column} = ?`);
      values.push(value);
    };
    if (patch.name !== undefined) add("name", patch.name);
    if (patch.label !== undefined) add("label", patch.label);
    if (patch.transport !== undefined) add("transport", patch.transport);
    if (patch.url !== undefined) add("url", patch.url);
    if (patch.command !== undefined) add("command", patch.command);
    if (patch.args !== undefined) add("args", JSON.stringify(patch.args));
    if (patch.auth !== undefined) add("auth", patch.auth);
    if (patch.headersEnc !== undefined) add("headers_enc", patch.headersEnc);
    if (patch.envEnc !== undefined) add("env_enc", patch.envEnc);
    if (patch.oauthEnc !== undefined) add("oauth_enc", patch.oauthEnc);
    if (patch.enabledInChats !== undefined) add("enabled_in_chats", patch.enabledInChats ? 1 : 0);
    if (patch.enabled !== undefined) add("enabled", patch.enabled ? 1 : 0);
    if (patch.status !== undefined) add("status", patch.status);
    if (patch.error !== undefined) add("error", patch.error);
    if (patch.tools !== undefined) add("tools", JSON.stringify(patch.tools));
    if (patch.checkedAt !== undefined) add("checked_at", patch.checkedAt);
    this.db.query(`UPDATE mcp_servers SET ${sets.join(", ")} WHERE id = ?`).run(...values, id);
    return this.getMcpServer(id);
  }

  /** Deletes the server and removes its ID from every bot's list. */
  deleteMcpServer(id: string): void {
    this.db.transaction(() => {
      this.db.query("DELETE FROM mcp_servers WHERE id = ?").run(id);
      const bots = this.db.query("SELECT id, mcp_servers FROM bots").all() as { id: string; mcp_servers: string }[];
      for (const b of bots) {
        const ids = parseJsonArray(b.mcp_servers).map(String);
        if (!ids.includes(id)) continue;
        this.db.query("UPDATE bots SET mcp_servers = ? WHERE id = ?").run(JSON.stringify(ids.filter((x) => x !== id)), b.id);
      }
    })();
  }

  private mapMcpServer(r: Record<string, any>): McpServerRow {
    return {
      id: r.id,
      name: r.name,
      label: r.label,
      transport: r.transport,
      url: r.url ?? null,
      command: r.command ?? null,
      args: parseJsonArray(r.args).map(String),
      auth: r.auth,
      headersEnc: r.headers_enc ?? null,
      envEnc: r.env_enc ?? null,
      oauthEnc: r.oauth_enc ?? null,
      enabledInChats: r.enabled_in_chats === 1,
      enabled: r.enabled === 1,
      status: r.status,
      error: r.error ?? null,
      tools: parseJsonArray(r.tools) as McpToolInfo[],
      checkedAt: r.checked_at ?? null,
      createdAt: r.created_at,
    };
  }

  // ---- Usage and audit ----

  recordUsage(u: {
    conversationId: string;
    account: Account;
    model: string;
    inputTokens: number;
    outputTokens: number;
    costUsd: number;
  }): void {
    this.db
      .query(
        `INSERT INTO usage (conversation_id, account, model, input_tokens, output_tokens, cost_usd, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(u.conversationId, u.account, u.model, u.inputTokens, u.outputTokens, u.costUsd, nowIso());
  }

  audit(conversationId: string | null, tool: string, input: unknown, decision: string): void {
    this.db
      .query("INSERT INTO audit (conversation_id, tool, input, decision, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(conversationId, tool, boundedJson(input), decision, nowIso());
  }

  listAudit(conversationId?: string): { tool: string; decision: string; input: string }[] {
    const sql = `SELECT tool, decision, input FROM audit ${conversationId ? "WHERE conversation_id = ?" : ""} ORDER BY id`;
    const q = this.db.query(sql);
    return (conversationId ? q.all(conversationId) : q.all()) as { tool: string; decision: string; input: string }[];
  }

  // ---- Accounts ----

  getAccountRecord(name: Account): AccountRecord | null {
    const r = this.db.query("SELECT * FROM accounts WHERE name = ?").get(name) as Record<string, any> | null;
    if (!r) return null;
    return {
      name,
      quotaStatus: r.quota_status,
      rateLimitType: r.rate_limit_type ?? undefined,
      resetsAt: r.resets_at ?? undefined,
      utilization: r.utilization ?? undefined,
      windows: JSON.parse(r.windows ?? "{}"),
      plan: r.plan ?? undefined,
      credentialExpiresAt: r.credential_expires_at ?? undefined,
      updatedAt: r.updated_at ?? undefined,
    };
  }

  saveAccountRecord(a: AccountRecord): void {
    this.db
      .query(
        `INSERT INTO accounts (name, quota_status, rate_limit_type, resets_at, utilization, windows, plan,
                               credential_expires_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (name) DO UPDATE SET
           quota_status = excluded.quota_status, rate_limit_type = excluded.rate_limit_type,
           resets_at = excluded.resets_at, utilization = excluded.utilization,
           windows = excluded.windows, plan = excluded.plan,
           credential_expires_at = excluded.credential_expires_at, updated_at = excluded.updated_at`,
      )
      .run(
        a.name,
        a.quotaStatus,
        a.rateLimitType ?? null,
        a.resetsAt ?? null,
        a.utilization ?? null,
        JSON.stringify(a.windows),
        a.plan ?? null,
        a.credentialExpiresAt ?? null,
        a.updatedAt ?? nowIso(),
      );
  }

  // ---- Passkeys, sessions, enrollment tokens ----

  listPasskeys(): PasskeyRow[] {
    const rows = this.db.query("SELECT * FROM passkeys").all() as Record<string, any>[];
    return rows.map((r) => this.mapPasskey(r));
  }

  getPasskey(id: string): PasskeyRow | null {
    const r = this.db.query("SELECT * FROM passkeys WHERE id = ?").get(id) as Record<string, any> | null;
    return r ? this.mapPasskey(r) : null;
  }

  private mapPasskey(r: Record<string, any>): PasskeyRow {
    return {
      id: r.id,
      publicKey: new Uint8Array(r.public_key),
      counter: r.counter,
      transports: r.transports ? JSON.parse(r.transports) : [],
      label: r.label ?? null,
    };
  }

  insertPasskey(p: PasskeyRow): void {
    this.db
      .query("INSERT INTO passkeys (id, public_key, counter, transports, label, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(p.id, p.publicKey, p.counter, JSON.stringify(p.transports), p.label, nowIso());
  }

  updatePasskeyCounter(id: string, counter: number): void {
    this.db.query("UPDATE passkeys SET counter = ? WHERE id = ?").run(counter, id);
  }

  insertAuthSession(idHash: string, passkeyId: string | null, expiresAtMs: number): void {
    this.db
      .query("INSERT INTO auth_sessions (id_hash, passkey_id, created_at, expires_at) VALUES (?, ?, ?, ?)")
      .run(idHash, passkeyId, nowIso(), expiresAtMs);
  }

  authSessionValid(idHash: string, nowMs: number): boolean {
    const row = this.db.query("SELECT expires_at FROM auth_sessions WHERE id_hash = ?").get(idHash) as
      | { expires_at: number }
      | null;
    return row !== null && row.expires_at > nowMs;
  }

  deleteAuthSession(idHash: string): void {
    this.db.query("DELETE FROM auth_sessions WHERE id_hash = ?").run(idHash);
  }

  deleteExpiredAuthSessions(nowMs: number): void {
    this.db.query("DELETE FROM auth_sessions WHERE expires_at <= ?").run(nowMs);
  }

  insertEnrollmentToken(tokenHash: string, expiresAtMs: number): void {
    this.db
      .query("INSERT INTO enrollment_tokens (token_hash, created_at, expires_at) VALUES (?, ?, ?)")
      .run(tokenHash, nowIso(), expiresAtMs);
  }

  enrollmentTokenValid(tokenHash: string, nowMs: number): boolean {
    const row = this.db
      .query("SELECT 1 AS ok FROM enrollment_tokens WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?")
      .get(tokenHash, nowMs);
    return row !== null;
  }

  /** Marks the token used. Returns false when it is unknown, expired, or already used. */
  consumeEnrollmentToken(tokenHash: string, nowMs: number): boolean {
    const result = this.db
      .query("UPDATE enrollment_tokens SET used_at = ? WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?")
      .run(nowIso(), tokenHash, nowMs);
    return result.changes === 1;
  }

  hasOpenEnrollmentToken(nowMs: number): boolean {
    const row = this.db
      .query("SELECT 1 AS ok FROM enrollment_tokens WHERE used_at IS NULL AND expires_at > ? LIMIT 1")
      .get(nowMs);
    return row !== null;
  }

  // ---- Uploads ----

  insertUpload(conversationId: string, a: Attachment): void {
    this.db
      .query("INSERT INTO uploads (id, conversation_id, name, mime, size, kind, path, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(a.id, conversationId, a.name, a.mime, a.size, a.kind, a.path, nowIso());
  }

  getUpload(id: string): (Attachment & { conversationId: string }) | null {
    const r = this.db.query("SELECT * FROM uploads WHERE id = ?").get(id) as Record<string, any> | null;
    return r
      ? { id: r.id, name: r.name, mime: r.mime, size: r.size, kind: r.kind, path: r.path, conversationId: r.conversation_id }
      : null;
  }

  // ---- Push subscriptions ----

  savePushSubscription(endpoint: string, subscription: unknown): void {
    this.db
      .query(
        `INSERT INTO push_subscriptions (endpoint, subscription, created_at) VALUES (?, ?, ?)
         ON CONFLICT (endpoint) DO UPDATE SET subscription = excluded.subscription`,
      )
      .run(endpoint, JSON.stringify(subscription), nowIso());
  }

  deletePushSubscription(endpoint: string): void {
    this.db.query("DELETE FROM push_subscriptions WHERE endpoint = ?").run(endpoint);
  }

  listPushSubscriptions(): { endpoint: string; subscription: unknown }[] {
    const rows = this.db.query("SELECT endpoint, subscription FROM push_subscriptions").all() as {
      endpoint: string;
      subscription: string;
    }[];
    return rows.map((r) => ({ endpoint: r.endpoint, subscription: JSON.parse(r.subscription) }));
  }
}
