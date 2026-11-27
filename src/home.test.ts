import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "./config.ts";
import { openDb } from "./db/index.ts";
import { Store } from "./db/store.ts";
import { dayKey, homeStats, recentDayKeys } from "./home.ts";
import { createApp } from "./server.ts";
import type { Account, Bot, HomeStats, Routine } from "./shared/protocol.ts";

const NOW = new Date("2026-11-27T10:00:00Z");

function setup() {
  const store = new Store(openDb(":memory:"));
  const deps = () => ({
    store,
    accounts: { list: () => [] },
    version: "1.2.3",
    workspaceDir: "/tmp",
    timeZone: "UTC",
    liveQueries: () => 1,
    maxLiveQueries: 4,
    uptimeSeconds: () => 90.4,
    now: () => NOW,
  });
  return { store, run: () => homeStats(deps()) };
}

function chat(store: Store, id: string, extra: { archived?: boolean; status?: string } = {}) {
  store.createConversation({ id, title: `Chat ${id}`, account: "personal", model: "sonnet" });
  if (extra.archived) store.db.query("UPDATE conversations SET archived = 1 WHERE id = ?").run(id);
  if (extra.status) store.db.query("UPDATE conversations SET status = ? WHERE id = ?").run(extra.status, id);
}

function usage(store: Store, at: string, costUsd: number, account: Account = "personal") {
  store.db
    .query("INSERT INTO usage (conversation_id, account, model, input_tokens, output_tokens, cost_usd, created_at) VALUES ('c', ?, 'sonnet', 100, 10, ?, ?)")
    .run(account, costUsd, at);
}

function bot(store: Store, id: string, paused = false): Bot {
  const b: Bot = {
    id,
    name: `Bot ${id}`,
    avatar: id,
    instructions: "",
    account: "personal",
    model: "sonnet",
    effort: null,
    permissionMode: "auto",
    cwd: "/tmp",
    shareMemory: false,
    connectors: [],
    mcpServers: [],
    paused,
    threadId: `t-${id}`,
    folder: "/tmp",
    createdAt: NOW.toISOString(),
    updatedAt: NOW.toISOString(),
  };
  store.insertBot(b);
  return b;
}

function routine(store: Store, id: string, botId: string, nextRunAt: string | null, enabled = true) {
  const r: Routine = {
    id,
    botId,
    name: `Routine ${id}`,
    prompt: "go",
    schedule: { kind: "interval", minutes: 60 },
    enabled,
    createdBy: "user",
    nextRunAt,
    lastRunAt: null,
    lastRunConversationId: null,
    lastStatus: null,
    createdAt: NOW.toISOString(),
  };
  store.insertRoutine(r);
}

describe("dayKey", () => {
  test("uses the time zone's calendar day", () => {
    const at = new Date("2026-11-27T20:00:00Z");
    expect(dayKey(at, "UTC")).toBe("2026-11-27");
    expect(dayKey(at, "Asia/Kolkata")).toBe("2026-11-28");
  });

  test("falls back to UTC for an unknown zone", () => {
    expect(dayKey(NOW, "Not/AZone")).toBe("2026-11-27");
  });
});

describe("recentDayKeys", () => {
  test("lists consecutive days, oldest first", () => {
    expect(recentDayKeys(NOW, "UTC", 3)).toEqual(["2026-11-25", "2026-11-26", "2026-11-27"]);
  });
});

