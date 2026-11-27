import { describe, expect, test } from "bun:test";
import type { Options, Query, SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Publisher } from "../bus.ts";
import { loadConfig } from "../config.ts";
import { openDb } from "../db/index.ts";
import { Store } from "../db/store.ts";
import { PushService } from "../push.ts";
import type { BotSummary, StoredEvent } from "../shared/protocol.ts";
import { AccountManager, transcriptPath } from "./accounts.ts";
import { BotManager, scheduleFromToolArgs } from "./bots.ts";
import { type QueryFn, SessionManager } from "./session.ts";

const base = { uuid: "00000000-0000-0000-0000-000000000000" as const, session_id: "sess-b" };
const init = { ...base, type: "system", subtype: "init", permissionMode: "auto" } as unknown as SDKMessage;
const result = (ok = true) =>
  ({
    ...base,
    type: "result",
    subtype: ok ? "success" : "error_during_execution",
    is_error: !ok,
    duration_ms: 1,
    duration_api_ms: 1,
    num_turns: 1,
    result: "ok",
    total_cost_usd: 0,
    usage: {},
  }) as unknown as SDKMessage;

function setup(now = new Date("2026-11-26T06:00:00Z")) {
  const dir = () => realpathSync(mkdtempSync(join(tmpdir(), "cb-bots-")));
  const cfg = { ...loadConfig({ DATA_DIR: dir(), WORKSPACE_DIR: dir(), HOME: dir(), BOT_TIME_ZONE: "Asia/Kolkata" }) };
  const store = new Store(openDb(":memory:"));
  const events: { id: string; e: StoredEvent }[] = [];
  const botLists: BotSummary[][] = [];
  const bus: Publisher = {
    event: (id, e) => events.push({ id, e }),
    delta: () => {},
    conversation: () => {},
    accounts: () => {},
    bots: (b) => botLists.push(b),
    error: () => {},
  };
  const options: Options[] = [];
  const prompts: string[] = [];
  const queryFn: QueryFn = ({ prompt, options: o }) => {
    options.push(o ?? {});
    let closed = false;
    async function* gen(): AsyncGenerator<SDKMessage, void> {
      for await (const m of prompt as AsyncIterable<SDKUserMessage>) {
        const c = m.message.content;
        prompts.push(typeof c === "string" ? c : JSON.stringify(c));
        yield init;
        yield result(true);
        if (closed) return;
      }
    }
    const q = gen() as unknown as Query & Record<string, unknown>;
    q.close = () => {
      closed = true;
      void q.return?.(undefined);
    };
    (q as Record<string, unknown>).getContextUsage = async () => {
      throw new Error("not in this fake");
    };
    q.supportedModels = async () => [];
    q.supportedCommands = async () => [];
    q.accountInfo = async () => ({});
    return q;
  };
  const accounts = new AccountManager(store, cfg, () => {});
  const sessions = new SessionManager({ cfg, store, accounts, bus, queryFn });
  let clock = now;
  const bots = new BotManager({ cfg, store, sessions, accounts, bus, now: () => clock });
  return { cfg, store, sessions, bots, events, botLists, options, prompts, setNow: (d: Date) => (clock = d) };
}

const until = async (cond: () => boolean, ms = 1000) => {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error("Timed out waiting for the condition.");
    await Bun.sleep(2);
  }
};

