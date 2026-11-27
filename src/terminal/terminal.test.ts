import { describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TerminalServerFrame } from "../shared/protocol.ts";
import { buildShellEnv } from "./env.ts";
import { TerminalManager, type TerminalSink } from "./manager.ts";
import { OscTitleParser } from "./osc.ts";
import type { PtyProcess, PtySpawnOptions } from "./pty.ts";
import { RingBuffer } from "./ring.ts";

const enc = (s: string) => new TextEncoder().encode(s);
const dec = (b: Uint8Array) => new TextDecoder().decode(b);
const dir = () => realpathSync(mkdtempSync(join(tmpdir(), "cb-term-")));

const until = async (cond: () => boolean, ms = 5000) => {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await Bun.sleep(5);
  if (!cond()) throw new Error("Timed out.");
};

class Sink implements TerminalSink {
  chunks: Uint8Array[] = [];
  frames: TerminalServerFrame[] = [];
  closed: [number, string] | null = null;
  output(chunk: Uint8Array) {
    this.chunks.push(chunk);
  }
  frame(f: TerminalServerFrame) {
    this.frames.push(f);
  }
  close(code: number, reason: string) {
    this.closed = [code, reason];
  }
  get text() {
    return this.chunks.map(dec).join("");
  }
}

/** A PTY that records what the manager does and lets a test drive output and exit. */
function fakePty() {
  const procs: { opts: PtySpawnOptions; written: string[]; signals: string[]; size: [number, number]; closed: boolean }[] = [];
  const spawn = (opts: PtySpawnOptions): PtyProcess => {
    const rec = { opts, written: [] as string[], signals: [] as string[], size: [opts.cols, opts.rows] as [number, number], closed: false };
    procs.push(rec);
    return {
      pid: 1000 + procs.length,
      write: (d) => void rec.written.push(typeof d === "string" ? d : dec(d)),
      resize: (c, r) => void (rec.size = [c, r]),
      signal: (sig) => {
        rec.signals.push(sig);
        // A shell exits on HUP or KILL.
        queueMicrotask(() => opts.onExit(null));
      },
      close: () => void (rec.closed = true),
    };
  };
  return { procs, spawn };
}

describe("buildShellEnv", () => {
  const base = {
    HOME: "/home/me",
    PATH: "/usr/bin",
    LANG: "en_GB.UTF-8",
    TERM: "dumb",
    GOOGLE_OAUTH_CLIENT_SECRET: "a",
    GITHUB_OAUTH_CLIENT_ID: "b",
    VAPID_PRIVATE_KEY: "c",
    CLAUDE_CODE_OAUTH_TOKEN: "d",
    ANTHROPIC_API_KEY: "e",
    ANTHROPIC_BASE_URL: "f",
    CLAUDE_CONFIG_DIR: "/x",
    GH_TOKEN: "g",
    MY_SECRET: "h",
    PORT: "8787",
    DEV_NO_AUTH: "1",
    TERMINAL_MAX_SESSIONS: "3",
  };

  test("removes the server's secrets and settings", () => {
    const env = buildShellEnv(base, "linux");
    for (const key of Object.keys(base)) {
      if (["HOME", "PATH", "LANG", "TERM"].includes(key)) continue;
      expect(env).not.toHaveProperty(key);
    }
    expect(env.HOME).toBe("/home/me");
    expect(env.PATH).toBe("/usr/bin");
  });

  test("sets the terminal type, keeps LANG, and fills a missing one", () => {
    const env = buildShellEnv(base, "linux");
    expect(env.TERM).toBe("xterm-256color");
    expect(env.COLORTERM).toBe("truecolor");
    expect(env.LANG).toBe("en_GB.UTF-8");
    expect(buildShellEnv({ HOME: "/h" }, "linux").LANG).toBe("C.UTF-8");
    expect(buildShellEnv({ HOME: "/h" }, "darwin").LANG).toBe("en_US.UTF-8");
  });

  test("drops undefined values", () => {
    expect(buildShellEnv({ A: undefined, B: "1" }, "linux")).toMatchObject({ B: "1" });
    expect(buildShellEnv({ A: undefined }, "linux")).not.toHaveProperty("A");
  });
});

