import { existsSync, statSync } from "node:fs";
import { basename, isAbsolute, join, resolve } from "node:path";
import { UserError } from "../agent/session.ts";
import type { TerminalServerFrame, TerminalSession } from "../shared/protocol.ts";
import { buildShellEnv } from "./env.ts";
import { OscTitleParser, cleanTitle } from "./osc.ts";
import { TerminalQueryResponder } from "./queries.ts";
import { type PtySpawn, type PtyProcess, spawnPty } from "./pty.ts";
import { RingBuffer } from "./ring.ts";

export const SCROLLBACK_BYTES = 256 * 1024;
export const MIN_COLS = 2;
export const MAX_COLS = 500;
export const MIN_ROWS = 1;
export const MAX_ROWS = 300;
const KILL_GRACE_MS = 2000;
const PUBLISH_DEBOUNCE_MS = 250;

/** Where one attached socket receives output. The socket layer implements it. */
export interface TerminalSink {
  output(chunk: Uint8Array): void;
  frame(frame: TerminalServerFrame): void;
  close(code: number, reason: string): void;
}

export interface TerminalAttachment {
  input(data: string): void;
  resize(cols: number, rows: number): void;
  detach(): void;
}

export type CloseReason = "exit" | "closed" | "idle" | "shutdown";

export interface TerminalManagerOptions {
  /** Where the shell starts when the request names no folder. */
  homeDir: string;
  enabled?: boolean;
  maxSessions?: number;
  idleMs?: number;
  /** Replaces the PTY, for tests. */
  spawn?: PtySpawn;
  /** Replaces the clock, for tests. Returns milliseconds. */
  now?: () => number;
  env?: Record<string, string | undefined>;
  shell?: string;
  /** Arguments for the shell. Defaults to a login shell. */
  shellArgs?: string[];
  /** Called with the whole list after a change. */
  onChange?: (list: TerminalSession[]) => void;
  /** Records that a session opened or closed. It never receives input. */
  audit?: (decision: "open" | "close", detail: Record<string, unknown>) => void;
}

interface Session {
  id: string;
  title: string;
  titleLocked: boolean;
  cwd: string;
  shell: string;
  cols: number;
  rows: number;
  alive: boolean;
  exitCode: number | null;
  createdAt: number;
  lastActiveAt: number;
  ring: RingBuffer;
  osc: OscTitleParser;
  queries: TerminalQueryResponder;
  proc: PtyProcess | null;
  sinks: Set<TerminalSink>;
  closeReason: CloseReason | null;
  killTimer: ReturnType<typeof setTimeout> | null;
  exited: Promise<void>;
  markExited: () => void;
}

const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, Math.round(Number.isFinite(n) ? n : lo)));
const iso = (ms: number) => new Date(ms).toISOString();

/** Owns the server's shells. They outlive the sockets that watch them. */
export class TerminalManager {
  private sessions = new Map<string, Session>();
  private counter = 0;
  private timer: ReturnType<typeof setInterval> | null = null;
  private publishTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly spawn: PtySpawn;
  private readonly now: () => number;
  readonly enabled: boolean;
  readonly maxSessions: number;
  readonly idleMs: number;

  constructor(private opts: TerminalManagerOptions) {
    this.enabled = opts.enabled ?? true;
    this.maxSessions = opts.maxSessions ?? 8;
    this.idleMs = opts.idleMs ?? 24 * 3600_000;
    this.spawn = opts.spawn ?? spawnPty;
    this.now = opts.now ?? Date.now;
  }

  /** Starts the idle check. */
  start(): void {
    if (this.timer || !this.enabled) return;
    this.timer = setInterval(() => this.sweep(), 60_000);
    this.timer.unref?.();
  }

  list(): TerminalSession[] {
    return [...this.sessions.values()].sort((a, b) => a.createdAt - b.createdAt).map((s) => this.toProtocol(s));
  }

  get(id: string): TerminalSession | null {
    const s = this.sessions.get(id);
    return s ? this.toProtocol(s) : null;
  }

  has(id: string): boolean {
    return this.sessions.has(id);
  }

