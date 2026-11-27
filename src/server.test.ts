import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "./config.ts";
import { createApp } from "./server.ts";
import type { ServerMessage } from "./shared/protocol.ts";

const dir = () => realpathSync(mkdtempSync(join(tmpdir(), "cb-srv-")));
const ORIGIN = "http://localhost:8787";

function start(env: Record<string, string>) {
  const cfg = { ...loadConfig({ DATA_DIR: dir(), WORKSPACE_DIR: dir(), HOME: dir(), PUBLIC_ORIGIN: ORIGIN, ...env }), port: 0 };
  return createApp(cfg, { ui: () => new Response("ui") });
}

function connect(url: string, origin?: string) {
  const ws = new WebSocket(url, { headers: origin ? { origin } : {} } as never);
  const messages: ServerMessage[] = [];
  ws.onmessage = (e) => messages.push(JSON.parse(String(e.data)));
  const opened = new Promise<boolean>((resolve) => {
    ws.onopen = () => resolve(true);
    ws.onerror = () => resolve(false);
    ws.onclose = () => resolve(false);
  });
  return { ws, messages, opened };
}

const until = async (cond: () => boolean) => {
  for (let i = 0; i < 500 && !cond(); i++) await Bun.sleep(2);
  if (!cond()) throw new Error("Timed out.");
};

describe("dev server without auth", () => {
  const appPromise = start({ DEV_NO_AUTH: "1", HOST: "127.0.0.1" });
  afterAll(async () => (await appPromise).stop());

  test("serves /healthz without personal data", async () => {
    const app = await appPromise;
    const res = await fetch(`http://127.0.0.1:${app.server.port}/healthz`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({ ok: true, db: true, liveQueries: 0, maxLiveQueries: 4 });
    expect(JSON.stringify(body)).not.toContain("email");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("referrer-policy")).toBe("no-referrer");
  });

  test("checks the origin on state-changing requests", async () => {
    const app = await appPromise;
    const url = `http://127.0.0.1:${app.server.port}/api/conversations`;
    const post = (headers: Record<string, string>) =>
      fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: "{}" });
    expect((await post({})).status).toBe(403);
    expect((await post({ origin: "http://evil.example" })).status).toBe(403);
    const ok = await post({ origin: ORIGIN });
    expect(ok.status).toBe(200);
    const conv = (await ok.json()) as { id: string; account: string; model: string };
    expect(conv).toMatchObject({ account: "personal", model: "sonnet" });

    const list = (await (await fetch(url)).json()) as unknown[];
    expect(list.length).toBeGreaterThan(0);
    const patched = await fetch(`${url}/${conv.id}`, {
      method: "PATCH",
      headers: { origin: ORIGIN, "content-type": "application/json" },
      body: JSON.stringify({ pinned: true, title: "Renamed" }),
    });
    expect(await patched.json()).toMatchObject({ pinned: true, title: "Renamed" });
    expect((await fetch(`${url}/${conv.id}/events`)).status).toBe(200);
    expect((await fetch(`${url}/nope/events`)).status).toBe(404);
  });

  test("rejects invalid bodies", async () => {
    const app = await appPromise;
    const res = await fetch(`http://127.0.0.1:${app.server.port}/api/conversations`, {
      method: "POST",
      headers: { origin: ORIGIN, "content-type": "application/json" },
      body: JSON.stringify({ account: "nobody" }),
    });
    expect(res.status).toBe(400);
  });

  test("refuses WebSocket upgrades from another origin", async () => {
    const app = await appPromise;
    const bad = connect(`ws://127.0.0.1:${app.server.port}/ws`, "http://evil.example");
    expect(await bad.opened).toBe(false);
    const none = connect(`ws://127.0.0.1:${app.server.port}/ws`);
    expect(await none.opened).toBe(false);
  });

  test("replays events after lastSeq, then streams live ones", async () => {
    const app = await appPromise;
    const conv = app.sessions.createConversation({});
    for (const text of ["a", "b", "c"]) app.sessions.emit(conv.id, { kind: "notice", level: "info", text });

    const c = connect(`ws://127.0.0.1:${app.server.port}/ws`, ORIGIN);
    expect(await c.opened).toBe(true);
    await until(() => c.messages.some((m) => m.type === "ready"));
    c.ws.send(JSON.stringify({ type: "ping", t: 42 }));
    await until(() => c.messages.some((m) => m.type === "pong"));
    expect(c.messages.find((m) => m.type === "pong")).toEqual({ type: "pong", t: 42 });

    c.ws.send(JSON.stringify({ type: "subscribe", conversationId: conv.id, lastSeq: 1 }));
    await until(() => c.messages.some((m) => m.type === "replay_done"));
    const seqs = c.messages.filter((m) => m.type === "event").map((m) => (m as { seq: number }).seq);
    expect(seqs).toEqual([2, 3]);
    expect(c.messages.at(-1)).toEqual({ type: "replay_done", conversationId: conv.id, lastSeq: 3 });

    app.sessions.emit(conv.id, { kind: "notice", level: "info", text: "live" });
    await until(() => c.messages.filter((m) => m.type === "event").length === 3);
    expect((c.messages.filter((m) => m.type === "event").at(-1) as { seq: number }).seq).toBe(4);

    c.ws.send("not json");
    c.ws.send(JSON.stringify({ type: "send", conversationId: "missing", text: "hi" }));
    await until(() => c.messages.filter((m) => m.type === "error").length === 2);
    c.ws.close();
  });

  test("a sequence number ahead of the log triggers a full replay", async () => {
    const app = await appPromise;
    const conv = app.sessions.createConversation({});
    app.sessions.emit(conv.id, { kind: "notice", level: "info", text: "a" });
    const c = connect(`ws://127.0.0.1:${app.server.port}/ws`, ORIGIN);
    await c.opened;
    c.ws.send(JSON.stringify({ type: "subscribe", conversationId: conv.id, lastSeq: 99 }));
    await until(() => c.messages.some((m) => m.type === "replay_done"));
    expect(c.messages.filter((m) => m.type === "event").length).toBe(1);
    c.ws.close();
  });
});