describe("BotManager", () => {
  test("creating a bot makes its folder, memory file, and thread", () => {
    const t = setup();
    const bot = t.bots.create({ name: "Disk Watcher", instructions: "Watch the disks." });
    expect(bot.folder).toContain("/bots/disk-watcher-");
    expect(existsSync(join(bot.folder, "MEMORY.md"))).toBe(true);
    expect(bot.permissionMode).toBe("auto");
    const thread = t.store.getConversation(bot.threadId)!;
    expect(thread).toMatchObject({ kind: "bot", botId: bot.id, title: "Disk Watcher", permissionMode: "auto" });
    // Bot threads stay out of the chat list.
    expect(t.store.listConversations(false).map((c) => c.id)).not.toContain(bot.threadId);
    expect(t.botLists.at(-1)!.map((b) => b.id)).toEqual([bot.id]);
  });


  test("a bot query gets its prompt, memory, tools, and folder rules", async () => {
    const t = setup();
    const bot = t.bots.create({ name: "Helper", instructions: "Be helpful.", shareMemory: true });
    writeFileSync(join(bot.folder, "MEMORY.md"), "- The user likes short answers.\n");
    t.sessions.send(bot.threadId, "hello");
    await until(() => t.options.length === 1);
    const o = t.options[0]!;
    const append = (o.systemPrompt as { append: string }).append;
    expect(append).toContain('You are "Helper"');
    expect(append).toContain("Be helpful.");
    expect(append).toContain("The user likes short answers.");
    expect(append).toContain("## Shared memory");
    expect(append).toContain("main thread with the user");
    expect(Object.keys(o.mcpServers ?? {})).toEqual(["bot"]);
    expect(o.allowedTools).toContain("mcp__bot__notify");
    expect(o.allowedTools).toContain(`Edit(/${bot.folder}/**)`);
    expect(o.allowedTools).toContain(`Write(/${t.bots.sharedDir}/**)`);
    expect(o.permissionMode).toBe("auto");
    t.sessions.shutdown();
  });

  test("a plain chat gets no bot tools", async () => {
    const t = setup();
    const chat = t.sessions.createConversation({});
    t.sessions.send(chat.id, "hi");
    await until(() => t.options.length === 1);
    expect(t.options[0]!.mcpServers).toBeUndefined();
    expect(t.options[0]!.allowedTools).not.toContain("mcp__bot__notify");
    t.sessions.shutdown();
  });

  test("a due routine starts a separate run and reschedules", async () => {
    const t = setup(new Date("2026-11-26T05:00:00Z")); // 10:30 in Kolkata
    const bot = t.bots.create({ name: "Morning", instructions: "Brief me." });
    const r = t.bots.addRoutine(bot.id, { name: "Brief", prompt: "Summarize the news.", schedule: { kind: "daily", time: "11:00" } });
    expect(r.nextRunAt).toBe("2026-11-26T05:30:00.000Z");

    t.bots.tick(); // not due yet
    expect(t.store.listBotConversations(bot.id, "run")).toHaveLength(0);

    t.setNow(new Date("2026-11-26T05:31:00Z"));
    t.bots.tick();
    const runs = t.store.listBotConversations(bot.id, "run");
    expect(runs).toHaveLength(1);
    expect(runs[0]!.title).toStartWith("Brief · ");
    const after = t.store.getRoutine(r.id)!;
    expect(after.nextRunAt).toBe("2026-11-27T05:30:00.000Z");
    expect(after.lastRunConversationId).toBe(runs[0]!.id);
    // The thread logs the start; the run gets the prompt.
    expect(t.events.find((x) => x.id === bot.threadId && x.e.event.kind === "routine_started")).toBeDefined();
    await until(() => t.store.getRoutine(r.id)!.lastStatus === "ok");
    expect(t.prompts[0]).toContain("Summarize the news.");
    expect((t.options[0]!.systemPrompt as { append: string }).append).toContain("one routine run");
    // The run's slot is freed after it finishes.
    await until(() => !t.store.getConversation(runs[0]!.id)!.live);
    t.sessions.shutdown();
  });

  test("paused bots and disabled routines don't run", () => {
    const t = setup(new Date("2026-11-26T05:00:00Z"));
    const bot = t.bots.create({ name: "P", instructions: "" });
    const r = t.bots.addRoutine(bot.id, { name: "R", prompt: "x", schedule: { kind: "interval", minutes: 30 } });
    void t.bots.update(bot.id, { paused: true });
    t.setNow(new Date("2026-11-26T06:00:00Z"));
    t.bots.tick();
    expect(t.store.listBotConversations(bot.id, "run")).toHaveLength(0);
    void t.bots.update(bot.id, { paused: false });
    t.bots.updateRoutine(r.id, { enabled: false });
    expect(t.store.getRoutine(r.id)!.nextRunAt).toBeNull();
    t.bots.tick();
    expect(t.store.listBotConversations(bot.id, "run")).toHaveLength(0);
  });

  test("reports go to the thread and into later prompts", async () => {
    const t = setup();
    const bot = t.bots.create({ name: "Rep", instructions: "" });
    t.bots.report(bot.id, "run-1", { title: "Disk 91% full", body: "Clean ~/Downloads.", level: "warning" });
    const ev = t.events.find((x) => x.id === bot.threadId && x.e.event.kind === "bot_report");
    expect(ev?.e.event).toMatchObject({ kind: "bot_report", report: { title: "Disk 91% full", level: "warning" } });
    expect(t.bots.buildPrompt(t.bots.requireBot(bot.id), { kind: "bot" })).toContain("Disk 91% full - Clean ~/Downloads.");
    expect(t.bots.list()[0]!.reports).toHaveLength(1);
  });

  test("other bots' reports reach a bot only when both share memory", () => {
    const t = setup();
    const a = t.bots.create({ name: "A", instructions: "", shareMemory: true });
    const b = t.bots.create({ name: "B", instructions: "", shareMemory: true });
    const c = t.bots.create({ name: "C", instructions: "" });
    t.bots.report(b.id, "x", { title: "B found a thing", body: "", level: "info" });
    expect(t.bots.buildPrompt(t.bots.requireBot(a.id), { kind: "bot" })).toContain("(B): B found a thing");
    expect(t.bots.buildPrompt(t.bots.requireBot(c.id), { kind: "bot" })).not.toContain("B found a thing");
  });

  test("removing a bot archives it and turns off its routines", () => {
    const t = setup();
    const bot = t.bots.create({ name: "Gone", instructions: "" });
    const r = t.bots.addRoutine(bot.id, { name: "R", prompt: "x", schedule: { kind: "interval", minutes: 60 } });
    t.bots.remove(bot.id);
    expect(t.bots.list()).toHaveLength(0);
    expect(t.store.getRoutine(r.id)!.enabled).toBe(false);
    expect(t.store.getConversation(bot.threadId)!.archived).toBe(true);
    expect(readFileSync(join(bot.folder, "MEMORY.md"), "utf8")).toContain("Gone");
  });


  test("schedule tool arguments need exactly one timing", () => {
    expect(scheduleFromToolArgs({ every_minutes: 30 })).toEqual({ kind: "interval", minutes: 30 });
    expect(scheduleFromToolArgs({ daily_at: "07:00", days: [1] })).toEqual({ kind: "daily", time: "07:00", days: [1] });
    expect(() => scheduleFromToolArgs({})).toThrow("exactly one");
    expect(() => scheduleFromToolArgs({ every_minutes: 30, daily_at: "07:00" })).toThrow("exactly one");
  });
});

