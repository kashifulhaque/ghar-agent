import { query as sdkQuery } from "@anthropic-ai/claude-agent-sdk";
import type { Options, Query, SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { type Publisher, toProtocolConversation } from "../bus.ts";
import type { Config } from "../config.ts";
import type { ConversationInternals, Store } from "../db/store.ts";
import { UserError } from "../errors.ts";
import { log, logError } from "../log.ts";
import { UploadService } from "../uploads.ts";
import type {
  Account,
  Conversation,
  CommandOption,
  ConversationState,
  EffortLevel,
  ModelOption,
  ThinkingDisplay,
  UiEvent,
} from "../shared/protocol.ts";
import { type AccountManager, buildEnv, copyTranscript, turnCost } from "./accounts.ts";
import { APP_COMMANDS, toClaudeCommands } from "./commands.ts";
import { truncateInput } from "./limits.ts";
import { EFFORT_ORDER, FALLBACK_MODELS, buildModelOptions, clampEffort, findModel } from "./models.ts";
import { PermissionBroker } from "./permissions.ts";
import { AGENTS, ALLOWED_TOOLS, SYSTEM_PROMPT_APPEND, buildDisallowedTools } from "./prompts.ts";
import { realpathSync } from "node:fs";
import { homedir } from "node:os";

/** Every spelling of the home folder; on Bazzite /home links to /var/home. */
function homeSpellings(): string[] {
  const home = process.env.HOME ?? homedir();
  try {
    return [home, realpathSync(home)];
  } catch {
    return [home];
  }
}

export type QueryFn = (params: { prompt: AsyncIterable<SDKUserMessage>; options?: Options }) => Query;

export { UserError };

export const TOOL_RESULT_LIMIT = 20_000;
const DEFAULT_TITLE = "New chat";

/** An async iterable that the WebSocket handlers push user messages into. */
export class InputQueue implements AsyncIterable<SDKUserMessage> {
  private items: SDKUserMessage[] = [];
  private waiters: ((r: IteratorResult<SDKUserMessage>) => void)[] = [];
  private closed = false;

  push(message: SDKUserMessage): void {
    if (this.closed) return;
    const waiter = this.waiters.shift();
    if (waiter) waiter({ value: message, done: false });
    else this.items.push(message);
  }

  close(): void {
    this.closed = true;
    for (const w of this.waiters.splice(0)) w({ value: undefined, done: true });
  }

  [Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
    return {
      next: () => {
        const item = this.items.shift();
        if (item) return Promise.resolve({ value: item, done: false });
        if (this.closed) return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve) => this.waiters.push(resolve));
      },
      return: () => {
        this.close();
        return Promise.resolve({ value: undefined, done: true });
      },
    };
  }
}

interface Live {
  id: string;
  account: Account;
  q: Query;
  input: InputQueue;
  /** Turns the user sent that have no result yet. */
  pendingTurns: number;
  lastActive: number;
  idleTimer?: ReturnType<typeof setTimeout>;
  closing: boolean;
  quotaNoticed: boolean;
  infoLoaded: boolean;
  commands?: CommandOption[];
}

export function truncate(text: string, limit = TOOL_RESULT_LIMIT): { text: string; truncated: boolean } {
  return text.length > limit ? { text: text.slice(0, limit), truncated: true } : { text, truncated: false };
}

/** Turns a tool_result block's content into plain text. */
export function stringifyToolResult(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part === "object") {
          const p = part as Record<string, unknown>;
          if (p.type === "text" && typeof p.text === "string") return p.text;
          return `[${String(p.type ?? "unknown")} content]`;
        }
        return String(part);
      })
      .join("\n");
  }
  if (content === undefined || content === null) return "";
  return JSON.stringify(content);
}

function resetText(resetsAt?: number): string {
  return resetsAt ? ` Resets at ${new Date(resetsAt * 1000).toISOString().slice(11, 16)} UTC.` : "";
}

export interface SessionManagerDeps {
  cfg: Config;
  store: Store;
  accounts: AccountManager;
  bus: Publisher;
  queryFn?: QueryFn;
  broker?: PermissionBroker;
  uploads?: UploadService;
}

