import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../config.ts";
import { createApp } from "../server.ts";
import type { ComputerState, ServerMessage } from "../shared/protocol.ts";
import { type Rig, rig } from "./testing.ts";

const dir = () => realpathSync(mkdtempSync(join(tmpdir(), "cb-crt-")));
const ORIGIN = "http://localhost:8787";

function start(r: Rig | null, env: Record<string, string> = {}) {
  const cfg = {
    ...loadConfig({ DATA_DIR: dir(), WORKSPACE_DIR: dir(), HOME: dir(), PUBLIC_ORIGIN: ORIGIN, ...env }),
    port: 0,
  };
  return createApp(cfg, { ui: () => new Response("ui"), scheduler: false, ...(r && { computer: r.manager }) });
}

const until = async (cond: () => boolean) => {
  for (let i = 0; i < 1000 && !cond(); i++) await Bun.sleep(5);
  if (!cond()) throw new Error("Timed out.");
};

describe("computer routes with the feature off", () => {
  const appPromise = start(null, { DEV_NO_AUTH: "1", HOST: "127.0.0.1" });
  afterAll(async () => void (await Promise.race([(await appPromise).stop(), Bun.sleep(300)])));

  test("answer 404", async () => {
    const app = await appPromise;
    const base = `http://127.0.0.1:${app.server.port}`;
    expect((await fetch(`${base}/api/computer`)).status).toBe(404);
    const post = await fetch(`${base}/api/computer/power`, { method: "POST", headers: { origin: ORIGIN, "content-type": "application/json" }, body: JSON.stringify({ on: true }) });
    expect(post.status).toBe(404);
    expect((await fetch(`${base}/api/computer/vnc`, { headers: { origin: ORIGIN, upgrade: "websocket" } })).status).toBe(404);
  });

  test("the hub still reports enabled: false so the UI can hide the feature", async () => {
    const app = await appPromise;
    const got: ServerMessage[] = [];
    const ws = new WebSocket(`ws://127.0.0.1:${app.server.port}/ws`, { headers: { origin: ORIGIN } } as never);
    ws.onmessage = (e) => got.push(JSON.parse(String(e.data)));
    await until(() => got.some((m) => m.type === "computer"));
    expect(got.find((m) => m.type === "computer")).toMatchObject({ state: { enabled: false, power: "off" } });
    ws.close();
  });
});

describe("computer routes without a session cookie", () => {
  const r = rig();
  const appPromise = start(r);
  afterAll(async () => {
    await (await appPromise).stop();
    r.cleanup();
  });

  test("return 401, and 403 for a wrong origin", async () => {
    const app = await appPromise;
    const base = `http://127.0.0.1:${app.server.port}`;
    expect((await fetch(`${base}/api/computer`)).status).toBe(401);
    const post = (headers: Record<string, string>) =>
      fetch(`${base}/api/computer/power`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ on: true }) });
    expect((await post({ origin: ORIGIN })).status).toBe(401);
    expect((await post({ origin: "http://evil.example" })).status).toBe(403);
    const sock = `${base}/api/computer/vnc`;
    expect((await fetch(sock, { headers: { origin: ORIGIN, upgrade: "websocket" } })).status).toBe(401);
    expect((await fetch(sock, { headers: { origin: "http://evil.example", upgrade: "websocket" } })).status).toBe(403);
    expect((await fetch(sock, { headers: { upgrade: "websocket" } })).status).toBe(403);
    // Nothing was started or stopped.
    expect(r.host.commands.filter((c) => c[2] !== "is-active")).toEqual([]);
  });
});

describe("computer routes", () => {
  const r = rig();
  const appPromise = start(r, { DEV_NO_AUTH: "1", HOST: "127.0.0.1" });
  let vnc: { stop(force?: boolean): void } | null = null;
  afterAll(async () => {
    vnc?.stop(true);
    await Promise.race([(await appPromise).stop(), Bun.sleep(300)]);
    r.cleanup();
  });
  const json = { origin: ORIGIN, "content-type": "application/json" };

  test("GET returns the state, POST power returns at once, and the hub pushes the changes", async () => {
    const app = await appPromise;
    const base = `http://127.0.0.1:${app.server.port}`;
    const got: ComputerState[] = [];
    const ws = new WebSocket(`ws://127.0.0.1:${app.server.port}/ws`, { headers: { origin: ORIGIN } } as never);
    ws.onmessage = (e) => {
      const m = JSON.parse(String(e.data)) as ServerMessage;
      if (m.type === "computer") got.push(m.state);
    };
    await until(() => got.length > 0);
    expect(got[0]).toMatchObject({ enabled: true, power: "off", hasSavedState: false, width: 1280, height: 800 });

    expect(await (await fetch(`${base}/api/computer`)).json()).toMatchObject({ enabled: true, power: "off" });
    const bad = await fetch(`${base}/api/computer/power`, { method: "POST", headers: json, body: JSON.stringify({ on: "yes" }) });
    expect(bad.status).toBe(400);

    const res = await fetch(`${base}/api/computer/power`, { method: "POST", headers: json, body: JSON.stringify({ on: true }) });
    expect(res.status).toBe(200);
    expect(((await res.json()) as ComputerState).power).toBe("starting");
    await until(() => got.some((s) => s.power === "on"));
    expect(got.map((s) => s.power)).toEqual(expect.arrayContaining(["off", "starting", "on"]));
    ws.close();
  });

  test("the VNC socket passes bytes both ways, counts viewers, and closes at power off", async () => {
    const app = await appPromise;
    const received: string[] = [];
    vnc = Bun.listen({
      unix: r.manager.vncSocketPath,
      socket: {
        data(sock, chunk) {
          received.push(Buffer.from(chunk).toString());
          sock.write(Buffer.concat([Buffer.from("echo:"), Buffer.from(chunk)]));
        },
      },
    });
    const ws = new WebSocket(`ws://127.0.0.1:${app.server.port}/api/computer/vnc`, { headers: { origin: ORIGIN } } as never);
    ws.binaryType = "arraybuffer";
    const back: string[] = [];
    let closed: CloseEvent | null = null;
    ws.onmessage = (e) => back.push(Buffer.from(e.data as ArrayBuffer).toString());
    ws.onclose = (e) => void (closed = e);
    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => resolve();
      ws.onerror = () => reject(new Error("The VNC socket didn't open."));
    });
    ws.send(new TextEncoder().encode("RFB 003.008\n"));
    await until(() => back.length > 0);
    expect(received.join("")).toBe("RFB 003.008\n");
    expect(back.join("")).toBe("echo:RFB 003.008\n");
    expect(r.manager.state().viewers).toBe(1);

    await r.manager.requestPower(false).done;
    await until(() => closed !== null);
    expect(r.manager.state().viewers).toBe(0);
  });

  test("the VNC socket is refused with 409 while the computer is off", async () => {
    const app = await appPromise;
    const res = await fetch(`http://127.0.0.1:${app.server.port}/api/computer/vnc`, { headers: { origin: ORIGIN, upgrade: "websocket" } });
    expect(res.status).toBe(409);
  });
});