describe("push for bots", () => {
  const push = new PushService({ vapid: { publicKey: "", privateKey: "", subject: "" } }, {} as Store);
  test("a report notifies with the bot name", () => {
    const p = push.payloadFor("t1", "Disk Watcher", {
      kind: "bot_report",
      report: { id: "r1", botId: "b", conversationId: "x", title: "Disk 91% full", body: "Clean up.", level: "warning", createdAt: "" },
    });
    expect(p).toMatchObject({ title: "Disk Watcher: Disk 91% full", body: "Clean up.", tag: "report:r1" });
  });
  test("a successful routine run stays quiet; a failed one notifies", () => {
    const ok = { kind: "turn_result" as const, ok: true, subtype: "success", costUsd: 0, durationMs: 1, numTurns: 1 };
    expect(push.payloadFor("r", "Run", ok, "run")).toBeNull();
    expect(push.payloadFor("r", "Run", { ...ok, ok: false }, "run")?.title).toBe("Routine run failed");
    expect(push.payloadFor("c", "Chat", ok, "chat")?.title).toBe("Reply ready");
  });
});

describe("connectors in queries", () => {
  test("a bot gets its connector list, merged with its own tools; a chat gets null", async () => {
    const t = setup();
    const seen: (string[] | null)[] = [];
    t.sessions.connectorRuntime = {
      optionsFor: (_conv, list) => {
        seen.push(list);
        return { append: "CONNECTED", mcpServers: { gmail: {} as never }, allowedTools: ["mcp__gmail__search"] };
      },
    };
    expect(() => t.bots.create({ name: "X", instructions: "", connectors: ["nope" as never] })).toThrow("isn't a connector");
    const bot = t.bots.create({ name: "Mailer", instructions: "Mail.", connectors: ["gmail"] });
    t.sessions.send(bot.threadId, "hi");
    await until(() => t.options.length === 1);
    const o = t.options[0]!;
    expect(seen).toEqual([["gmail"]]);
    expect(Object.keys(o.mcpServers ?? {}).sort()).toEqual(["bot", "gmail"]);
    expect(o.allowedTools).toContain("mcp__gmail__search");
    expect((o.systemPrompt as { append: string }).append).toContain("CONNECTED");

    const chat = t.sessions.createConversation({});
    t.sessions.send(chat.id, "hello");
    await until(() => t.options.length === 2);
    expect(seen[1]).toBeNull();
    expect(Object.keys(t.options[1]!.mcpServers ?? {})).toEqual(["gmail"]);
  });
});