describe("homeStats", () => {
  test("reports zeros on an empty database", () => {
    const s = setup().run();
    expect(s.counts.chats).toEqual({ active: 0, archived: 0 });
    expect(s.counts.bots).toEqual({ total: 0, paused: 0 });
    expect(s.activity.today.turns).toBe(0);
    expect(s.activity.daily).toHaveLength(14);
    expect(s.activity.daily.every((d) => d.turns === 0 && d.costUsd === 0)).toBe(true);
    expect(s.activity.daily.at(-1)?.date).toBe("2026-11-27");
    expect(s.recentChats).toEqual([]);
    expect(s.upcomingRoutines).toEqual([]);
    expect(s.pendingApprovals).toBe(0);
    expect(s.liveQueries).toBe(1);
    expect(s.maxLiveQueries).toBe(4);
    expect(s.server).toMatchObject({ version: "1.2.3", uptimeSeconds: 90, workspaceDir: "/tmp", timeZone: "UTC" });
  });

  test("counts chats and lists the newest five without archived ones", () => {
    const { store, run } = setup();
    for (let i = 1; i <= 7; i++) chat(store, `c${i}`);
    chat(store, "old", { archived: true });
    chat(store, "busy", { status: "running" });
    const s = run();
    expect(s.counts.chats).toEqual({ active: 8, archived: 1 });
    expect(s.recentChats).toHaveLength(5);
    expect(s.recentChats.some((c) => c.id === "old")).toBe(false);
    expect(s.runningTurns).toBe(1);
  });

  test("keeps bot threads and runs out of the chat counts", () => {
    const { store, run } = setup();
    chat(store, "c1");
    store.createConversation({ id: "t1", title: "Thread", account: "personal", model: "sonnet", kind: "bot", botId: "b1" });
    expect(run().counts.chats.active).toBe(1);
  });

  test("sums activity by day in the server's time zone", () => {
    const { store, run } = setup();
    usage(store, "2026-11-27T01:00:00Z", 0.5);
    usage(store, "2026-11-27T09:00:00Z", 0.25);
    usage(store, "2026-11-25T09:00:00Z", 1);
    usage(store, "2026-11-10T09:00:00Z", 2); // inside 30 days, outside 7
    usage(store, "2026-09-01T09:00:00Z", 9); // outside 30 days
    const a = run().activity;
    expect(a.today).toEqual({ turns: 2, costUsd: 0.75, inputTokens: 200, outputTokens: 20 });
    expect(a.last7Days.turns).toBe(3);
    expect(a.last7Days.costUsd).toBeCloseTo(1.75);
    expect(a.last30Days.turns).toBe(4);
    expect(a.daily.find((d) => d.date === "2026-11-25")).toMatchObject({ turns: 1, costUsd: 1 });
    expect(a.daily.find((d) => d.date === "2026-11-10")).toBeUndefined();
  });

  test("lists upcoming routines of active, unpaused bots, soonest first", () => {
    const { store, run } = setup();
    bot(store, "a");
    bot(store, "p", true);
    routine(store, "r1", "a", "2026-11-27T12:00:00Z");
    routine(store, "r2", "a", "2026-11-27T11:00:00Z");
    routine(store, "r3", "a", null);
    routine(store, "r4", "a", "2026-11-27T10:30:00Z", false);
    routine(store, "r5", "p", "2026-11-27T10:15:00Z");
    const s = run();
    expect(s.upcomingRoutines.map((r) => r.routineId)).toEqual(["r2", "r1"]);
    expect(s.upcomingRoutines[0]).toMatchObject({ botId: "a", botName: "Bot a", routineName: "Routine r2" });
    expect(s.counts.bots).toEqual({ total: 2, paused: 1 });
    expect(s.counts.routines).toEqual({ enabled: 4, total: 5 });
  });

  test("counts pending approvals only", () => {
    const { store, run } = setup();
    chat(store, "c1");
    const approval = (id: string, status: "pending" | "allowed") =>
      store.insertApproval({ id, conversationId: "c1", toolUseId: id, tool: "Bash", input: {}, title: "ls", status, createdAt: NOW.toISOString() });
    approval("a1", "pending");
    approval("a2", "allowed");
    expect(run().pendingApprovals).toBe(1);
  });

  test("counts connected connectors and working MCP servers", () => {
    const { store, run } = setup();
    store.saveConnection("github", { status: "connected" });
    store.saveConnection("gmail", { status: "error" });
    const server = (id: string, status: "ok" | "error", enabled: boolean) =>
      store.insertMcpServer({
        id,
        name: id,
        label: id,
        transport: "http",
        url: "https://example.com/mcp",
        command: null,
        args: [],
        auth: "none",
        headersEnc: null,
        envEnc: null,
        oauthEnc: null,
        enabledInChats: true,
        enabled,
        status,
        error: null,
        tools: [],
        checkedAt: null,
        createdAt: NOW.toISOString(),
      });
    server("m1", "ok", true);
    server("m2", "error", true);
    server("m3", "ok", false);
    const s = run();
    expect(s.counts.connectors).toBe(1);
    expect(s.counts.mcpServers).toEqual({ total: 3, working: 1 });
  });

  test("reads disk space for an existing folder and returns null for a missing one", () => {
    const { store } = setup();
    const base = { store, accounts: { list: () => [] }, version: "v", timeZone: "UTC", liveQueries: () => 0, maxLiveQueries: 1, now: () => NOW };
    const ok = homeStats({ ...base, workspaceDir: "/tmp" }).server.disk;
    expect(ok === null || (ok.totalBytes > 0 && ok.freeBytes <= ok.totalBytes)).toBe(true);
    expect(homeStats({ ...base, workspaceDir: "/definitely/not/here" }).server.disk).toBeNull();
  });
});

describe("GET /api/home", () => {
  const dir = () => realpathSync(mkdtempSync(join(tmpdir(), "cb-home-")));
  const appPromise = createApp(
    { ...loadConfig({ DATA_DIR: dir(), WORKSPACE_DIR: dir(), HOME: dir(), PUBLIC_ORIGIN: "http://localhost:8787", DEV_NO_AUTH: "1", HOST: "127.0.0.1" }), port: 0 },
    { ui: () => new Response("ui"), scheduler: false },
  );
  afterAll(async () => (await appPromise).stop());

  test("returns the homepage stats", async () => {
    const app = await appPromise;
    const res = await fetch(`http://127.0.0.1:${app.server.port}/api/home`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as HomeStats;
    expect(body.counts.chats.active).toBe(0);
    expect(body.accounts.map((a) => a.account)).toEqual(["personal", "work"]);
    expect(body.activity.daily).toHaveLength(14);
    expect(body.maxLiveQueries).toBe(4);
  });
});