/** Owns one live SDK query per open conversation and maps SDK messages to UI events. */
export class SessionManager {
  readonly broker: PermissionBroker;
  readonly uploads: UploadService;
  private live = new Map<string, Live>();
  private modelCache = new Map<Account, ModelOption[]>();
  private commandCache = new Map<Account, CommandOption[]>();
  private cfg: Config;
  private store: Store;
  private accounts: AccountManager;
  private bus: Publisher;
  private queryFn: QueryFn;

  constructor(deps: SessionManagerDeps) {
    this.cfg = deps.cfg;
    this.store = deps.store;
    this.accounts = deps.accounts;
    this.bus = deps.bus;
    this.queryFn = deps.queryFn ?? (sdkQuery as QueryFn);
    this.uploads = deps.uploads ?? new UploadService(deps.cfg, deps.store);
    this.broker =
      deps.broker ??
      new PermissionBroker(
        deps.store,
        {
          emit: (id, event) => this.emit(id, event),
          setState: (id, state) => this.setState(id, state),
        },
        deps.cfg.approvalTimeoutMs,
      );
    this.store.isLive = (id) => this.live.has(id);
  }

  // ---- Lifecycle ----

  /** Resets states left over from a previous run and expires approvals that nobody can answer. */
  recover(): void {
    this.store.resetRunningStates();
    const expired = this.broker.expireLeftover();
    if (expired > 0) log(`Expired ${expired} approval(s) left from the previous run.`);
  }

  liveCount(): number {
    return this.live.size;
  }

  shutdown(): void {
    for (const id of [...this.live.keys()]) this.closeLive(id);
  }

  // ---- Conversations ----

  createConversation(input: {
    model?: string;
    account?: Account;
    effort?: EffortLevel | null;
    thinkingDisplay?: ThinkingDisplay;
  }): Conversation {
    const conv = this.store.createConversation({
      id: crypto.randomUUID(),
      title: DEFAULT_TITLE,
      account: input.account ?? this.cfg.defaultAccount,
      model: input.model ?? this.cfg.defaultModel,
      effort: input.effort ?? null,
      thinkingDisplay: input.thinkingDisplay,
    });
    const snapshot = toProtocolConversation(conv);
    this.bus.conversation(snapshot);
    return snapshot;
  }

  snapshot(id: string): Conversation | null {
    const conv = this.store.getConversation(id);
    return conv ? toProtocolConversation(conv) : null;
  }

  list(includeArchived: boolean): Conversation[] {
    return this.store.listConversations(includeArchived).map(toProtocolConversation);
  }

  patchConversation(id: string, patch: { title?: string; pinned?: boolean; archived?: boolean }): Conversation {
    if (!this.store.getConversation(id)) throw new UserError("That conversation doesn't exist.");
    this.store.updateConversation(id, patch, false);
    if (patch.archived) {
      const live = this.live.get(id);
      if (live && live.pendingTurns === 0) this.closeLive(id);
    }
    return this.publishConversation(id);
  }

  models(account: Account): ModelOption[] {
    return this.modelCache.get(account) ?? FALLBACK_MODELS;
  }

  /** App commands plus Claude Code's commands from the conversation's live query or the account's last list. */
  commands(conversationId?: string): CommandOption[] {
    const conv = conversationId ? this.store.getConversation(conversationId) : null;
    const claude =
      (conv && this.live.get(conv.id)?.commands) || (conv ? this.commandCache.get(conv.account) : undefined) || [];
    return [...APP_COMMANDS, ...claude];
  }

  // ---- Commands from the UI ----

  /** Sends a user message and starts the query when none is attached. */
  send(conversationId: string, text: string, attachmentIds: string[] = []): void {
    const conv = this.store.getConversation(conversationId);
    if (!conv) throw new UserError("That conversation doesn't exist.");
    if (text.trim() === "" && attachmentIds.length === 0) throw new UserError("The message is empty.");

    // Validate everything before any state changes, so a rejected send leaves no trace.
    const attachments = this.uploads.resolve(conversationId, attachmentIds);
    const content = this.uploads.buildContent(text, attachments);

    const live = this.ensureLive(conv);
    live.quotaNoticed = false;
    live.pendingTurns += 1;

    if (conv.title === DEFAULT_TITLE) {
      const source = text.trim() || attachments[0]?.name || DEFAULT_TITLE;
      this.store.updateConversation(conv.id, { title: source.replace(/\s+/g, " ").slice(0, 60) }, false);
    }
    this.emit(conv.id, {
      kind: "user_message",
      text,
      account: conv.account,
      model: conv.model,
      ...(attachments.length > 0 && { attachments }),
    });
    this.setState(conv.id, "running");
    live.input.push({ type: "user", message: { role: "user", content } as SDKUserMessage["message"], parent_tool_use_id: null });
    this.touch(live);
  }

