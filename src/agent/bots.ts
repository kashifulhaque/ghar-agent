import { createSdkMcpServer, tool } from "@anthropic-ai/claude-agent-sdk";
import type { McpServerConfig } from "@anthropic-ai/claude-agent-sdk";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { Publisher } from "../bus.ts";
import type { Config } from "../config.ts";
import type { ConversationInternals, Store } from "../db/store.ts";
import { CONNECTOR_IDS } from "../connectors/registry.ts";
import { UserError } from "../errors.ts";
import { resolveFolder, tryResolveFolder } from "../folders.ts";
import { log, logError } from "../log.ts";
import type {
  Bot,
  BotInput,
  BotReport,
  BotSummary,
  Conversation,
  Routine,
  RoutineInput,
  Schedule,
} from "../shared/protocol.ts";
import type { AccountManager } from "./accounts.ts";
import { handlerRequestInfo } from "./permissions.ts";
import { describeSchedule, nextRun, scheduleError } from "./schedule.ts";
import type { BotRuntime, SessionManager } from "./session.ts";

/** The most of one memory file that goes into a bot's prompt. The bot can still read the rest. */
export const MEMORY_PROMPT_LIMIT = 16_000;
const REPORTS_IN_PROMPT = 8;
const SUMMARY_REPORTS = 5;
export const BOT_TOOL_PREFIX = "mcp__bot__";

const asDirRule = (path: string) => (path.startsWith("/") ? `/${path}` : path);

function slugify(name: string): string {
  const s = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return s || "bot";
}

function readCapped(path: string, limit = MEMORY_PROMPT_LIMIT): string | null {
  try {
    const text = readFileSync(path, "utf8");
    if (text.length <= limit) return text;
    return `${text.slice(0, limit)}\n\n[Cut at ${limit} characters. Read the file for the rest, and shorten it.]`;
  } catch {
    return null;
  }
}

const text = (t: string) => ({ content: [{ type: "text" as const, text: t }] });

/** Turns the flat fields the model fills in into a schedule. */
export function scheduleFromToolArgs(a: {
  every_minutes?: number;
  daily_at?: string;
  days?: number[];
  once_at?: string;
}): Schedule {
  const set = [a.every_minutes !== undefined, a.daily_at !== undefined, a.once_at !== undefined].filter(Boolean).length;
  if (set !== 1) throw new UserError("Give exactly one of every_minutes, daily_at, or once_at.");
  if (a.every_minutes !== undefined) return { kind: "interval", minutes: a.every_minutes };
  if (a.daily_at !== undefined) return { kind: "daily", time: a.daily_at, ...(a.days && { days: a.days }) };
  return { kind: "once", at: a.once_at! };
}

function checkConnectors(ids: string[] | undefined): void {
  const bad = ids?.find((id) => !(CONNECTOR_IDS as string[]).includes(id));
  if (bad) throw new UserError(`"${bad}" isn't a connector.`);
}

export interface BotManagerDeps {
  cfg: Config;
  store: Store;
  sessions: SessionManager;
  accounts: AccountManager;
  bus: Publisher;
  now?: () => Date;
}

/**
 * Persistent named agents. Each bot has a main thread you talk to, a folder with a MEMORY.md it
 * keeps, and routines that start short run conversations on a schedule. Runs stay separate so the
 * main thread doesn't fill up; a run reaches the thread only through the bot's notify tool.
 */
export class BotManager implements BotRuntime {
  private cfg: Config;
  private store: Store;
  private sessions: SessionManager;
  private accounts: AccountManager;
  private bus: Publisher;
  private now: () => Date;
  private timer?: ReturnType<typeof setInterval>;
  private firstTick?: ReturnType<typeof setTimeout>;
  private publishTimer?: ReturnType<typeof setTimeout>;

  constructor(deps: BotManagerDeps) {
    this.cfg = deps.cfg;
    this.store = deps.store;
    this.sessions = deps.sessions;
    this.accounts = deps.accounts;
    this.bus = deps.bus;
    this.now = deps.now ?? (() => new Date());
    this.sessions.botRuntime = this;
  }