describe("uploads, files, and commands over HTTP", () => {
  const appPromise = start({ DEV_NO_AUTH: "1", HOST: "127.0.0.1" });
  afterAll(async () => (await appPromise).stop());
  const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

  const upload = async (base: string, id: string, file: File, headers: Record<string, string> = { origin: ORIGIN }) => {
    const form = new FormData();
    form.set("file", file);
    return fetch(`${base}/api/uploads?conversationId=${id}`, { method: "POST", headers, body: form });
  };

  test("uploads a file, then serves it with safe headers", async () => {
    const app = await appPromise;
    const base = `http://127.0.0.1:${app.server.port}`;
    const conv = app.sessions.createConversation({});

    const img = (await (await upload(base, conv.id, new File([PNG], "a.png", { type: "image/png" }))).json()) as { id: string; kind: string; path: string };
    expect(img.kind).toBe("image");
    const res = await fetch(`${base}/api/uploads/${img.id}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    expect(res.headers.get("content-disposition")).toStartWith("inline;");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("content-security-policy")).toContain("default-src 'self'");
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(PNG);

    const doc = (await (await upload(base, conv.id, new File(["<script>alert(1)</script>"], "x.html", { type: "text/html" }))).json()) as { id: string };
    const file = await fetch(`${base}/api/uploads/${doc.id}`);
    expect(file.headers.get("content-disposition")).toStartWith("attachment;");
    expect(file.headers.get("x-content-type-options")).toBe("nosniff");
    expect((await fetch(`${base}/api/uploads/missing`)).status).toBe(404);
  });

  test("checks the origin, the conversation, the field name, and the size", async () => {
    const app = await appPromise;
    const base = `http://127.0.0.1:${app.server.port}`;
    const conv = app.sessions.createConversation({});
    expect((await upload(base, conv.id, new File(["x"], "a.txt"), {})).status).toBe(403);
    expect((await upload(base, "missing", new File(["x"], "a.txt"))).status).toBe(404);
    const form = new FormData();
    form.set("other", "x");
    expect((await fetch(`${base}/api/uploads?conversationId=${conv.id}`, { method: "POST", headers: { origin: ORIGIN }, body: form })).status).toBe(400);
    const big = await upload(base, conv.id, new File([new Uint8Array(25 * 1024 * 1024 + 1)], "big.bin"));
    expect(big.status).toBeGreaterThanOrEqual(400);
    expect(big.status).toBeLessThan(500);
  });

  test("lists files and commands", async () => {
    const app = await appPromise;
    const base = `http://127.0.0.1:${app.server.port}`;
    const conv = app.sessions.createConversation({});
    await upload(base, conv.id, new File(["x"], "findme-please.txt"));
    const files = (await (await fetch(`${base}/api/files?q=findme`)).json()) as { display: string }[];
    expect(files.some((f) => f.display.endsWith("findme-please.txt"))).toBe(true);
    const commands = (await (await fetch(`${base}/api/commands?conversationId=${conv.id}`)).json()) as { name: string; source: string }[];
    expect(commands.map((c) => c.name)).toEqual(expect.arrayContaining(["new", "model", "effort", "thinking", "account", "clear"]));
    expect((await (await fetch(`${base}/api/commands`)).json() as unknown[]).length).toBeGreaterThan(0);
  });

  test("creates a conversation with effort and thinking display, and rejects bad values", async () => {
    const app = await appPromise;
    const url = `http://127.0.0.1:${app.server.port}/api/conversations`;
    const post = (body: unknown) => fetch(url, { method: "POST", headers: { origin: ORIGIN, "content-type": "application/json" }, body: JSON.stringify(body) });
    expect(await (await post({ effort: "xhigh", thinkingDisplay: "omitted" })).json()).toMatchObject({ effort: "xhigh", thinkingDisplay: "omitted" });
    expect(await (await post({})).json()).toMatchObject({ effort: null, thinkingDisplay: "summarized" });
    expect((await post({ effort: "ultra" })).status).toBe(400);
    expect((await post({ thinkingDisplay: "loud" })).status).toBe(400);
    const models = (await (await fetch(`http://127.0.0.1:${app.server.port}/api/models`)).json()) as { label: string; effortLevels: string[] }[];
    expect(models[0]).toMatchObject({ label: "Sonnet 5.5" });
    expect(models[0]!.effortLevels.length).toBe(5);
  });

  test("the WebSocket accepts set_effort and send with attachments", async () => {
    const app = await appPromise;
    const conv = app.sessions.createConversation({});
    const c = connect(`ws://127.0.0.1:${app.server.port}/ws`, ORIGIN);
    await c.opened;
    c.ws.send(JSON.stringify({ type: "set_effort", conversationId: conv.id, effort: "low" }));
    c.ws.send(JSON.stringify({ type: "set_thinking_display", conversationId: conv.id, display: "omitted" }));
    c.ws.send(JSON.stringify({ type: "send", conversationId: conv.id, text: "", attachments: ["nope"] }));
    await until(() => c.messages.some((m) => m.type === "error"));
    expect(c.messages.find((m) => m.type === "error")).toMatchObject({ message: "An attachment wasn't found." });
    await until(() => app.sessions.snapshot(conv.id)!.thinkingDisplay === "omitted");
    expect(app.sessions.snapshot(conv.id)!.effort).toBe("low");
    c.ws.close();
  });
});

describe("replay batching and tail", () => {
  const appPromise = start({ DEV_NO_AUTH: "1", HOST: "127.0.0.1" });
  afterAll(async () => (await appPromise).stop());

  const fakeSocket = (sendResult: () => number) => {
    const sent: ServerMessage[] = [];
    const ws = {
      data: { subs: new Set<string>(), replays: new Map<string, number>() },
      send: (m: string) => {
        sent.push(JSON.parse(m));
        return sendResult();
      },
    };
    return { ws: ws as never, data: ws.data, sent };
  };
  const seqsOf = (sent: ServerMessage[]) => sent.filter((m) => m.type === "event").map((m) => (m as { seq: number }).seq);

  test("pauses on backpressure and resumes on drain without gaps", async () => {
    const app = await appPromise;
    const conv = app.sessions.createConversation({});
    for (let i = 0; i < 450; i++) app.sessions.emit(conv.id, { kind: "notice", level: "info", text: String(i) });

    let pressured = true;
    const t = fakeSocket(() => (pressured ? -1 : 1));
    app.hub.websocket.message!(t.ws, JSON.stringify({ type: "subscribe", conversationId: conv.id, lastSeq: 0 }));
    // The first batch of 200 goes out, then the replay waits.
    expect(seqsOf(t.sent).length).toBe(200);
    expect(t.sent.some((m) => m.type === "replay_done")).toBe(false);
    expect(t.data.subs.has(conv.id)).toBe(false);

    // A live event during the pause is not sent out of order. The replay picks it up.
    app.sessions.emit(conv.id, { kind: "notice", level: "info", text: "during pause" });
    expect(seqsOf(t.sent).length).toBe(200);

    pressured = false;
    app.hub.websocket.drain!(t.ws);
    const seqs = seqsOf(t.sent);
    expect(seqs.length).toBe(451);
    expect(seqs).toEqual(Array.from({ length: 451 }, (_, i) => i + 1));
    expect(t.sent.at(-1)).toEqual({ type: "replay_done", conversationId: conv.id, lastSeq: 451 });
    expect(t.data.subs.has(conv.id)).toBe(true);
  });

  test("replays only the last 5,000 events of a long log", async () => {
    const app = await appPromise;
    const conv = app.sessions.createConversation({});
    app.store.db.transaction(() => {
      for (let i = 0; i < 5100; i++) app.store.appendEvent(conv.id, { kind: "notice", level: "info", text: "n" });
    })();
    const t = fakeSocket(() => 1);
    app.hub.websocket.message!(t.ws, JSON.stringify({ type: "subscribe", conversationId: conv.id, lastSeq: 0 }));
    const seqs = seqsOf(t.sent);
    expect(seqs.length).toBe(5000);
    expect(seqs[0]).toBe(101);
    expect(seqs.at(-1)).toBe(5100);
    expect(t.sent.at(-1)).toMatchObject({ type: "replay_done", lastSeq: 5100 });
  });
});

describe("push subscription endpoints", () => {
  const appPromise = start({ DEV_NO_AUTH: "1", HOST: "127.0.0.1" });
  afterAll(async () => (await appPromise).stop());

  test("rejects unknown push hosts", async () => {
    const app = await appPromise;
    const post = (endpoint: string) =>
      fetch(`http://127.0.0.1:${app.server.port}/api/push/subscribe`, {
        method: "POST",
        headers: { origin: ORIGIN, "content-type": "application/json" },
        body: JSON.stringify({ endpoint, keys: { p256dh: "a", auth: "b" } }),
      });
    expect((await post("https://evil.example/push")).status).toBe(400);
    expect((await post("http://web.push.apple.com/x")).status).toBe(400);
    expect((await post("https://web.push.apple.com/x")).status).toBe(200);
  });
});

describe("server with passkey auth", () => {
  const appPromise = start({});
  afterAll(async () => (await appPromise).stop());

  test("requires a session for the API and the socket", async () => {
    const app = await appPromise;
    const base = `http://127.0.0.1:${app.server.port}`;
    expect((await fetch(`${base}/api/conversations`)).status).toBe(401);
    expect((await fetch(`${base}/api/approvals`)).status).toBe(401);
    expect(await (await fetch(`${base}/api/session`)).json()).toEqual({ authenticated: false, enrollmentOpen: false });
    expect((await fetch(`${base}/healthz`)).status).toBe(200);
    const ws = connect(`ws://127.0.0.1:${app.server.port}/ws`, ORIGIN);
    expect(await ws.opened).toBe(false);
  });

  test("rejects registration options for an unknown token", async () => {
    const app = await appPromise;
    const res = await fetch(`http://127.0.0.1:${app.server.port}/api/auth/register/options`, {
      method: "POST",
      headers: { origin: ORIGIN, "content-type": "application/json" },
      body: JSON.stringify({ token: "nope" }),
    });
    expect(res.status).toBe(403);
  });
});

describe("legal pages", () => {
});

describe("working folders", () => {
  const home = dir();
  const appPromise = start({ DEV_NO_AUTH: "1", HOST: "127.0.0.1", HOME: home });
  afterAll(async () => (await appPromise).stop());
  const call = async (path: string, init: { method?: string; body?: unknown; origin?: string } = {}) => {
    const app = await appPromise;
    return fetch(`http://127.0.0.1:${app.server.port}${path}`, {
      method: init.method ?? "GET",
      headers: { origin: init.origin ?? ORIGIN, "content-type": "application/json" },
      ...(init.body !== undefined && { body: JSON.stringify(init.body) }),
    });
  };

  test("lists subfolders, and refuses folders that can't be chosen", async () => {
    mkdirSync(join(home, "projects", "app"), { recursive: true });
    mkdirSync(join(home, ".cache"));
    const list = (await (await call(`/api/folders?path=${encodeURIComponent(home)}`)).json()) as {
      path: string;
      entries: { name: string; path: string; hidden: boolean }[];
      shortcuts: { label: string }[];
    };
    expect(list.path).toBe(home);
    expect(list.entries).toEqual([
      { name: "projects", path: join(home, "projects"), hidden: false },
      { name: ".cache", path: join(home, ".cache"), hidden: true },
    ]);
    expect(list.shortcuts.map((s) => s.label)).toEqual(["Home", "Workspace"]);
    expect((await call(`/api/folders?path=${encodeURIComponent(dir())}`)).status).toBe(400);
    expect((await call("/api/folders?path=relative")).status).toBe(400);
    // Without a path, the listing starts at the workspace.
    expect(((await (await call("/api/folders")).json()) as { name: string }).name).toBeTruthy();
  });

  test("creates a chat in a folder and changes it with PATCH", async () => {
    const app = join(home, "projects", "app");
    const made = await call("/api/conversations", { method: "POST", body: { cwd: app } });
    const conv = (await made.json()) as { id: string; cwd: string };
    expect(conv.cwd).toBe(app);

    const other = join(home, "projects");
    const patched = await call(`/api/conversations/${conv.id}`, { method: "PATCH", body: { cwd: other } });
    expect(await patched.json()).toMatchObject({ cwd: other });
    const bad = await call(`/api/conversations/${conv.id}`, { method: "PATCH", body: { cwd: "/etc" } });
    expect(bad.status).toBe(400);
    expect((await call("/api/conversations", { method: "POST", body: { cwd: "/etc" } })).status).toBe(400);
    expect((await call(`/api/conversations/${conv.id}`, { method: "PATCH", body: { cwd: other }, origin: "http://evil.example" })).status).toBe(403);
    // The next new chat starts in the last folder used.
    expect(((await (await call("/api/conversations", { method: "POST", body: {} })).json()) as { cwd: string }).cwd).toBe(other);
  });

  test("a bot gets a working folder", async () => {
    const app = join(home, "projects", "app");
    const res = await call("/api/bots", { method: "POST", body: { name: "Dev", instructions: "", cwd: app } });
    const bot = (await res.json()) as { id: string; cwd: string };
    expect(bot.cwd).toBe(app);
    const bad = await call(`/api/bots/${bot.id}`, { method: "PATCH", body: { cwd: "/" } });
    expect(bad.status).toBe(400);
    const moved = await call(`/api/bots/${bot.id}`, { method: "PATCH", body: { cwd: join(home, "projects") } });
    expect(await moved.json()).toMatchObject({ cwd: join(home, "projects") });
  });
});

describe("conversation deletion and tool selection", () => {
  const appPromise = start({ DEV_NO_AUTH: "1", HOST: "127.0.0.1" });
  afterAll(async () => (await appPromise).stop());
  const call = async (path: string, init: { method?: string; body?: unknown; origin?: string } = {}) => {
    const app = await appPromise;
    return fetch(`http://127.0.0.1:${app.server.port}${path}`, {
      method: init.method ?? "GET",
      headers: { origin: init.origin ?? ORIGIN, "content-type": "application/json" },
      ...(init.body !== undefined && { body: JSON.stringify(init.body) }),
    });
  };
  const make = async () => ((await (await call("/api/conversations", { method: "POST", body: {} })).json()) as { id: string }).id;

  test("DELETE removes the chat and broadcasts conversation_deleted", async () => {
    const app = await appPromise;
    const id = await make();
    const other = await make();
    const c = connect(`ws://127.0.0.1:${app.server.port}/ws`, ORIGIN);
    expect(await c.opened).toBe(true);
    await until(() => c.messages.some((m) => m.type === "ready"));

    const res = await call(`/api/conversations/${id}`, { method: "DELETE" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    await until(() => c.messages.some((m) => m.type === "conversation_deleted"));
    expect(c.messages.find((m) => m.type === "conversation_deleted")).toEqual({ type: "conversation_deleted", conversationId: id });
    c.ws.close();

    expect((await call(`/api/conversations/${id}/events`)).status).toBe(404);
    const list = (await (await call("/api/conversations")).json()) as { id: string }[];
    expect(list.some((x) => x.id === id)).toBe(false);
    expect(list.some((x) => x.id === other)).toBe(true);
  });

  test("DELETE checks the origin, refuses a bot's main thread, and rejects an unknown ID", async () => {
    const id = await make();
    expect((await call(`/api/conversations/${id}`, { method: "DELETE", origin: "http://evil.example" })).status).toBe(403);
    expect((await call(`/api/conversations/${id}/events`)).status).toBe(200);
    expect((await call("/api/conversations/nope", { method: "DELETE" })).status).toBe(400);

    const bot = (await (await call("/api/bots", { method: "POST", body: { name: "Dev", instructions: "" } })).json()) as { threadId: string };
    const refused = await call(`/api/conversations/${bot.threadId}`, { method: "DELETE" });
    expect(refused.status).toBe(400);
    expect(((await refused.json()) as { error: string }).error).toMatch(/main thread/);
  });

  test("PATCH saves a tool selection and null resets it", async () => {
    const id = await make();
    const set = await call(`/api/conversations/${id}`, { method: "PATCH", body: { mcpServers: [], connectors: ["gmail", "github"] } });
    expect(await set.json()).toMatchObject({ mcpServers: [], connectors: ["gmail", "github"] });
    const reset = await call(`/api/conversations/${id}`, { method: "PATCH", body: { mcpServers: null, connectors: null } });
    expect(await reset.json()).toMatchObject({ mcpServers: null, connectors: null });
  });

  test("PATCH rejects a bad tool selection", async () => {
    const id = await make();
    const patch = (body: unknown) => call(`/api/conversations/${id}`, { method: "PATCH", body });
    expect((await patch({ connectors: ["slack"] })).status).toBe(400);
    expect((await patch({ mcpServers: "all" })).status).toBe(400);
    expect((await patch({ mcpServers: [1] })).status).toBe(400);
    expect((await patch({ mcpServers: ["no-such-server"] })).status).toBe(400);
    const bot = (await (await call("/api/bots", { method: "POST", body: { name: "Dev2", instructions: "" } })).json()) as { threadId: string };
    const res = await call(`/api/conversations/${bot.threadId}`, { method: "PATCH", body: { connectors: ["gmail"] } });
    expect(res.status).toBe(400);
    const after = (await (await call("/api/conversations")).json()) as { id: string; mcpServers: unknown; connectors: unknown }[];
    expect(after.find((x) => x.id === id)).toMatchObject({ mcpServers: null, connectors: null });
  });
});