  interrupt(conversationId: string): void {
    const live = this.live.get(conversationId);
    if (!live) return;
    live.q.interrupt().catch((err) => logError("Interrupt failed", err));
  }

  async setModel(conversationId: string, model: string): Promise<void> {
    const conv = this.store.getConversation(conversationId);
    if (!conv) throw new UserError("That conversation doesn't exist.");
    if (conv.model === model) return;
    this.store.updateConversation(conversationId, { model }, false);
    await this.reconcileEffort(conversationId);
    const live = this.live.get(conversationId);
    if (live) {
      try {
        await live.q.setModel(model);
      } catch (err) {
        logError("setModel failed", err);
        this.emit(conversationId, {
          kind: "notice",
          level: "warning",
          text: "The model change might not apply to the running session until it restarts.",
        });
      }
    }
    this.emit(conversationId, { kind: "model_changed", model });
    this.publishConversation(conversationId);
  }

  /** After a model change, moves a stored effort the new model can't run to the nearest supported level. */
  private async reconcileEffort(conversationId: string): Promise<void> {
    const conv = this.store.requireConversation(conversationId);
    if (conv.effort === null) return;
    const option = findModel(this.models(conv.account), conv.model);
    if (!option) return;
    const clamped = clampEffort(conv.effort, option.effortLevels);
    if (!clamped.clamped) return;
    if (clamped.level === null) {
      this.store.updateConversation(conversationId, { effort: null }, false);
      this.emit(conversationId, { kind: "effort_changed", effort: null });
      this.emit(conversationId, { kind: "notice", level: "info", text: `${option.label} has no effort control, so the effort reset to default.` });
    } else {
      await this.setEffort(conversationId, clamped.level);
    }
  }

  async setEffort(conversationId: string, requested: EffortLevel | null): Promise<void> {
    const conv = this.store.getConversation(conversationId);
    if (!conv) throw new UserError("That conversation doesn't exist.");
    let level = requested;
    if (level !== null) {
      const option = findModel(this.models(conv.account), conv.model);
      const supported = option ? option.effortLevels : [...EFFORT_ORDER];
      const clamped = clampEffort(level, supported);
      if (clamped.level === null) {
        this.emit(conversationId, {
          kind: "notice",
          level: "warning",
          text: `${option?.label ?? conv.model} has no effort control, so the effort stays unchanged.`,
        });
        return;
      }
      if (clamped.clamped) {
        this.emit(conversationId, {
          kind: "notice",
          level: "info",
          text: `${option?.label ?? conv.model} doesn't support ${level} effort. Using ${clamped.level} instead.`,
        });
      }
      level = clamped.level;
    }
    this.store.updateConversation(conversationId, { effort: level }, false);
    const live = this.live.get(conversationId);
    if (live) {
      try {
        // A null level resets to the model's default. The max level lasts only for this session.
        await live.q.applyFlagSettings({ effortLevel: level });
      } catch (err) {
        logError("applyFlagSettings failed", err);
        this.emit(conversationId, {
          kind: "notice",
          level: "warning",
          text: "The effort change might not apply to the running session until it restarts.",
        });
      }
    }
    this.emit(conversationId, { kind: "effort_changed", effort: level });
    this.publishConversation(conversationId);
  }

  async setThinkingDisplay(conversationId: string, display: ThinkingDisplay): Promise<void> {
    const conv = this.store.getConversation(conversationId);
    if (!conv) throw new UserError("That conversation doesn't exist.");
    this.store.updateConversation(conversationId, { thinkingDisplay: display }, false);
    const live = this.live.get(conversationId);
    if (live) {
      try {
        await live.q.setMaxThinkingTokens(null, display);
      } catch (err) {
        logError("setMaxThinkingTokens failed", err);
        this.emit(conversationId, {
          kind: "notice",
          level: "warning",
          text: "The thinking display might not apply to the running session until it restarts.",
        });
      }
    }
    this.emit(conversationId, { kind: "thinking_display_changed", display });
    this.publishConversation(conversationId);
  }