  get botsDir(): string {
    return join(this.cfg.workspaceDir, "bots");
  }

  get sharedDir(): string {
    return join(this.botsDir, "shared");
  }

  // ---- Scheduler ----

  start(): void {
    this.stop();
    this.timer = setInterval(() => this.tick(), this.cfg.schedulerTickMs);
    this.timer.unref?.();
    // Routines that came due while the server was down run once, on the first tick.
    this.firstTick = setTimeout(() => this.tick(), 2_000);
    this.firstTick.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    if (this.firstTick) clearTimeout(this.firstTick);
    this.timer = undefined;
    this.firstTick = undefined;
  }

  /** Starts every due routine there is room for. The rest wait for a later tick. */
  tick(): void {
    const now = this.now();
    for (const r of this.store.listDueRoutines(now.toISOString())) {
      if (!this.sessions.hasRoom()) {
        log("All live slots are busy; due routines wait for the next tick.");
        return;
      }
      try {
        this.runRoutine(r.id, "schedule");
      } catch (err) {
        logError("Starting a routine failed", err);
      }
    }
  }

  /** Starts one run of a routine. Returns the run conversation, or null when the run was skipped. */
  runRoutine(routineId: string, trigger: "schedule" | "user"): string | null {
    const r = this.store.getRoutine(routineId);
    if (!r) throw new UserError("That routine doesn't exist.");
    const bot = this.requireBot(r.botId);
    const now = this.now();
    const next = trigger === "schedule" ? (r.schedule.kind === "once" ? null : nextRun(r.schedule, now, this.cfg.timeZone)) : r.nextRunAt ? new Date(r.nextRunAt) : null;
    const schedulePatch = {
      nextRunAt: next ? next.toISOString() : null,
      ...(trigger === "schedule" && r.schedule.kind === "once" && { enabled: false }),
    };

    const skip = (why: string) => {
      this.store.updateRoutine(r.id, { ...schedulePatch, lastRunAt: now.toISOString(), lastStatus: "skipped" });
      log(`Skipped routine "${r.name}": ${why}`);
      this.publishSoon();
      return null;
    };
    const prev = r.lastRunConversationId ? this.store.getConversation(r.lastRunConversationId) : null;
    if (prev && (prev.state === "running" || prev.state === "waiting_approval")) {
      if (trigger === "user") throw new UserError("The previous run of this routine is still going.");
      return skip("the previous run is still going");
    }
    const acct = this.accounts.state(bot.account);
    if (acct.status === "rejected" && (!acct.resetsAt || acct.resetsAt * 1000 > now.getTime())) {
      if (trigger === "user") throw new UserError(`The ${acct.label} quota is used up. Try again after it resets.`);
      return skip("the account quota is used up");
    }
    if (!this.sessions.hasRoom()) {
      if (trigger === "user") throw new UserError("All live conversations are busy. Try again when one finishes.");
      return null; // Stays due; the next tick tries again.
    }

    const when = this.localTime(now);
    const conv = this.sessions.createConversation({
      kind: "run",
      botId: bot.id,
      title: `${r.name} · ${when}`,
      account: bot.account,
      model: bot.model,
      effort: bot.effort,
      permissionMode: bot.permissionMode,
      // A folder that was deleted since the last change falls back to the workspace instead of blocking the routine.
      cwd: tryResolveFolder(this.cfg, bot.cwd) ?? this.cfg.workspaceDir,
    });
    this.store.updateRoutine(r.id, {
      ...schedulePatch,
      lastRunAt: now.toISOString(),
      lastRunConversationId: conv.id,
      lastStatus: null,
    });
    this.sessions.emit(bot.threadId, { kind: "routine_started", routineId: r.id, name: r.name, runConversationId: conv.id });
    const how = trigger === "schedule" ? "scheduled run" : "run started by the user";
    this.sessions.send(
      conv.id,
      `Routine "${r.name}" (${how}, ${when}).\n\n${r.prompt}\n\n` +
        "When you finish, update your MEMORY.md if you learned something worth keeping, " +
        "and call notify if the user should hear about the result.",
    );
    this.publishSoon();
    return conv.id;
  }

