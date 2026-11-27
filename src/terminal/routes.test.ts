import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../config.ts";
import { createApp } from "../server.ts";
import type { ServerMessage, TerminalServerFrame, TerminalSession } from "../shared/protocol.ts";

const dir = () => realpathSync(mkdtempSync(join(tmpdir(), "cb-trt-")));
const ORIGIN = "http://localhost:8787";
const dec = new TextDecoder();

// A shell that ignores -l, so no login profile runs. Some hosts' profiles send terminal queries
// (for example OSC 11 and DSR) and wait for answers that only a real terminal gives.
const plainShell = join(mkdtempSync(join(tmpdir(), "cb-shell-")), "sh");
writeFileSync(plainShell, "#!/bin/sh\nexec /bin/sh\n");
chmodSync(plainShell, 0o755);

function start(env: Record<string, string>) {
  const cfg = { ...loadConfig({ DATA_DIR: dir(), WORKSPACE_DIR: dir(), HOME: dir(), PUBLIC_ORIGIN: ORIGIN, SHELL: "/bin/sh", ...env }), port: 0 };
  return createApp(cfg, { ui: () => new Response("ui"), scheduler: false, terminalShell: plainShell });
}

const until = async (cond: () => boolean) => {
  for (let i = 0; i < 1000 && !cond(); i++) await Bun.sleep(5);
  if (!cond()) throw new Error("Timed out.");
};

function socket(url: string, origin?: string) {
  const ws = new WebSocket(url, { headers: origin ? { origin } : {} } as never);
  ws.binaryType = "arraybuffer";
  const out = { text: "", frames: [] as TerminalServerFrame[], closed: false };
  ws.onmessage = (e) => {
    if (typeof e.data === "string") out.frames.push(JSON.parse(e.data));
    else out.text += dec.decode(e.data as ArrayBuffer);
  };
  ws.onclose = () => void (out.closed = true);
  const opened = new Promise<boolean>((resolve) => {
    ws.onopen = () => resolve(true);
    ws.onerror = () => resolve(false);
  });
  return { ws, out, opened };
}

describe("terminal routes without a session cookie", () => {
  const appPromise = start({});
  afterAll(async () => (await appPromise).stop());

  test("return 401 for the API and the socket, and 403 for a wrong origin", async () => {
    const app = await appPromise;
    const base = `http://127.0.0.1:${app.server.port}`;
    expect((await fetch(`${base}/api/terminals`)).status).toBe(401);
    const post = (headers: Record<string, string>) =>
      fetch(`${base}/api/terminals`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ cols: 80, rows: 24 }) });
    expect((await post({ origin: ORIGIN })).status).toBe(401);
    expect((await post({ origin: "http://evil.example" })).status).toBe(403);

    const sock = `${base}/api/terminals/anything/socket`;
    expect((await fetch(sock, { headers: { origin: ORIGIN, upgrade: "websocket" } })).status).toBe(401);
    expect((await fetch(sock, { headers: { origin: "http://evil.example", upgrade: "websocket" } })).status).toBe(403);
    expect((await fetch(sock, { headers: { upgrade: "websocket" } })).status).toBe(403);
    expect(await socket(`ws://127.0.0.1:${app.server.port}/api/terminals/anything/socket`, ORIGIN).opened).toBe(false);
  });
});

describe("terminal routes with the feature off", () => {
  const appPromise = start({ DEV_NO_AUTH: "1", HOST: "127.0.0.1", TERMINAL_ENABLED: "0" });
  afterAll(async () => (await appPromise).stop());

  test("answer 404", async () => {
    const app = await appPromise;
    const base = `http://127.0.0.1:${app.server.port}`;
    expect((await fetch(`${base}/api/terminals`)).status).toBe(404);
    const res = await fetch(`${base}/api/terminals`, { method: "POST", headers: { origin: ORIGIN, "content-type": "application/json" }, body: JSON.stringify({ cols: 80, rows: 24 }) });
    expect(res.status).toBe(404);
    expect((await fetch(`${base}/api/terminals/%E0%A4%A/socket`, { headers: { origin: ORIGIN, upgrade: "websocket" } })).status).toBe(404);
    expect((await fetch(`${base}/api/terminals/x/socket`, { headers: { origin: ORIGIN, upgrade: "websocket" } })).status).toBe(404);
  });
});