  switchAccount(conversationId: string, to: Account): void {
    const conv = this.store.getConversation(conversationId);
    if (!conv) throw new UserError("That conversation doesn't exist.");
    if (conv.account === to) return;
    const live = this.live.get(conversationId);
    if (live && live.pendingTurns > 0) {
      throw new UserError("Stop the running turn before you switch accounts.");
    }
    this.closeLive(conversationId);

    if (conv.sessionId) {
      const copied = copyTranscript(this.cfg, conv.account, to, conv.sessionId);
      if (!copied) {
        // Without a transcript the target account can't resume, so start a fresh session.
        this.store.updateConversation(conversationId, { sessionId: null, lastTotalCost: 0 }, false);
        this.emit(conversationId, {
          kind: "notice",
          level: "warning",
          text: "The session transcript wasn't found, so the next message starts a new session without earlier context.",
        });
      }
    }
    this.store.updateConversation(conversationId, { account: to }, false);
    this.emit(conversationId, { kind: "account_switched", from: conv.account, to });
    this.publishConversation(conversationId);
  }

  // ---- Query management ----

  buildOptions(conv: ConversationInternals): Options {
    return {
      env: buildEnv(conv.account, this.cfg),
      model: conv.model,
      cwd: this.cfg.workspaceDir,
      resume: conv.sessionId ?? undefined,
      settingSources: ["project"],
      includePartialMessages: true,
      effort: conv.effort ?? undefined,
      thinking: { type: "adaptive", display: conv.thinkingDisplay },
      permissionMode: "default",
      allowedTools: ALLOWED_TOOLS,
      disallowedTools: buildDisallowedTools({
        dataDir: this.cfg.dataDir,
        repoDir: this.cfg.repoDir,
        homes: homeSpellings(),
      }),
      canUseTool: this.broker.canUseTool(conv.id),
      agents: AGENTS,
      systemPrompt: { type: "preset", preset: "claude_code", append: SYSTEM_PROMPT_APPEND },
    };
  }

  private ensureLive(conv: ConversationInternals): Live {
    const existing = this.live.get(conv.id);
    if (existing) return existing;
    this.makeRoom();

    const input = new InputQueue();
    const q = this.queryFn({ prompt: input, options: this.buildOptions(conv) });
    const live: Live = {
      id: conv.id,
      account: conv.account,
      q,
      input,
      pendingTurns: 0,
      lastActive: Date.now(),
      closing: false,
      quotaNoticed: false,
      infoLoaded: false,
    };
    this.live.set(conv.id, live);
    void this.pump(live);
    return live;
  }

  /** Closes the least recently used idle query when the cap is reached. */
  private makeRoom(): void {
    if (this.live.size < this.cfg.maxLiveQueries) return;
    const idle = [...this.live.values()]
      .filter((l) => l.pendingTurns === 0)
      .sort((a, b) => a.lastActive - b.lastActive)[0];
    if (!idle) {
      throw new UserError(
        `All ${this.cfg.maxLiveQueries} live conversations are busy. Wait for one to finish, then try again.`,
      );
    }
    log("Closing the least recently used query to stay under the cap.", { conversationId: idle.id });
    this.closeLive(idle.id);
  }

  closeLive(conversationId: string): void {
    const live = this.live.get(conversationId);
    if (!live) return;
    live.closing = true;
    if (live.idleTimer) clearTimeout(live.idleTimer);
    this.live.delete(conversationId);
    this.broker.cancelConversation(conversationId);
    live.input.close();
    try {
      live.q.close();
    } catch (err) {
      logError("Closing the query failed", err);
    }
    if (this.store.getConversation(conversationId)) {
      this.setState(conversationId, "idle");
    }
  }

  private touch(live: Live): void {
    if (live.closing) return;
    live.lastActive = Date.now();
    if (live.idleTimer) clearTimeout(live.idleTimer);
    live.idleTimer = setTimeout(() => {
      if (this.live.get(live.id) !== live) return;
      if (live.pendingTurns === 0 && !this.hasPendingApproval(live.id)) {
        log("Closing an idle query.", { conversationId: live.id });
        this.closeLive(live.id);
      } else {
        this.touch(live);
      }
    }, this.cfg.idleCloseMs);
    live.idleTimer.unref?.();
  }