  private localTime(d: Date): string {
    return new Intl.DateTimeFormat("en-GB", {
      timeZone: this.cfg.timeZone,
      day: "numeric",
      month: "short",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).format(d);
  }

  // ---- Bots ----

  requireBot(id: string): Bot {
    const bot = this.store.getBot(id);
    if (!bot) throw new UserError("That bot doesn't exist.");
    return bot;
  }

  create(input: BotInput): BotSummary {
    checkConnectors(input.connectors);
    // A bot works in the workspace unless told otherwise. That keeps the standing instructions loading natively.
    const cwd = input.cwd !== undefined ? resolveFolder(this.cfg, input.cwd) : this.cfg.workspaceDir;
    const id = crypto.randomUUID();
    const folder = join(this.botsDir, `${slugify(input.name)}-${id.slice(0, 6)}`);
    mkdirSync(folder, { recursive: true });
    const memory = join(folder, "MEMORY.md");
    if (!existsSync(memory)) {
      writeFileSync(
        memory,
        `# ${input.name}: memory\n\nDurable notes for this bot: facts, preferences, and the state of ongoing work.\n` +
          "Keep it short. Rewrite stale entries instead of adding new ones.\n",
      );
    }
    if (input.shareMemory) this.ensureShared();
    const account = input.account ?? this.cfg.defaultAccount;
    const model = input.model ?? this.cfg.defaultModel;
    const permissionMode = input.permissionMode ?? "auto";
    const thread = this.sessions.createConversation({
      kind: "bot",
      botId: id,
      title: input.name,
      account,
      model,
      effort: input.effort ?? null,
      permissionMode,
      cwd,
    });
    const now = new Date().toISOString();
    this.store.insertBot({
      id,
      name: input.name,
      avatar: input.avatar ?? crypto.randomUUID().slice(0, 8),
      instructions: input.instructions,
      account,
      model,
      effort: input.effort ?? null,
      permissionMode,
      cwd,
      shareMemory: input.shareMemory ?? false,
      connectors: [...new Set(input.connectors ?? [])],
      mcpServers: [...new Set(input.mcpServers ?? [])],
      paused: false,
      threadId: thread.id,
      folder,
      createdAt: now,
      updatedAt: now,
    });
    this.publish();
    return this.summary(this.requireBot(id));
  }

  async update(id: string, patch: Partial<BotInput> & { paused?: boolean }): Promise<BotSummary> {
    const before = this.requireBot(id);
    checkConnectors(patch.connectors);
    // Check the folder and the thread before anything is saved, so a refused change leaves the bot as it was.
    const cwd = patch.cwd !== undefined ? resolveFolder(this.cfg, patch.cwd) : undefined;
    const cwdChanged = cwd !== undefined && cwd !== before.cwd;
    if (cwdChanged && this.sessions.isBusy(before.threadId)) {
      throw new UserError("Stop the bot's running turn before you change its working folder.");
    }
    const bot = this.store.updateBot(id, {
      ...patch,
      ...(cwd !== undefined && { cwd }),
      ...(patch.connectors && { connectors: [...new Set(patch.connectors)] }),
      ...(patch.mcpServers && { mcpServers: [...new Set(patch.mcpServers)] }),
    })!;
    if (patch.shareMemory) this.ensureShared();
    // The thread follows the bot's settings. Its header can still change them for the thread alone.
    const threadId = bot.threadId;
    if (patch.name !== undefined && patch.name !== before.name) {
      this.store.updateConversation(threadId, { title: patch.name }, false);
      this.sessions.publishConversation(threadId);
    }
    const tryApply = async (what: string, fn: () => unknown) => {
      try {
        await fn();
      } catch (err) {
        if (!(err instanceof UserError)) logError(`Applying the bot's ${what} to its thread failed`, err);
      }
    };
    if (patch.account && patch.account !== before.account) await tryApply("account", () => this.sessions.switchAccount(threadId, patch.account!));
    if (patch.model && patch.model !== before.model) await tryApply("model", () => this.sessions.setModel(threadId, patch.model!));
    if (patch.effort !== undefined && patch.effort !== before.effort) await tryApply("effort", () => this.sessions.setEffort(threadId, patch.effort ?? null));
    if (patch.permissionMode && patch.permissionMode !== before.permissionMode) {
      await tryApply("mode", () => this.sessions.setPermissionMode(threadId, patch.permissionMode!));
    }
    if (cwdChanged) {
      // The thread moves to the new folder with its transcript. Runs keep the folder they started in,
      // and new runs use the new one. Idle queries close so the next message reads the new folder.
      this.sessions.setCwd(threadId, cwd!);
      for (const c of this.store.listBotConversations(id, "run", 10_000)) {
        if (!this.sessions.isBusy(c.id)) this.sessions.closeLive(c.id);
      }
    }
    // Instructions, memory sharing, and the name live in the prompt, which a query reads at start.
    if (patch.instructions !== undefined || patch.shareMemory !== undefined || patch.name !== undefined) {
      if (!this.sessions.isBusy(threadId)) this.sessions.closeLive(threadId);
    }
    // Tools load at query start, so a changed tool list closes the bot's idle queries, runs included.
    const sameList = (a: string[], b: string[]) => a.length === b.length && a.every((x) => b.includes(x));
    if (
      (patch.connectors && !sameList(patch.connectors, before.connectors)) ||
      (patch.mcpServers && !sameList(patch.mcpServers, before.mcpServers))
    ) {
      for (const kind of ["bot", "run"] as const) {
        for (const c of this.store.listBotConversations(id, kind, 10_000)) {
          if (!this.sessions.isBusy(c.id)) this.sessions.closeLive(c.id);
        }
      }
    }
    this.publish();
    return this.summary(this.requireBot(id));
  }

  /** Archives the bot and its conversations, and turns off its routines. Its folder stays. */
  remove(id: string): void {
    const bot = this.requireBot(id);
    for (const r of this.store.listRoutines(id)) this.store.updateRoutine(r.id, { enabled: false, nextRunAt: null });
    for (const kind of ["bot", "run"] as const) {
      for (const c of this.store.listBotConversations(id, kind, 10_000)) {
        this.sessions.closeLive(c.id);
        this.store.updateConversation(c.id, { archived: true }, false);
      }
    }
    this.store.updateBot(bot.id, { archived: true, paused: true });
    this.publish();
  }

  resetThread(id: string): BotSummary {
    const bot = this.requireBot(id);
    this.sessions.resetSession(bot.threadId);
    return this.summary(bot);
  }

  runs(id: string): Conversation[] {
    this.requireBot(id);
    return this.store.listBotConversations(id, "run", 50).map((c) => this.sessions.snapshot(c.id)!);
  }

  memory(id: string): { bot: string; shared: string | null } {
    const bot = this.requireBot(id);
    return {
      bot: readCapped(join(bot.folder, "MEMORY.md"), 200_000) ?? "",
      shared: bot.shareMemory ? readCapped(join(this.sharedDir, "MEMORY.md"), 200_000) : null,
    };
  }

  private ensureShared(): void {
    mkdirSync(this.sharedDir, { recursive: true });
    const file = join(this.sharedDir, "MEMORY.md");
    if (!existsSync(file)) {
      writeFileSync(
        file,
        "# Shared memory\n\nNotes every bot with memory sharing on can read and change: facts about the user, " +
          "their machines, and work that spans bots. Keep it short.\n",
      );
    }
  }

  // ---- Routines ----

  addRoutine(botId: string, input: RoutineInput, createdBy: "user" | "bot" = "user"): Routine {
    this.requireBot(botId);
    const now = this.now();
    const err = scheduleError(input.schedule, now);
    if (err) throw new UserError(err);
    const next = nextRun(input.schedule, now, this.cfg.timeZone);
    const routine: Routine = {
      id: crypto.randomUUID(),
      botId,
      name: input.name,
      prompt: input.prompt,
      schedule: input.schedule,
      enabled: true,
      createdBy,
      nextRunAt: next ? next.toISOString() : null,
      lastRunAt: null,
      lastRunConversationId: null,
      lastStatus: null,
      createdAt: now.toISOString(),
    };
    this.store.insertRoutine(routine);
    this.publish();
    return routine;
  }

  updateRoutine(id: string, patch: Partial<RoutineInput> & { enabled?: boolean }): Routine {
    const r = this.store.getRoutine(id);
    if (!r) throw new UserError("That routine doesn't exist.");
    const schedule = patch.schedule ?? r.schedule;
    const enabled = patch.enabled ?? r.enabled;
    const now = this.now();
    if (patch.schedule) {
      const err = scheduleError(patch.schedule, now);
      if (err) throw new UserError(err);
    }
    let nextRunAt = r.nextRunAt;
    if (patch.schedule || (patch.enabled !== undefined && patch.enabled !== r.enabled)) {
      const next = enabled ? nextRun(schedule, now, this.cfg.timeZone) : null;
      nextRunAt = next ? next.toISOString() : null;
    }
    const updated = this.store.updateRoutine(id, { ...patch, nextRunAt })!;
    this.publish();
    return updated;
  }

  deleteRoutine(id: string): void {
    if (!this.store.deleteRoutine(id)) throw new UserError("That routine doesn't exist.");
    this.publish();
  }

  // ---- Reports ----

  report(botId: string, conversationId: string, input: { title: string; body: string; level: BotReport["level"] }): BotReport {
    const bot = this.requireBot(botId);
    const report: BotReport = {
      id: crypto.randomUUID(),
      botId,
      conversationId,
      title: input.title,
      body: input.body,
      level: input.level,
      createdAt: new Date().toISOString(),
    };
    this.store.insertReport(report);
    // Only the thread gets the event; the run already shows the notify call itself.
    this.sessions.emit(bot.threadId, { kind: "bot_report", report });
    this.publishSoon();
    return report;
  }

  // ---- Summaries ----

  summary(bot: Bot): BotSummary {
    const thread = this.store.getConversation(bot.threadId);
    return {
      ...bot,
      routines: this.store.listRoutines(bot.id),
      reports: this.store.listReports([bot.id], SUMMARY_REPORTS),
      activeRuns: this.store.countActiveRuns(bot.id),
      state: thread?.state ?? "idle",
    };
  }

  list(): BotSummary[] {
    return this.store.listBots().map((b) => this.summary(b));
  }

  publish(): void {
    if (this.publishTimer) clearTimeout(this.publishTimer);
    this.publishTimer = undefined;
    this.bus.bots(this.list());
  }

  private publishSoon(): void {
    if (this.publishTimer) return;
    this.publishTimer = setTimeout(() => this.publish(), 250);
    this.publishTimer.unref?.();
  }

  // ---- BotRuntime ----

  onConversationChanged(_conv: Conversation): void {
    this.publishSoon();
  }

  onTurnEnd(conv: ConversationInternals, ok: boolean): void {
    if (conv.kind !== "run" || !conv.botId) return;
    const routine = this.store.listRoutines(conv.botId).find((r) => r.lastRunConversationId === conv.id);
    if (routine && routine.lastStatus === null) this.store.updateRoutine(routine.id, { lastStatus: ok ? "ok" : "error" });
    // Free the live slot. A later message to the run resumes it.
    setTimeout(() => {
      if (!this.sessions.isBusy(conv.id)) this.sessions.closeLive(conv.id);
    }, 0);
    this.publishSoon();
  }

  optionsFor(conv: ConversationInternals) {
    if (!conv.botId) return null;
    const bot = this.store.getBot(conv.botId);
    if (!bot) return null;
    const allowedTools = [
      `${BOT_TOOL_PREFIX}notify`,
      `${BOT_TOOL_PREFIX}list_routines`,
      `${BOT_TOOL_PREFIX}set_routine_enabled`,
      // schedule_routine asks the user inside its handler, in every permission mode.
      `${BOT_TOOL_PREFIX}schedule_routine`,
      `Edit(${asDirRule(bot.folder)}/**)`,
      `Write(${asDirRule(bot.folder)}/**)`,
      ...(bot.shareMemory ? [`Edit(${asDirRule(this.sharedDir)}/**)`, `Write(${asDirRule(this.sharedDir)}/**)`] : []),
    ];
    return {
      append: this.buildPrompt(bot, conv),
      mcpServers: { bot: this.toolServer(bot, conv.id) } as Record<string, McpServerConfig>,
      allowedTools,
    };
  }

  buildPrompt(bot: Bot, conv: Pick<ConversationInternals, "kind">): string {
    const memoryPath = join(bot.folder, "MEMORY.md");
    const parts: string[] = [
      `# You are "${bot.name}", one of the user's bots`,
      bot.instructions.trim(),
      "## How you work",
      [
        `- Your folder is ${bot.folder}. Keep your own notes and files there.`,
        bot.cwd === bot.folder
          ? "- Your working folder is the same folder."
          : `- Your working folder is ${bot.cwd}. Commands run there, and your project files are there.`,
        `- Your memory is ${memoryPath}. It is loaded into every session of yours, so keep durable facts, ` +
          "preferences, and the state of ongoing work there. Keep it under about 150 lines: rewrite stale entries " +
          "instead of adding new ones.",
        conv.kind === "run"
          ? "- This session is one routine run. The user isn't watching it. Your main thread with the user is " +
            "separate and only sees what you send with notify."
          : "- This session is your main thread with the user. Routine runs happen in separate sessions and " +
            "reach you here only as reports.",
        "- Call notify when the user should hear something: a finished result, a finding, or a question. Send " +
          'one notify per run at most, unless something urgent comes up. Use level "action" when you need an ' +
          "answer. Skip it when a routine found nothing worth reporting, unless the routine asks for a report.",
        "- To do something on a schedule, call schedule_routine. The user approves each one.",
        `- Times use the ${this.cfg.timeZone} time zone. It is now ${this.localTime(this.now())}.`,
      ].join("\n"),
    ];
    const memory = readCapped(memoryPath);
    parts.push(`## Your memory (${memoryPath})`, memory?.trim() || "(empty)");
    const reportBots = [bot.id];
    if (bot.shareMemory) {
      const sharedPath = join(this.sharedDir, "MEMORY.md");
      parts.push(
        `## Shared memory (${sharedPath})`,
        "Bots with memory sharing on read and change this file.",
        readCapped(sharedPath)?.trim() || "(empty)",
      );
      for (const other of this.store.listBots()) if (other.id !== bot.id && other.shareMemory) reportBots.push(other.id);
    }
    const names = new Map(this.store.listBots().map((b) => [b.id, b.name]));
    const reports = this.store.listReports(reportBots, REPORTS_IN_PROMPT);
    if (reports.length > 0) {
      parts.push(
        reportBots.length > 1 ? "## Recent reports (yours and other sharing bots')" : "## Your recent reports",
        reports
          .map((r) => {
            const first = r.body.split("\n").find((l) => l.trim()) ?? "";
            const who = r.botId === bot.id ? "" : ` (${names.get(r.botId) ?? "another bot"})`;
            return `- ${this.localTime(new Date(r.createdAt))}${who}: ${r.title}${first ? ` - ${first.slice(0, 200)}` : ""}`;
          })
          .join("\n"),
      );
    }
    return parts.join("\n\n");
  }

  /** The in-process tools a bot gets. One server per query, bound to its conversation. */
  private toolServer(bot: Bot, conversationId: string) {
    const botId = bot.id;
    return createSdkMcpServer({
      name: "bot",
      version: "1.0.0",
      tools: [
        tool(
          "notify",
          "Send the user a short report. It appears in your main thread and as a phone notification.",
          {
            title: z.string().min(1).max(120).describe("One line, for example 'Disk on bazzite is 91% full'"),
            body: z.string().max(8000).describe("Markdown details. Keep it short."),
            level: z.enum(["info", "success", "warning", "action"]).optional().describe('"action" when you need an answer'),
          },
          async (a) => {
            this.report(botId, conversationId, { title: a.title, body: a.body, level: a.level ?? "info" });
            return text("Sent.");
          },
        ),
        tool("list_routines", "List your routines with their schedules and last results.", {}, async () => {
          const list = this.store.listRoutines(botId);
          if (list.length === 0) return text("You have no routines.");
          return text(
            list
              .map(
                (r) =>
                  `- ${r.id}: "${r.name}", ${describeSchedule(r.schedule)}, ${r.enabled ? "on" : "off"}` +
                  `${r.nextRunAt ? `, next ${this.localTime(new Date(r.nextRunAt))}` : ""}` +
                  `${r.lastStatus ? `, last ${r.lastStatus}` : ""}\n  Prompt: ${r.prompt.slice(0, 300)}`,
              )
              .join("\n"),
          );
        }),
        tool(
          "set_routine_enabled",
          "Turn one of your routines on or off.",
          { id: z.string().min(1).max(100), enabled: z.boolean() },
          async (a) => {
            const r = this.store.getRoutine(a.id);
            if (!r || r.botId !== botId) return { ...text("You have no routine with that ID."), isError: true };
            this.updateRoutine(a.id, { enabled: a.enabled });
            return text(a.enabled ? "Turned on." : "Turned off.");
          },
        ),
        tool(
          "schedule_routine",
          `Create a routine: a prompt you run on a schedule, each run in a fresh session. Give exactly one of every_minutes (at least 15), daily_at, or once_at. The user approves it first.`,
          {
            name: z.string().min(1).max(80),
            prompt: z.string().min(1).max(4000).describe("What to do on each run, written as instructions to yourself"),
            every_minutes: z.number().int().optional(),
            daily_at: z.string().optional().describe(`Local time "HH:MM" in ${this.cfg.timeZone}`),
            days: z.array(z.number().int().min(0).max(6)).optional().describe("With daily_at: 0 = Sunday ... 6 = Saturday"),
            once_at: z.string().optional().describe("ISO 8601 date and time"),
          },
          async (a, extra) => {
            let schedule: Schedule;
            try {
              schedule = scheduleFromToolArgs(a);
              const err = scheduleError(schedule, this.now());
              if (err) throw new UserError(err);
            } catch (err) {
              return { ...text(err instanceof Error ? err.message : String(err)), isError: true };
            }
            const decision = await this.sessions.broker.request(conversationId, `${BOT_TOOL_PREFIX}schedule_routine`, {
              name: a.name,
              when: describeSchedule(schedule),
              prompt: a.prompt,
              schedule,
            }, handlerRequestInfo(extra));
            if (decision.behavior !== "allow") {
              return { ...text(decision.message || "The user didn't approve the routine."), isError: true };
            }
            try {
              const r = this.addRoutine(botId, { name: a.name, prompt: a.prompt, schedule }, "bot");
              return text(`Created routine ${r.id}. Next run: ${r.nextRunAt ? this.localTime(new Date(r.nextRunAt)) : "none"}.`);
            } catch (err) {
              return { ...text(err instanceof Error ? err.message : String(err)), isError: true };
            }
          },
        ),
      ],
    });
  }
}