describe("RingBuffer", () => {

  test("keeps the newest bytes when it wraps", () => {
    const r = new RingBuffer(8);
    r.write(enc("abcdef"));
    r.write(enc("ghij"));
    expect(dec(r.snapshot())).toBe("cdefghij");
    r.write(enc("klm"));
    expect(dec(r.snapshot())).toBe("fghijklm");
  });

  test("keeps the tail of a chunk larger than the capacity", () => {
    const r = new RingBuffer(4);
    r.write(enc("ab"));
    r.write(enc("0123456789"));
    expect(dec(r.snapshot())).toBe("6789");
    r.write(enc("x"));
    expect(dec(r.snapshot())).toBe("789x");
  });

  test("never starts the snapshot in the middle of a UTF-8 character", () => {
    const r = new RingBuffer(6);
    r.write(enc("aé€")); // 1 + 2 + 3 = 6 bytes
    r.write(enc("zz")); // drops "a" and the first byte of é, so the buffer starts mid-character
    const out = dec(r.snapshot());
    expect(out).toBe("€zz");
    expect(out).not.toContain("�");
  });
});

describe("OscTitleParser", () => {
  test("reads OSC 0 and OSC 2 with BEL or ST endings", () => {
    const p = new OscTitleParser();
    expect(p.push(enc("\x1b]0;one\x07"))).toEqual(["one"]);
    expect(p.push(enc("\x1b]2;two\x1b\\"))).toEqual(["two"]);
    expect(p.push(enc("out\x1b]0;a\x07more\x1b]2;b\x07"))).toEqual(["a", "b"]);
  });

  test("ignores other OSC codes and plain text", () => {
    const p = new OscTitleParser();
    expect(p.push(enc("\x1b]1;icon\x07\x1b]7;file:///x\x07\x1b]8;;http://x\x07hello"))).toEqual([]);
  });

  test("joins a title split across chunks, even inside the terminator", () => {
    const p = new OscTitleParser();
    expect(p.push(enc("\x1b"))).toEqual([]);
    expect(p.push(enc("]0;sp"))).toEqual([]);
    expect(p.push(enc("lit\x1b"))).toEqual([]);
    expect(p.push(enc("\\"))).toEqual(["split"]);
  });

  test("decodes UTF-8 and strips control characters", () => {
    const p = new OscTitleParser();
    expect(p.push(enc("\x1b]0;café ☃\x07"))).toEqual(["café ☃"]);
    expect(p.push(enc("\x1b]0;a\x01b\x07"))).toEqual(["ab"]);
  });

  test("recovers after an unterminated or oversized sequence", () => {
    const p = new OscTitleParser();
    expect(p.push(enc(`\x1b]0;${"x".repeat(5000)}`))).toEqual([]);
    expect(p.push(enc("\x1b]0;ok\x07"))).toEqual(["ok"]);
    expect(p.push(enc("\x1b]0;\x07"))).toEqual([]);
  });
});