  create(input: { cwd?: string; cols: number; rows: number }): TerminalSession {
    const alive = [...this.sessions.values()].filter((s) => s.alive).length;
    if (alive >= this.maxSessions) {
      throw new UserError(`You can have ${this.maxSessions} open terminals. Close one first.`);
    }
    const cwd = this.resolveCwd(input.cwd);
    const shell = this.pickShell();
    const cols = clamp(input.cols, MIN_COLS, MAX_COLS);
    const rows = clamp(input.rows, MIN_ROWS, MAX_ROWS);
    const now = this.now();
    let markExited!: () => void;
    const s: Session = {
      id: crypto.randomUUID(),
      title: `${basename(shell)} ${++this.counter}`,
      titleLocked: false,
      cwd,
      shell,
      cols,
      rows,
      alive: true,
      exitCode: null,
      createdAt: now,
      lastActiveAt: now,
      ring: new RingBuffer(SCROLLBACK_BYTES),
      osc: new OscTitleParser(),
      queries: new TerminalQueryResponder(),
      proc: null,
      sinks: new Set(),
      closeReason: null,
      killTimer: null,
      exited: new Promise<void>((r) => {
        markExited = r;
      }),
      markExited: () => markExited(),
    };
    try {
      s.proc = this.spawn({
        cmd: [shell, ...(this.opts.shellArgs ?? ["-l"])],
        cwd,
        env: buildShellEnv(this.opts.env ?? process.env),
        cols,
        rows,
        onData: (chunk) => this.onData(s, chunk),
        onExit: (code) => this.onExit(s, code),
      });
    } catch (err) {
      throw new UserError(`The shell didn't start: ${err instanceof Error ? err.message : String(err)}`);
    }
    this.sessions.set(s.id, s);
    this.evictDead();
    this.safeAudit("open", { id: s.id, cwd, shell });
    this.publish(false);
    return this.toProtocol(s);
  }

  rename(id: string, title: string): TerminalSession | null {
    const s = this.sessions.get(id);
    if (!s) return null;
    const clean = cleanTitle(title);
    if (!clean) throw new UserError("The title can't be empty.");
    s.title = clean;
    s.titleLocked = true;
    for (const sink of s.sinks) sink.frame({ type: "title", title: clean });
    this.publish(false);
    return this.toProtocol(s);
  }

  /** Ends the shell if it runs, drops the scrollback, and closes the sockets. */
  remove(id: string): boolean {
    const s = this.sessions.get(id);
    if (!s) return false;
    this.sessions.delete(id);
    if (s.alive) {
      s.closeReason ??= "closed";
      s.proc?.signal("SIGKILL");
    }
    for (const sink of s.sinks) sink.close(1000, "closed");
    s.sinks.clear();
    this.publish(false);
    return true;
  }

  /** Connects a socket. It receives the saved scrollback, then a ready frame, then live output. */
  attach(id: string, sink: TerminalSink): TerminalAttachment | null {
    const s = this.sessions.get(id);
    if (!s) return null;
    const saved = s.ring.snapshot();
    if (saved.length) sink.output(saved);
    sink.frame({ type: "ready" });
    sink.frame({ type: "title", title: s.title });
    if (!s.alive) sink.frame({ type: "exit", code: s.exitCode });
    s.sinks.add(sink);
    this.publish(true);
    return {
      input: (data) => {
        if (!s.alive) return;
        s.lastActiveAt = this.now();
        s.proc?.write(data);
      },
      resize: (cols, rows) => {
        const c = clamp(cols, MIN_COLS, MAX_COLS);
        const r = clamp(rows, MIN_ROWS, MAX_ROWS);
        s.cols = c;
        s.rows = r;
        if (s.alive) s.proc?.resize(c, r);
      },
      detach: () => {
        if (s.sinks.delete(sink)) this.publish(true);
      },
    };
  }

  /** Kills shells with nothing attached and no input or output for the idle time. */
  sweep(): void {
    const now = this.now();
    for (const s of this.sessions.values()) {
      if (s.alive && s.sinks.size === 0 && now - s.lastActiveAt >= this.idleMs) this.kill(s, "idle");
    }
  }

