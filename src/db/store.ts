import type { Database } from "bun:sqlite";
import { boundedJson } from "../agent/limits.ts";
import type {
  Account,
  AccountState,
  Approval,
  Attachment,
  Bot,
  BotReport,
  ContextUsage,
  ConversationKind,
  EffortLevel,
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
  context?: ContextUsage | null;
}

export interface BotPatch {
  name?: string;
  instructions?: string;
  account?: Account;
  model?: string;
  effort?: EffortLevel | null;
  permissionMode?: PermissionMode;
  shareMemory?: boolean;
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

/** Typed access to the SQLite database. Every SQL statement in the server lives here. */
export class Store {
  /** Set by the session manager so conversation snapshots report whether a query is attached. */
  isLive: (conversationId: string) => boolean = () => false;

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
    kind?: ConversationKind;
    botId?: string | null;
  }): ConversationInternals {
    const now = nowIso();
    this.db
      .query(
        `INSERT INTO conversations (id, title, account, model, effort, thinking_display, permission_mode, kind, bot_id,
                                    created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.title,
        input.account,
        input.model,
        input.effort ?? null,
        input.thinkingDisplay ?? "summarized",
        input.permissionMode ?? "default",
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
    if (patch.context !== undefined) add("context", patch.context === null ? null : JSON.stringify(patch.context));
    if (touch) add("updated_at", nowIso());
    if (sets.length > 0) {
      this.db.query(`UPDATE conversations SET ${sets.join(", ")} WHERE id = ?`).run(...values, id);
    }
    return this.requireConversation(id);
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
        `INSERT INTO bots (id, name, instructions, account, model, effort, permission_mode, share_memory, paused,
                           thread_id, folder, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        b.id,
        b.name,
        b.instructions,
        b.account,
        b.model,
        b.effort,
        b.permissionMode,
        b.shareMemory ? 1 : 0,
        b.paused ? 1 : 0,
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
    if (patch.instructions !== undefined) add("instructions", patch.instructions);
    if (patch.account !== undefined) add("account", patch.account);
    if (patch.model !== undefined) add("model", patch.model);
    if (patch.effort !== undefined) add("effort", patch.effort);
    if (patch.permissionMode !== undefined) add("permission_mode", patch.permissionMode);
    if (patch.shareMemory !== undefined) add("share_memory", patch.shareMemory ? 1 : 0);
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
      instructions: r.instructions,
      account: r.account as Account,
      model: r.model,
      effort: (r.effort as EffortLevel | null) ?? null,
      permissionMode: r.permission_mode as PermissionMode,
      shareMemory: r.share_memory === 1,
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