  private hasPendingApproval(conversationId: string): boolean {
    return this.broker.pendingApprovals().some((a) => a.conversationId === conversationId);
  }

  private async pump(live: Live): Promise<void> {
    try {
      for await (const message of live.q) {
        try {
          this.handle(live, message);
        } catch (err) {
          logError("Handling an SDK message failed", err);
        }
      }
      if (!live.closing) this.onUnexpectedEnd(live, undefined);
    } catch (err) {
      if (!live.closing) this.onUnexpectedEnd(live, err);
    }
  }

  private onUnexpectedEnd(live: Live, err: unknown): void {
    const detail = err instanceof Error ? err.message : err ? String(err) : "The process exited.";
    logError("Query ended unexpectedly", err ?? "exit");
    const wasBusy = live.pendingTurns > 0;
    this.closeLive(live.id);
    this.emit(live.id, { kind: "notice", level: "error", text: `Claude Code stopped unexpectedly. ${detail}` });
    if (wasBusy) this.setState(live.id, "error");
  }

  // ---- SDK message mapping ----

  private handle(live: Live, m: SDKMessage): void {
    // A closed query can still deliver buffered messages. They must not touch a newer query.
    if (live.closing) return;
    this.touch(live);
    switch (m.type) {
      case "system":
        if (m.subtype === "init") this.onInit(live, m.session_id);
        return;
      case "stream_event": {
        const ev = m.event;
        if (m.parent_tool_use_id === null && ev.type === "content_block_delta") {
          if (ev.delta.type === "text_delta") this.bus.delta(live.id, ev.delta.text, "text");
          else if (ev.delta.type === "thinking_delta") this.bus.delta(live.id, ev.delta.thinking, "thinking");
        }
        return;
      }
      case "assistant":
        this.onAssistant(live, m);
        return;
      case "user":
        this.onUser(live, m);
        return;
      case "rate_limit_event":
        this.onRateLimit(live, m.rate_limit_info);
        return;
      case "result":
        this.onResult(live, m);
        return;
      default:
        return;
    }
  }

  private onInit(live: Live, sessionId: string): void {
    const conv = this.store.getConversation(live.id);
    if (conv && sessionId && conv.sessionId !== sessionId) {
      this.store.updateConversation(live.id, { sessionId }, false);
    }
    if (live.infoLoaded) return;
    live.infoLoaded = true;
    void this.loadAccountInfo(live);
  }

  private async loadAccountInfo(live: Live): Promise<void> {
    try {
      this.modelCache.set(live.account, buildModelOptions(await live.q.supportedModels()));
    } catch {
      // The fallback list stays in use.
    }
    try {
      const info = await live.q.accountInfo();
      if (info.subscriptionType) this.accounts.setPlan(live.account, info.subscriptionType);
    } catch {
      // The plan label stays empty.
    }
    try {
      const commands = toClaudeCommands(await live.q.supportedCommands());
      live.commands = commands;
      this.commandCache.set(live.account, commands);
    } catch {
      // The app commands still work.
    }
  }

  private onAssistant(live: Live, m: Extract<SDKMessage, { type: "assistant" }>): void {
    const parent = m.parent_tool_use_id ?? undefined;
    let text = "";
    const flush = () => {
      if (text.trim() !== "") {
        this.emit(live.id, { kind: "assistant_text", messageId: m.uuid, text, parentToolUseId: parent });
      }
      text = "";
    };
    for (const block of m.message.content) {
      if (block.type === "text") {
        text += (text ? "\n\n" : "") + block.text;
      } else if (block.type === "thinking") {
        flush();
        if (block.thinking && block.thinking.trim() !== "") {
          this.emit(live.id, { kind: "thinking", messageId: m.uuid, text: block.thinking, parentToolUseId: parent });
        }
      } else if (block.type === "tool_use") {
        flush();
        const input = truncateInput((block.input ?? {}) as Record<string, unknown>);
        this.store.audit(live.id, block.name, input, "tool_call");
        this.emit(live.id, {
          kind: "tool_use",
          toolUseId: block.id,
          name: block.name,
          input,
          parentToolUseId: parent,
        });
      }
    }
    flush();

    if (m.error === "rate_limit") {
      this.onQuotaReached(live);
    } else if (m.error === "authentication_failed") {
      const command = live.account === "personal" ? "claude-personal" : "claude";
      this.emit(live.id, {
        kind: "notice",
        level: "error",
        text: `The ${live.account} account needs a new login. Connect to the server by SSH, run ${command}, and enter /login.`,
      });
    } else if (m.error) {
      this.emit(live.id, { kind: "notice", level: "error", text: `Claude returned an error: ${m.error}.` });
    }
  }