describe("terminal routes with a shell", () => {
  const appPromise = start({ DEV_NO_AUTH: "1", HOST: "127.0.0.1", TERMINAL_MAX_SESSIONS: "2" });
  // Bun 1.3.6 keeps counting a socket that the server closed, so `server.stop(true)` never returns.
  // Bun 1.4.5 isn't known to do this. Don't let the old runtime hang the suite.
  afterAll(async () => void (await Promise.race([(await appPromise).stop(), Bun.sleep(300)])));
  const json = { origin: ORIGIN, "content-type": "application/json" };

  test("opens a shell, streams it, replays after a reconnect, and closes it", async () => {
    const app = await appPromise;
    const base = `http://127.0.0.1:${app.server.port}`;
    const bus: ServerMessage[] = [];
    const watcher = new WebSocket(`ws://127.0.0.1:${app.server.port}/ws`, { headers: { origin: ORIGIN } } as never);
    watcher.onmessage = (e) => bus.push(JSON.parse(String(e.data)));

    const created = await fetch(`${base}/api/terminals`, { method: "POST", headers: json, body: JSON.stringify({ cols: 90, rows: 30 }) });
    expect(created.status).toBe(200);
    const t = (await created.json()) as TerminalSession;
    expect(t).toMatchObject({ alive: true, cols: 90, rows: 30 });
    expect((await (await fetch(`${base}/api/terminals`)).json()) as unknown[]).toHaveLength(1);
    await until(() => bus.some((m) => m.type === "terminals"));

    const url = `ws://127.0.0.1:${app.server.port}/api/terminals/${t.id}/socket`;
    const a = socket(url, ORIGIN);
    expect(await a.opened).toBe(true);
    await until(() => a.out.frames.some((f) => f.type === "ready"));
    a.ws.send(JSON.stringify({ type: "resize", cols: 70, rows: 20 }));
    a.ws.send(JSON.stringify({ type: "input", data: "echo marker-$((6*7)); stty size\n" }));
    await until(() => a.out.text.includes("marker-42") && a.out.text.includes("20 70"));
    a.ws.send(JSON.stringify({ type: "ping" }));
    await until(() => a.out.frames.some((f) => f.type === "pong"));
    a.ws.send("not json");
    a.ws.send(JSON.stringify({ type: "input", data: 5 }));
    a.ws.close();

    // A new socket gets the scrollback first, then the ready frame.
    const b = socket(url, ORIGIN);
    await b.opened;
    await until(() => b.out.frames.some((f) => f.type === "ready"));
    expect(b.out.text).toContain("marker-42");

    const renamed = await fetch(`${base}/api/terminals/${t.id}`, { method: "PATCH", headers: json, body: JSON.stringify({ title: "work" }) });
    expect(await renamed.json()).toMatchObject({ title: "work" });
    await until(() => b.out.frames.some((f) => f.type === "title" && f.title === "work"));
    expect((await fetch(`${base}/api/terminals/nope`, { method: "PATCH", headers: json, body: JSON.stringify({ title: "x" }) })).status).toBe(404);

    // Input too large for one frame closes the socket.
    b.ws.send(JSON.stringify({ type: "input", data: "x".repeat(70_000) }));
    await until(() => b.out.closed);

    expect((await fetch(`${base}/api/terminals/${t.id}`, { method: "DELETE", headers: json })).status).toBe(200);
    expect((await fetch(`${base}/api/terminals/${t.id}`, { method: "DELETE", headers: json })).status).toBe(404);
    expect((await (await fetch(`${base}/api/terminals`)).json()) as unknown[]).toHaveLength(0);
    expect(await socket(url, ORIGIN).opened).toBe(false);

    // The close row lands when the killed shell exits.
    await until(() => app.store.listAudit().filter((r) => r.tool === "terminal").length === 2);
    const audit = app.store.listAudit().filter((r) => r.tool === "terminal");
    expect(audit.map((r) => r.decision)).toEqual(["open", "close"]);
    expect(audit.map((r) => r.input).join()).not.toContain("marker");
    watcher.close();
  });

  test("validates the body, the folder, and the cap", async () => {
    const app = await appPromise;
    const base = `http://127.0.0.1:${app.server.port}`;
    const post = (body: unknown) => fetch(`${base}/api/terminals`, { method: "POST", headers: json, body: JSON.stringify(body) });
    expect((await post({ cols: "wide", rows: 24 })).status).toBe(400);
    expect((await post({ cols: 80, rows: 24, cwd: "/definitely/not/here" })).status).toBe(400);
    const first = (await (await post({ cols: 80, rows: 24 })).json()) as TerminalSession;
    await post({ cols: 80, rows: 24 });
    expect((await post({ cols: 80, rows: 24 })).status).toBe(400);
    await fetch(`${base}/api/terminals/${first.id}`, { method: "DELETE", headers: json });
    expect((await post({ cols: 80, rows: 24 })).status).toBe(200);
  });
});
