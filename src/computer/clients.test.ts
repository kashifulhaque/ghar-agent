import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { QgaClient } from "./qga.ts";
import { QmpClient } from "./qmp.ts";

const dirs: string[] = [];
const listeners: { stop(force?: boolean): void }[] = [];
afterEach(() => {
  for (const l of listeners.splice(0)) l.stop(true);
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function sockPath(name: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "cb-sk-")));
  dirs.push(dir);
  return join(dir, name);
}

/** A unix server that calls `onLine` for each line it gets and lets the test write back. */
function serve(path: string, onConnect: (write: (s: string) => void) => void, onLine: (line: string, write: (s: string) => void) => void) {
  const server = Bun.listen<{ buf: string }>({
    unix: path,
    socket: {
      open(sock) {
        sock.data = { buf: "" };
        onConnect((s) => sock.write(s));
      },
      data(sock, chunk) {
        sock.data.buf += Buffer.from(chunk).toString("latin1");
        let nl: number;
        while ((nl = sock.data.buf.indexOf("\n")) >= 0) {
          const line = sock.data.buf.slice(0, nl).replace(/ÿ/g, "");
          sock.data.buf = sock.data.buf.slice(nl + 1);
          if (line) onLine(line, (s) => sock.write(s));
        }
      },
    },
  });
  listeners.push(server);
}