  private onUser(live: Live, m: Extract<SDKMessage, { type: "user" }>): void {
    const content = m.message.content;
    if (!Array.isArray(content)) return;
    for (const block of content) {
      if (typeof block !== "object" || block === null || block.type !== "tool_result") continue;
      const { text, truncated } = truncate(stringifyToolResult(block.content));
      this.emit(live.id, {
        kind: "tool_result",
        toolUseId: block.tool_use_id,
        isError: block.is_error === true,
        content: text,
        truncated,
      });
    }
  }

  private onRateLimit(live: Live, info: unknown): void {
    const update = this.accounts.applyRateLimit(live.account, info);
    if (update?.status === "rejected") this.onQuotaReached(live, update.resetsAt);
  }

  private onQuotaReached(live: Live, resetsAt?: number): void {
    this.accounts.markRejected(live.account, resetsAt);
    if (live.quotaNoticed) return;
    live.quotaNoticed = true;
    const other: Account = live.account === "personal" ? "work" : "personal";
    const reset = resetsAt ?? this.accounts.state(live.account).resetsAt;
    this.emit(live.id, {
      kind: "notice",
      level: "error",
      text: `${this.accounts.state(live.account).label} quota reached.${resetText(reset)} Switch to the ${other} account to continue.`,
    });
  }

  private onResult(live: Live, m: Extract<SDKMessage, { type: "result" }>): void {
    const conv = this.store.requireConversation(live.id);
    const costUsd = turnCost(conv.lastTotalCost, m.total_cost_usd);
    this.store.updateConversation(
      live.id,
      { lastTotalCost: m.total_cost_usd, costUsd: conv.costUsd + costUsd },
      false,
    );
    const usage = (m.usage ?? {}) as { input_tokens?: number; output_tokens?: number };
    this.store.recordUsage({
      conversationId: live.id,
      account: live.account,
      model: conv.model,
      inputTokens: usage.input_tokens ?? 0,
      outputTokens: usage.output_tokens ?? 0,
      costUsd,
    });
    if (m.credential_expires_at) this.accounts.setCredentialExpiry(live.account, m.credential_expires_at);

    const errors =
      "errors" in m && Array.isArray(m.errors) && m.errors.length > 0
        ? m.errors
        : m.is_error && "result" in m && typeof m.result === "string" && m.result
          ? [m.result]
          : undefined;
    this.emit(live.id, {
      kind: "turn_result",
      ok: m.subtype === "success" && !m.is_error,
      subtype: m.subtype,
      costUsd,
      durationMs: m.duration_ms,
      numTurns: m.num_turns,
      errors,
    });
    if (("api_error_status" in m ? m.api_error_status : undefined) === 429) this.onQuotaReached(live);

    const queued = "queued_turn_count" in m ? m.queued_turn_count : undefined;
    live.pendingTurns = typeof queued === "number" ? queued : Math.max(0, live.pendingTurns - 1);
    if (live.pendingTurns === 0) this.setState(live.id, "idle");
  }

  // ---- Events and state ----

  /** Appends the event to the log and publishes it. */
  emit(conversationId: string, event: UiEvent): void {
    const stored = this.store.appendEvent(conversationId, event);
    if (event.kind === "user_message" || event.kind === "turn_result") {
      this.store.updateConversation(conversationId, {});
    }
    this.bus.event(conversationId, stored);
    const quiet = event.kind === "assistant_text" || event.kind === "tool_use" || event.kind === "tool_result";
    if (!quiet) this.publishConversation(conversationId);
  }

  setState(conversationId: string, state: ConversationState): void {
    if (this.store.getConversation(conversationId)?.state === state) return;
    this.store.updateConversation(conversationId, { state }, false);
    this.publishConversation(conversationId);
  }

  private publishConversation(conversationId: string): Conversation {
    const snapshot = toProtocolConversation(this.store.requireConversation(conversationId));
    this.bus.conversation(snapshot);
    return snapshot;
  }
}