describe("TerminalManager with a real PTY", () => {
  const home = dir();
  const make = (script: string, extra: Partial<ConstructorParameters<typeof TerminalManager>[0]> = {}) =>
    new TerminalManager({ homeDir: home, shell: "/bin/sh", shellArgs: ["-c", script], ...extra });

  test("runs a command, replays it, resizes, and records the exit", async () => {
    const audits: [string, Record<string, unknown>][] = [];
    const lists: number[] = [];
    const m = make("echo hello-$FOO; stty size; read line; stty size; echo got:$line; exit 3", {
      env: { PATH: process.env.PATH, FOO: "bar", GOOGLE_OAUTH_CLIENT_SECRET: "nope", HOME: home },
      audit: (d, detail) => void audits.push([d, detail]),
      onChange: (l) => void lists.push(l.length),
    });
    const t = m.create({ cols: 100, rows: 30 });
    expect(t).toMatchObject({ alive: true, cols: 100, rows: 30, cwd: home, exitCode: null, attached: 0, title: "sh 1" });
    expect(audits[0]![0]).toBe("open");

    const a = new Sink();
    const att = m.attach(t.id, a)!;
    await until(() => a.text.includes("30 100"));
    expect(a.text).toContain("hello-bar");
    expect(a.frames[0]).toEqual({ type: "ready" });
    expect(m.get(t.id)!.attached).toBe(1);

    // A second socket gets the scrollback, then the ready frame.
    const b = new Sink();
    const attB = m.attach(t.id, b)!;
    expect(b.text).toContain("hello-bar");
    expect(b.frames[0]).toEqual({ type: "ready" });
    expect(m.get(t.id)!.attached).toBe(2);

    attB.resize(50, 20);
    expect(m.get(t.id)).toMatchObject({ cols: 50, rows: 20 });
    att.input("typed\n");
    await until(() => a.text.includes("got:typed"));
    expect(a.text).toContain("20 50"); // the shell saw the resize
    await until(() => !m.get(t.id)!.alive);
    expect(m.get(t.id)).toMatchObject({ alive: false, exitCode: 3 });
    expect(a.frames.at(-1)).toEqual({ type: "exit", code: 3 });
    expect(audits.at(-1)).toEqual(["close", { id: t.id, reason: "exit", exitCode: 3 }]);
    expect(JSON.stringify(audits)).not.toContain("typed");

    // After exit, the scrollback stays and a new socket sees the exit frame.
    const c = new Sink();
    m.attach(t.id, c);
    expect(c.text).toContain("got:typed");
    expect(c.frames.map((f) => f.type)).toEqual(["ready", "title", "exit"]);
    expect(lists.length).toBeGreaterThan(0);

    expect(m.remove(t.id)).toBe(true);
    expect(m.get(t.id)).toBeNull();
    expect(c.closed).toEqual([1000, "closed"]);
    await m.shutdown();
  });

  test("keeps the scrubbed secrets out of the shell", async () => {
    const m = make('echo "[$GOOGLE_OAUTH_CLIENT_SECRET|$TERM|$COLORTERM]"', {
      env: { PATH: process.env.PATH, HOME: home, GOOGLE_OAUTH_CLIENT_SECRET: "leak" },
    });
    const t = m.create({ cols: 80, rows: 24 });
    const s = new Sink();
    m.attach(t.id, s);
    await until(() => s.text.includes("]"));
    expect(s.text).toContain("[|xterm-256color|truecolor]");
    await m.shutdown();
  });

  test("sets the title from OSC sequences, and a rename wins", async () => {
    const m = make(String.raw`printf '\033]0;from-shell\007'; read x; printf '\033]0;later\007'; read y`);
    const t = m.create({ cols: 80, rows: 24 });
    const s = new Sink();
    const att = m.attach(t.id, s)!;
    await until(() => m.get(t.id)!.title === "from-shell");
    expect(s.frames).toContainEqual({ type: "title", title: "from-shell" });
    expect(m.rename(t.id, "  build box ")!.title).toBe("build box");
    att.input("\n");
    await until(() => s.text.includes("later"));
    expect(m.get(t.id)!.title).toBe("build box");
    expect(() => m.rename(t.id, "   ")).toThrow();
    expect(m.rename("missing", "x")).toBeNull();
    await m.shutdown();
  });

  test("starts in the requested folder and rejects one that doesn't exist", async () => {
    const m = make("pwd; read x");
    const sub = join(home, "sub");
    await Bun.write(join(sub, ".keep"), "");
    const t = m.create({ cwd: sub, cols: 80, rows: 24 });
    const s = new Sink();
    m.attach(t.id, s);
    await until(() => s.text.includes("/sub"));
    expect(t.cwd).toBe(sub);
    expect(() => m.create({ cwd: join(home, "missing"), cols: 80, rows: 24 })).toThrow(/doesn't exist/);
    expect(m.create({ cwd: "~/sub", cols: 80, rows: 24 }).cwd).toBe(sub);
    await m.shutdown();
  });

  test("ends a shell that ignores nothing when shutdown runs", async () => {
    const audits: string[] = [];
    const m = make("sleep 30", { audit: (d, x) => void audits.push(`${d}:${x.reason ?? ""}`) });
    const t = m.create({ cols: 80, rows: 24 });
    await m.shutdown();
    expect(m.get(t.id)!.alive).toBe(false);
    expect(audits).toEqual(["open:", "close:shutdown"]);
  });
});

describe("TerminalManager limits", () => {
  const home = dir();

  test("refuses a session past the cap and counts only live ones", async () => {
    const { spawn, procs } = fakePty();
    const m = new TerminalManager({ homeDir: home, spawn, maxSessions: 2 });
    const a = m.create({ cols: 80, rows: 24 });
    m.create({ cols: 80, rows: 24 });
    expect(() => m.create({ cols: 80, rows: 24 })).toThrow(/2 open terminals/);
    // A shell that exits frees a slot, and its scrollback stays.
    procs[0]!.opts.onData(enc("kept"));
    procs[0]!.opts.onExit(0);
    expect(m.get(a.id)!.alive).toBe(false);
    expect(() => m.create({ cols: 80, rows: 24 })).not.toThrow();
    const s = new Sink();
    m.attach(a.id, s);
    expect(s.text).toBe("kept");
    await m.shutdown();
  });

  test("evicts the oldest ended sessions beyond the cap", async () => {
    const { spawn, procs } = fakePty();
    let t = 0;
    const m = new TerminalManager({ homeDir: home, spawn, maxSessions: 2, now: () => ++t });
    const ids: string[] = [];
    for (let i = 0; i < 4; i++) {
      ids.push(m.create({ cols: 80, rows: 24 }).id);
      procs[i]!.opts.onExit(0);
    }
    m.create({ cols: 80, rows: 24 });
    const left = m.list().map((x) => x.id);
    expect(left).not.toContain(ids[0]!);
    expect(left).not.toContain(ids[1]!);
    expect(left).toContain(ids[3]!);
    await m.shutdown();
  });

  test("kills an idle shell with nothing attached, measured from the last input or output", async () => {
    const { spawn, procs } = fakePty();
    let now = 1_000_000;
    const audits: string[] = [];
    const m = new TerminalManager({ homeDir: home, spawn, idleMs: 60_000, now: () => now, audit: (d, x) => void audits.push(`${d}:${x.reason ?? ""}`) });
    const a = m.create({ cols: 80, rows: 24 });
    const b = m.create({ cols: 80, rows: 24 });
    const c = m.create({ cols: 80, rows: 24 });

    const sink = new Sink();
    const att = m.attach(b.id, sink)!; // attached: never idle
    now += 59_000;
    procs[2]!.opts.onData(enc("tick")); // output resets the clock for c
    now += 2_000;
    m.sweep();
    await Promise.resolve();
    expect(procs[0]!.signals).toEqual(["SIGHUP"]);
    expect(procs[1]!.signals).toEqual([]);
    expect(procs[2]!.signals).toEqual([]);
    expect(m.get(a.id)!.alive).toBe(false);
    expect(audits).toContain("close:idle");

    // Detaching starts the idle clock only from the last input.
    att.input("x");
    att.detach();
    now += 61_000;
    m.sweep();
    await Promise.resolve();
    expect(m.get(b.id)!.alive).toBe(false);
    expect(m.get(c.id)!.alive).toBe(false);
    await m.shutdown();
  });

  test("applies the latest client's size and clamps it", async () => {
    const { spawn, procs } = fakePty();
    const m = new TerminalManager({ homeDir: home, spawn });
    const t = m.create({ cols: 80, rows: 24 });
    const one = m.attach(t.id, new Sink())!;
    const two = m.attach(t.id, new Sink())!;
    one.resize(100, 40);
    two.resize(60, 20);
    expect(procs[0]!.size).toEqual([60, 20]);
    two.resize(100000, 0);
    expect(procs[0]!.size).toEqual([500, 1]);
    await m.shutdown();
  });

  test("publishes immediately for open and exit, and debounces title changes", async () => {
    const { spawn, procs } = fakePty();
    const lists: string[] = [];
    const m = new TerminalManager({ homeDir: home, spawn, onChange: (l) => void lists.push(l.map((x) => x.title).join(",")) });
    m.create({ cols: 80, rows: 24 });
    expect(lists.length).toBe(1);
    procs[0]!.opts.onData(enc("\x1b]0;a\x07"));
    procs[0]!.opts.onData(enc("\x1b]0;b\x07"));
    procs[0]!.opts.onData(enc("\x1b]0;c\x07"));
    expect(lists.length).toBe(1);
    await Bun.sleep(400);
    expect(lists.length).toBe(2);
    expect(lists[1]).toBe("c");
    await m.shutdown();
  });
});