describe("bot working folder", () => {
  const folder = (t: ReturnType<typeof setup>, name: string) => {
    const path = join(t.cfg.homeDir, name);
    mkdirSync(path, { recursive: true });
    return path;
  };
  const appendOf = (o: Options) => (o.systemPrompt as { append: string }).append;

  test("a bot works in the workspace by default, and its thread follows", async () => {
    const t = setup();
    const bot = t.bots.create({ name: "Default", instructions: "" });
    expect(bot.cwd).toBe(t.cfg.workspaceDir);
    expect(t.store.getConversation(bot.threadId)!.cwd).toBe(t.cfg.workspaceDir);
    t.sessions.send(bot.threadId, "hi");
    await until(() => t.options.length === 1);
    expect(t.options[0]!.cwd).toBe(t.cfg.workspaceDir);
    t.sessions.shutdown();
  });

  test("a chosen folder is validated, used by the thread, and named in the prompt", async () => {
    const t = setup();
    const app = folder(t, "app");
    expect(() => t.bots.create({ name: "Bad", instructions: "", cwd: t.cfg.dataDir })).toThrow(/data/);
    const bot = t.bots.create({ name: "Dev", instructions: "", cwd: app });
    expect(bot.cwd).toBe(app);
    expect(t.store.getConversation(bot.threadId)!.cwd).toBe(app);
    t.sessions.send(bot.threadId, "hi");
    await until(() => t.options.length === 1);
    expect(t.options[0]!.cwd).toBe(app);
    expect(appendOf(t.options[0]!)).toContain(`Your working folder is ${app}`);
    // The memory folder stays writable without asking, wherever the bot works.
    expect(t.options[0]!.allowedTools).toContain(`Edit(/${bot.folder}/**)`);
    t.sessions.shutdown();
  });

  test("a routine run uses the bot's folder", async () => {
    const t = setup(new Date("2026-11-26T05:00:00Z"));
    const app = folder(t, "app");
    const bot = t.bots.create({ name: "Runner", instructions: "", cwd: app });
    const r = t.bots.addRoutine(bot.id, { name: "R", prompt: "x", schedule: { kind: "interval", minutes: 30 } });
    const id = t.bots.runRoutine(r.id, "user")!;
    expect(t.store.getConversation(id)).toMatchObject({ kind: "run", cwd: app });
    await until(() => t.options.length === 1);
    expect(t.options[0]!.cwd).toBe(app);
    t.sessions.shutdown();
  });

  test("a run falls back to the workspace when the bot's folder is gone", () => {
    const t = setup(new Date("2026-11-26T05:00:00Z"));
    const app = folder(t, "app");
    const bot = t.bots.create({ name: "Runner", instructions: "", cwd: app });
    const r = t.bots.addRoutine(bot.id, { name: "R", prompt: "x", schedule: { kind: "interval", minutes: 30 } });
    rmSync(app, { recursive: true });
    const id = t.bots.runRoutine(r.id, "user")!;
    expect(t.store.getConversation(id)!.cwd).toBe(t.cfg.workspaceDir);
    t.sessions.shutdown();
  });

  test("changing the folder moves the thread's transcript, closes idle queries, and applies to new runs", async () => {
    const t = setup(new Date("2026-11-26T05:00:00Z"));
    const app = folder(t, "app");
    const bot = t.bots.create({ name: "Mover", instructions: "" });
    t.sessions.send(bot.threadId, "hi");
    await until(() => t.store.getConversation(bot.threadId)!.sessionId === "sess-b");
    const src = transcriptPath(t.cfg.personalConfigDir, t.cfg.workspaceDir, "sess-b");
    mkdirSync(join(src, ".."), { recursive: true });
    writeFileSync(src, "history\n");
    await until(() => !t.store.getConversation(bot.threadId)!.state.startsWith("running"));

    const updated = await t.bots.update(bot.id, { cwd: app });
    expect(updated.cwd).toBe(app);
    expect(t.sessions.liveCount()).toBe(0);
    expect(t.store.getConversation(bot.threadId)).toMatchObject({ cwd: app, sessionId: "sess-b" });
    expect(readFileSync(transcriptPath(t.cfg.personalConfigDir, app, "sess-b"), "utf8")).toBe("history\n");
    expect(t.events.some((x) => x.id === bot.threadId && x.e.event.kind === "cwd_changed")).toBe(true);

    const r = t.bots.addRoutine(bot.id, { name: "R", prompt: "x", schedule: { kind: "interval", minutes: 30 } });
    expect(t.store.getConversation(t.bots.runRoutine(r.id, "user")!)!.cwd).toBe(app);
    t.sessions.shutdown();
  });

  test("a refused folder or a running turn leaves the bot unchanged", async () => {
    const t = setup();
    const app = folder(t, "app");
    const bot = t.bots.create({ name: "Stay", instructions: "" });
    await expect(t.bots.update(bot.id, { cwd: t.cfg.repoDir, name: "Renamed" })).rejects.toThrow(/code/);
    expect(t.store.getBot(bot.id)).toMatchObject({ cwd: t.cfg.workspaceDir, name: "Stay" });
    t.sessions.send(bot.threadId, "hi");
    // The fake query answers right away, so pretend the turn is still running.
    t.sessions.isBusy = () => true;
    await expect(t.bots.update(bot.id, { cwd: app })).rejects.toThrow(/running turn/);
    expect(t.store.getBot(bot.id)!.cwd).toBe(t.cfg.workspaceDir);
    t.sessions.shutdown();
  });
});