  /** Stops the shells and waits briefly for them to exit. */
  async shutdown(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.publishTimer) clearTimeout(this.publishTimer);
    this.publishTimer = null;
    const live = [...this.sessions.values()].filter((s) => s.alive);
    for (const s of live) this.kill(s, "shutdown");
    await Promise.race([Promise.all(live.map((s) => s.exited)), Bun.sleep(KILL_GRACE_MS + 500)]);
    for (const s of live) if (s.alive) s.proc?.signal("SIGKILL");
    // Open sockets stay open: closing them here races with `server.stop(true)`, which closes them itself.
    this.onChange = () => {};
  }

  // ---- Internals ----

  private onChange = (list: TerminalSession[]) => this.opts.onChange?.(list);

  private kill(s: Session, reason: CloseReason): void {
    if (!s.alive || s.killTimer) return;
    s.closeReason ??= reason;
    s.proc?.signal("SIGHUP");
    s.killTimer = setTimeout(() => {
      s.killTimer = null;
      if (s.alive) s.proc?.signal("SIGKILL");
    }, KILL_GRACE_MS);
    s.killTimer.unref?.();
  }

  private onData(s: Session, chunk: Uint8Array): void {
    s.lastActiveAt = this.now();
    s.ring.write(chunk);
    for (const sink of s.sinks) sink.output(chunk);
    // With no browser attached, answer terminal queries here so the shell doesn't wait forever.
    const replies = s.queries.push(chunk);
    if (replies && s.sinks.size === 0) s.proc?.write(replies);
    if (!s.titleLocked) {
      const titles = s.osc.push(chunk);
      const last = titles[titles.length - 1];
      if (last && last !== s.title) {
        s.title = last;
        for (const sink of s.sinks) sink.frame({ type: "title", title: last });
        this.publish(true);
      }
    }
  }

  private onExit(s: Session, code: number | null): void {
    if (!s.alive) return;
    s.alive = false;
    s.exitCode = code;
    s.lastActiveAt = this.now();
    if (s.killTimer) clearTimeout(s.killTimer);
    s.killTimer = null;
    s.proc?.close();
    for (const sink of s.sinks) sink.frame({ type: "exit", code });
    this.safeAudit("close", { id: s.id, reason: s.closeReason ?? "exit", exitCode: code });
    s.markExited();
    this.publish(false);
  }

  private resolveCwd(requested: string | undefined): string {
    const home = this.opts.homeDir;
    let dir = requested?.trim() || home;
    if (dir === "~") dir = home;
    else if (dir.startsWith("~/")) dir = join(home, dir.slice(2));
    dir = isAbsolute(dir) ? resolve(dir) : resolve(home, dir);
    let ok = false;
    try {
      ok = statSync(dir).isDirectory();
    } catch {
      // Falls through to the error.
    }
    if (!ok) throw new UserError(`The folder ${dir} doesn't exist.`);
    return dir;
  }

  private pickShell(): string {
    if (this.opts.shell) return this.opts.shell;
    const env = this.opts.env ?? process.env;
    for (const candidate of [env.SHELL, "/bin/bash", "/bin/sh"]) {
      if (candidate && isAbsolute(candidate) && existsSync(candidate)) return candidate;
    }
    return "/bin/sh";
  }

  /** Keeps at most `maxSessions` ended sessions, dropping the oldest. */
  private evictDead(): void {
    const dead = [...this.sessions.values()].filter((s) => !s.alive).sort((a, b) => a.lastActiveAt - b.lastActiveAt);
    for (const s of dead.slice(0, Math.max(0, dead.length - this.maxSessions))) {
      for (const sink of s.sinks) sink.close(1000, "closed");
      this.sessions.delete(s.id);
    }
  }

  private toProtocol(s: Session): TerminalSession {
    return {
      id: s.id,
      title: s.title,
      cwd: s.cwd,
      cols: s.cols,
      rows: s.rows,
      alive: s.alive,
      exitCode: s.exitCode,
      attached: s.sinks.size,
      createdAt: iso(s.createdAt),
      lastActiveAt: iso(s.lastActiveAt),
    };
  }

  private safeAudit(decision: "open" | "close", detail: Record<string, unknown>): void {
    try {
      this.opts.audit?.(decision, detail);
    } catch {
      // The audit trail must not break a terminal.
    }
  }

  /** Publishes the list now, or after a short delay when changes come in bursts. */
  private publish(debounce: boolean): void {
    if (!debounce) {
      if (this.publishTimer) clearTimeout(this.publishTimer);
      this.publishTimer = null;
      this.onChange(this.list());
      return;
    }
    if (this.publishTimer) return;
    this.publishTimer = setTimeout(() => {
      this.publishTimer = null;
      this.onChange(this.list());
    }, PUBLISH_DEBOUNCE_MS);
    this.publishTimer.unref?.();
  }
}