describe("QmpClient", () => {
  test("negotiates capabilities, matches replies by id, and reports errors and events", async () => {
    const path = sockPath("qmp.sock");
    const seen: Record<string, unknown>[] = [];
    serve(
      path,
      (w) => w(`${JSON.stringify({ QMP: { version: {}, capabilities: [] } })}\n`),
      (line, w) => {
        const msg = JSON.parse(line) as { execute: string; id: string; arguments?: Record<string, unknown> };
        seen.push(msg);
        if (msg.execute === "bad") w(`${JSON.stringify({ error: { class: "GenericError", desc: "nope" }, id: msg.id })}\n`);
        else if (msg.execute === "human-monitor-command") {
          w(`${JSON.stringify({ event: "STOP", data: {} })}\n`); // Events are skipped.
          w(`${JSON.stringify({ return: `ran ${msg.arguments!["command-line"]}`, id: msg.id })}\n`);
        } else if (msg.execute !== "silent") w(`${JSON.stringify({ return: {}, id: msg.id })}\n`);
      },
    );
    const events: string[] = [];
    const qmp = await QmpClient.connect(path, { onEvent: (e) => events.push(e) });
    expect(seen[0]!.execute).toBe("qmp_capabilities");
    expect(await qmp.humanMonitor("savevm saved")).toBe("ran savevm saved");
    expect(events).toEqual(["STOP"]);
    await qmp.screendump("/computer/run/s.png");
    expect(seen.at(-1)).toMatchObject({ execute: "screendump", arguments: { filename: "/computer/run/s.png", format: "png" } });
    await qmp.inputSend([{ type: "key", data: { down: true, key: { type: "qcode", data: "a" } } }]);
    expect(seen.at(-1)!.execute).toBe("input-send-event");
    await expect(qmp.execute("bad")).rejects.toThrow("nope");
    await expect(qmp.execute("silent", undefined, 50)).rejects.toThrow(/timed out/);
    qmp.close();
    expect(qmp.connected).toBe(false);
    await expect(qmp.execute("x")).rejects.toThrow(/isn't connected/);
  });

  test("a closed socket rejects the commands in flight", async () => {
    const path = sockPath("qmp.sock");
    serve(
      path,
      (w) => w(`${JSON.stringify({ QMP: {} })}\n`),
      (line, w) => {
        const msg = JSON.parse(line) as { execute: string; id: string };
        if (msg.execute === "qmp_capabilities") w(`${JSON.stringify({ return: {}, id: msg.id })}\n`);
      },
    );
    const qmp = await QmpClient.connect(path);
    const pending = qmp.execute("slow", undefined, 5_000);
    listeners.pop()!.stop(true);
    await expect(pending).rejects.toThrow();
  });

  test("connecting to a missing socket fails", async () => {
    await expect(QmpClient.connect(sockPath("none.sock"), { timeoutMs: 300 })).rejects.toThrow();
  });
});

describe("QgaClient", () => {
  /** A guest agent that answers sync, ping, exec, and status. */
  function agent(opts: { staleReply?: boolean } = {}) {
    const path = sockPath("qga.sock");
    const cmds: string[] = [];
    let polls = 0;
    serve(
      path,
      () => {},
      (line, w) => {
        const msg = JSON.parse(line) as { execute: string; arguments?: Record<string, unknown> };
        cmds.push(msg.execute);
        const reply = (v: unknown) => w(`ÿ${JSON.stringify({ return: v })}\n`);
        switch (msg.execute) {
          case "guest-sync-delimited":
            if (opts.staleReply) w(`${JSON.stringify({ return: 12345 })}\n`);
            return reply(msg.arguments!.id);
          case "guest-ping":
            return reply({});
          case "guest-set-time":
            return reply({});
          case "guest-exec":
            return reply({ pid: 7 });
          case "guest-exec-status":
            polls++;
            return reply(
              polls < 2
                ? { exited: false }
                : { exited: true, exitcode: 3, "out-data": Buffer.from("héllo\n").toString("base64"), "err-data": Buffer.from("oops").toString("base64"), "out-truncated": true },
            );
          default:
            return w(`${JSON.stringify({ error: { class: "CommandNotFound", desc: "no such command" } })}\n`);
        }
      },
    );
    return { path, cmds };
  }

  test("syncs first, then pings and sets the time in nanoseconds", async () => {
    const a = agent();
    const qga = await QgaClient.connect(a.path);
    await qga.ping();
    await qga.setTime(1_700_000_000_123);
    expect(a.cmds).toEqual(["guest-sync-delimited", "guest-ping", "guest-set-time"]);
    qga.close();
  });

  test("ignores stale replies that arrive before the sync reply", async () => {
    const a = agent({ staleReply: true });
    const qga = await QgaClient.connect(a.path);
    await qga.ping();
    qga.close();
  });

  test("runs a process, polls its status, and decodes base64 output", async () => {
    const a = agent();
    const qga = await QgaClient.connect(a.path);
    const r = await qga.run("/bin/echo", { args: ["x"] });
    expect(r).toMatchObject({ exitCode: 3, stdout: "héllo\n", stderr: "oops", stdoutTruncated: true, stderrTruncated: false });
    expect(a.cmds.filter((c) => c === "guest-exec-status")).toHaveLength(2);
    qga.close();
  });

  test("turns an agent error into a failure", async () => {
    const a = agent();
    const qga = await QgaClient.connect(a.path);
    await expect(qga.setTime(1)).resolves.toBeUndefined();
    await expect(qga.run("/x", { timeoutMs: 1000 }).then(() => qga["command"]("guest-bogus"))).rejects.toThrow(/no such command/);
    qga.close();
  });

  test("resyncs after a timeout", async () => {
    const path = sockPath("qga.sock");
    let hang = true;
    const cmds: string[] = [];
    serve(
      path,
      () => {},
      (line, w) => {
        const msg = JSON.parse(line) as { execute: string; arguments?: Record<string, unknown> };
        cmds.push(msg.execute);
        if (msg.execute === "guest-sync-delimited") return w(`ÿ${JSON.stringify({ return: msg.arguments!.id })}\n`);
        if (msg.execute === "guest-ping" && hang) {
          hang = false;
          return;
        }
        w(`ÿ${JSON.stringify({ return: {} })}\n`);
      },
    );
    const qga = await QgaClient.connect(path);
    await expect(qga.ping(150)).rejects.toThrow(/timed out/);
    await qga.ping();
    expect(cmds).toEqual(["guest-sync-delimited", "guest-ping", "guest-sync-delimited", "guest-ping"]);
    qga.close();
  });
});
