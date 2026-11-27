import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ComputerConfig } from "../config.ts";
import { log, logError } from "../log.ts";
import type { ComputerPower, ComputerState } from "../shared/protocol.ts";
import { ComputerError } from "./jsonline.ts";
import { SCREEN_HEIGHT, SCREEN_WIDTH } from "./input.ts";
import { type Qga, QgaClient } from "./qga.ts";
import { type Qmp, QmpClient } from "./qmp.ts";

export const COMPUTER_IMAGE = "localhost/claude-computer:latest";
const SNAPSHOT = "saved";
/** How often `touch` may publish a new state. The activity time itself updates on every call. */
const TOUCH_PUBLISH_MS = 5_000;
const HISTORY_LIMIT = 20;

export interface CommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Runs a host command. The default spawns it; tests inject a fake. */
export type Runner = (cmd: string[], opts?: { timeoutMs?: number }) => Promise<CommandResult>;

export const spawnRunner: Runner = async (cmd, opts = {}) => {
  const proc = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe", stdin: "ignore" });
  const timer = opts.timeoutMs ? setTimeout(() => proc.kill(), opts.timeoutMs) : null;
  try {
    const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    return { code, stdout, stderr };
  } finally {
    if (timer) clearTimeout(timer);
  }
};

export interface ComputerClients {
  qmp(path: string, onClose: () => void): Promise<Qmp>;
  qga(path: string, onClose: () => void): Promise<Qga>;
}

const defaultClients: ComputerClients = {
  qmp: (path, onClose) => QmpClient.connect(path, { onClose }),
  qga: (path, onClose) => QgaClient.connect(path, { onClose }),
};

interface Persisted {
  /** Units stopped for the computer. Written before the first stop and cleared after the restore. */
  restore: string[];
  hasSavedState: boolean;
  /** The size the `saved` snapshot was taken with. Null until known. */
  memoryMiB: number | null;
  cpus: number | null;
  history: { at: string; event: string }[];
}

export interface ComputerManagerDeps {
  cfg: ComputerConfig;
  onChange?: (state: ComputerState) => void;
  runner?: Runner;
  clients?: ComputerClients;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Limits, overridable so tests don't wait. */
  timeouts?: { socketMs?: number; guestMs?: number; saveMs?: number; pollMs?: number };
  audit?: (decision: string, detail: unknown) => void;
}

/** An error that ends a wait at once instead of being retried. */
class Fatal extends ComputerError {}

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

export class ComputerManager {
  private cfg: ComputerConfig;
  private runner: Runner;
  private clients: ComputerClients;
  private now: () => number;
  private sleep: (ms: number) => Promise<void>;
  private t: Required<NonNullable<ComputerManagerDeps["timeouts"]>>;

  private power: ComputerPower = "off";
  private error: string | null = null;
  private startedAt: number | null = null;
  private lastActiveAt: number | null = null;
  private lastPublish = 0;
  private persisted: Persisted;
  private viewers = new Set<() => void>();
  private qmpClient: Qmp | null = null;
  private qgaClient: Qga | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private chain: Promise<unknown> = Promise.resolve();
  private shotCounter = 0;
  private stopped = false;
  private listeners: ((state: ComputerState) => void)[] = [];

  constructor(private deps: ComputerManagerDeps) {
    this.cfg = deps.cfg;
    this.runner = deps.runner ?? spawnRunner;
    this.clients = deps.clients ?? defaultClients;
    this.now = deps.now ?? Date.now;
    this.sleep = deps.sleep ?? ((ms) => Bun.sleep(ms));
    this.t = {
      socketMs: deps.timeouts?.socketMs ?? 90_000,
      guestMs: deps.timeouts?.guestMs ?? 240_000,
      saveMs: deps.timeouts?.saveMs ?? 600_000,
      pollMs: deps.timeouts?.pollMs ?? 500,
    };
    this.persisted = this.load();
  }

  /** Calls `listener` after every state change. */
  subscribe(listener: (state: ComputerState) => void): void {
    this.listeners.push(listener);
  }

  // ---- Paths ----

  private get runDir(): string {
    return join(this.cfg.dir, "run");
  }
  private sock(name: string): string {
    return join(this.runDir, name);
  }
  get vncSocketPath(): string {
    return this.sock("vnc.sock");
  }
  private get statePath(): string {
    return join(this.cfg.dir, "state.json");
  }
  private get diskPath(): string {
    return join(this.cfg.dir, "disk.qcow2");
  }

  /** The flag is on and the disk exists. */
  get enabled(): boolean {
    return this.cfg.enabled && existsSync(this.diskPath);
  }

  // ---- State ----

  state(): ComputerState {
    const on = this.power === "on";
    const idleMs = this.cfg.idleMinutes * 60_000;
    const autoOff = on && idleMs > 0 && this.viewers.size === 0 && this.lastActiveAt !== null;
    return {
      enabled: this.enabled,
      power: this.power,
      hasSavedState: this.persisted.hasSavedState,
      memoryMiB: this.cfg.memoryMiB,
      cpus: this.cfg.cpus,
      width: SCREEN_WIDTH,
      height: SCREEN_HEIGHT,
      suspendedServices: [...this.persisted.restore],
      suspendUnits: [...this.cfg.suspendUnits],
      viewers: this.viewers.size,
      startedAt: this.startedAt === null ? null : new Date(this.startedAt).toISOString(),
      lastActiveAt: this.lastActiveAt === null ? null : new Date(this.lastActiveAt).toISOString(),
      autoOffAt: autoOff ? new Date(this.lastActiveAt! + idleMs).toISOString() : null,
      error: this.error,
    };
  }

  private publish(): void {
    this.lastPublish = this.now();
    const state = this.state();
    for (const listener of [this.deps.onChange, ...this.listeners]) {
      try {
        listener?.(state);
      } catch (err) {
        logError("Computer change listener failed", err);
      }
    }
  }

  private setPower(power: ComputerPower): void {
    this.power = power;
    this.publish();
  }

  private load(): Persisted {
    const empty: Persisted = { restore: [], hasSavedState: false, memoryMiB: null, cpus: null, history: [] };
    try {
      const raw = JSON.parse(readFileSync(this.statePath, "utf8")) as Partial<Persisted>;
      return {
        restore: Array.isArray(raw.restore) ? raw.restore.filter((u): u is string => typeof u === "string") : [],
        hasSavedState: raw.hasSavedState === true,
        memoryMiB: typeof raw.memoryMiB === "number" ? raw.memoryMiB : null,
        cpus: typeof raw.cpus === "number" ? raw.cpus : null,
        history: Array.isArray(raw.history) ? raw.history.slice(-HISTORY_LIMIT) : [],
      };
    } catch {
      return empty;
    }
  }

  private save(event?: string): void {
    if (event) {
      this.persisted.history.push({ at: new Date(this.now()).toISOString(), event });
      this.persisted.history = this.persisted.history.slice(-HISTORY_LIMIT);
    }
    try {
      mkdirSync(this.cfg.dir, { recursive: true });
      const tmp = `${this.statePath}.tmp`;
      writeFileSync(tmp, JSON.stringify(this.persisted, null, 2), { mode: 0o600 });
      renameSync(tmp, this.statePath);
      chmodSync(this.statePath, 0o600);
    } catch (err) {
      // Losing the list would leave services stopped without a record, so this is loud.
      logError("Couldn't write the computer's state.json", err);
      throw new ComputerError(`Couldn't write ${this.statePath}: ${message(err)}`);
    }
  }

  // ---- Lifecycle ----

  /** Restores units left stopped by an earlier run, or adopts a unit that's still running. */
  async start(): Promise<void> {
    if (!this.cfg.enabled) return;
    await this.serialize(async () => {
      const active = await this.unitActive(this.cfg.unit);
      if (active) {
        this.power = "on";
        this.startedAt = this.now();
        this.lastActiveAt = this.now();
        this.armIdle();
        this.publish();
        return;
      }
      if (this.persisted.restore.length > 0) {
        log("Restoring the host services that the computer had stopped", { units: this.persisted.restore });
        try {
          await this.restoreUnits();
        } catch (err) {
          this.error = message(err);
          this.setPower("error");
        }
      }
    });
  }

  /** Stops timers and viewers. It leaves the computer as it is; a restart adopts it. */
  async shutdown(): Promise<void> {
    this.stopped = true;
    this.clearIdle();
    this.closeViewers();
    this.dropClients();
    await this.chain.catch(() => {});
  }

  // ---- Power ----

  /**
   * Starts a power change and returns at once with the state ("starting" or "saving", or the current
   * one when nothing has to happen). `done` settles when the transition ends.
   */
  requestPower(on: boolean): { state: ComputerState; done: Promise<ComputerState> } {
    if (!this.enabled) throw new ComputerError("The computer isn't set up on this server.");
    const settled = () => this.chain.then(() => this.state(), () => this.state());
    // Already there, or already heading there.
    if (on ? this.power === "on" || this.power === "starting" : this.power === "off" || this.power === "saving") {
      return { state: this.state(), done: settled() };
    }
    // Show the transition at once. When the other direction is still running, this change waits its
    // turn and the operation sets the state itself when it starts.
    if (this.power !== "starting" && this.power !== "saving") {
      this.error = null;
      this.setPower(on ? "starting" : "saving");
    }
    const state = this.state();
    const done = this.serialize(() => (on ? this.powerOn() : this.powerOff())).then(
      () => this.state(),
      () => this.state(),
    );
    return { state, done };
  }

  private serialize<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => {});
    return run;
  }

  private audit(decision: string, detail: unknown): void {
    this.deps.audit?.(decision, detail);
  }

  private async sh(cmd: string[], timeoutMs = 60_000): Promise<CommandResult> {
    return this.runner(cmd, { timeoutMs });
  }

  private systemctl(...args: string[]): Promise<CommandResult> {
    return this.sh(["systemctl", "--user", ...args], 120_000);
  }

  private async unitActive(unit: string): Promise<boolean> {
    const r = await this.systemctl("is-active", unit);
    const out = r.stdout.trim();
    return out === "active" || out === "activating" || out === "reloading";
  }

  /** Stops the units that are active and writes the list first, so a crash can't lose it. */
  private async suspendServices(): Promise<void> {
    const listed = new Set(this.persisted.restore);
    for (const unit of this.cfg.suspendUnits) {
      if (listed.has(unit)) continue; // An earlier failed run already stopped it.
      if (await this.unitActive(unit)) listed.add(unit);
    }
    this.persisted.restore = [...listed];
    this.save("suspend services");
    this.publish();
    for (const unit of this.persisted.restore) {
      const r = await this.systemctl("stop", unit);
      if (r.code !== 0) throw new ComputerError(`Couldn't stop ${unit}: ${r.stderr.trim() || `exit ${r.code}`}`);
    }
  }

  /** Starts the recorded units. Each one leaves the list when it starts. A failure keeps the rest. */
  private async restoreUnits(): Promise<void> {
    const failures: string[] = [];
    for (const unit of [...this.persisted.restore]) {
      const r = await this.systemctl("start", unit);
      if (r.code === 0) {
        this.persisted.restore = this.persisted.restore.filter((u) => u !== unit);
        this.save();
        this.publish();
      } else {
        failures.push(`${unit}: ${r.stderr.trim() || `exit ${r.code}`}`);
      }
    }
    if (failures.length > 0) throw new ComputerError(`Couldn't start these host services again: ${failures.join("; ")}`);
    this.save("restore services");
  }

  /** Deletes the saved RAM snapshot when the configured size differs from the one it was taken with. */
  private async invalidateSnapshot(): Promise<void> {
    const p = this.persisted;
    if (!p.hasSavedState) return;
    const same = (p.memoryMiB === null || p.memoryMiB === this.cfg.memoryMiB) && (p.cpus === null || p.cpus === this.cfg.cpus);
    if (same) return;
    log("The computer's size changed, so its saved RAM state can't be used", { was: { memoryMiB: p.memoryMiB, cpus: p.cpus }, now: { memoryMiB: this.cfg.memoryMiB, cpus: this.cfg.cpus } });
    const r = await this.sh(
      ["podman", "run", "--rm", "-v", `${this.cfg.dir}:/computer:Z`, COMPUTER_IMAGE, "qemu-img", "snapshot", "-d", SNAPSHOT, "/computer/disk.qcow2"],
      120_000,
    );
    // A snapshot that's already gone is what we wanted.
    if (r.code !== 0 && !/could not find snapshot|no snapshot/i.test(r.stderr)) {
      throw new ComputerError(`Couldn't delete the saved RAM state: ${r.stderr.trim() || `exit ${r.code}`}`);
    }
    p.hasSavedState = false;
    p.memoryMiB = null;
    p.cpus = null;
    this.save("invalidate snapshot");
  }

  private async waitFor<T>(what: string, ms: number, attempt: () => Promise<T | null>): Promise<T> {
    const deadline = this.now() + ms;
    let last: unknown;
    for (;;) {
      try {
        const v = await attempt();
        if (v !== null) return v;
      } catch (err) {
        if (err instanceof Fatal) throw err;
        last = err;
      }
      if (this.now() >= deadline) throw new ComputerError(`${what} didn't happen within ${Math.round(ms / 1000)} s.${last ? ` Last error: ${message(last)}` : ""}`);
      await this.sleep(this.t.pollMs);
    }
  }

  private async powerOn(): Promise<void> {
    this.audit("computer:power-on", {});
    let resumed = false;
    this.error = null;
    if (this.power !== "starting") this.setPower("starting");
    try {
      this.closeViewers();
      this.dropClients();
      await this.suspendServices();
      await this.invalidateSnapshot();
      resumed = this.persisted.hasSavedState;
      const start = await this.systemctl("start", this.cfg.unit);
      if (start.code !== 0) throw new ComputerError(`Couldn't start ${this.cfg.unit}: ${start.stderr.trim() || `exit ${start.code}`}`);

      let checks = 0;
      await this.waitFor("The QMP socket appearing", this.t.socketMs, async () => {
        if (existsSync(this.sock("qmp.sock"))) return true;
        // Don't wait out the whole limit when the unit has already died.
        if (++checks % 4 === 0 && !(await this.unitActive(this.cfg.unit))) {
          throw new Fatal(`${this.cfg.unit} stopped before QEMU came up. Check its journal.`);
        }
        return null;
      });
      this.qmpClient = await this.connectQmp();
      this.qgaClient = await this.waitFor("The guest agent answering", this.t.guestMs, async () => {
        const c = await this.clients.qga(this.sock("qga.sock"), () => {
          if (this.qgaClient === c) this.qgaClient = null;
        });
        try {
          await c.ping(5_000);
        } catch (err) {
          c.close();
          throw err;
        }
        return c;
      });
      if (resumed) await this.syncClock();
      this.persisted.memoryMiB = this.cfg.memoryMiB;
      this.persisted.cpus = this.cfg.cpus;
      this.save("power on");
      this.startedAt = this.now();
      this.lastActiveAt = this.now();
      this.error = null;
      this.armIdle();
      this.setPower("on");
    } catch (err) {
      logError("Computer power on failed", err);
      this.error = message(err);
      this.dropClients();
      // Don't leave a half-started VM holding the RAM, and give the stopped services back at once.
      // If a restore fails, the list stays for the next power off to retry.
      await this.systemctl("stop", this.cfg.unit).catch(() => {});
      await this.restoreUnits().catch((e) => logError("Restoring services after a failed power on failed", e));
      this.clearIdle();
      this.startedAt = null;
      this.lastActiveAt = null;
      this.setPower("error");
    }
  }

  /**
   * The guest clock stops while the RAM state sits on disk. `guest-set-time` needs `hwclock` in the
   * guest, so fall back to `date -s`. A clock that stays wrong isn't worth failing power on.
   */
  private async syncClock(): Promise<void> {
    const qga = this.qgaClient;
    if (!qga) return;
    try {
      await qga.setTime(this.now());
      return;
    } catch (err) {
      log("guest-set-time failed; setting the clock with date", { error: message(err) });
    }
    try {
      await qga.run("/usr/bin/date", { args: ["-u", "-s", `@${Math.floor(this.now() / 1000)}`], timeoutMs: 10_000 });
    } catch (err) {
      logError("Couldn't set the guest clock after resume", err);
    }
  }

  private async connectQmp(): Promise<Qmp> {
    return this.waitFor("QMP answering", this.t.socketMs, async () => {
      const c = await this.clients.qmp(this.sock("qmp.sock"), () => {
        if (this.qmpClient === c) this.qmpClient = null;
      });
      return c;
    });
  }

  /** Returns the QMP connection, reconnecting if it dropped. */
  async qmp(): Promise<Qmp> {
    if (this.qmpClient?.connected) return this.qmpClient;
    this.qmpClient = await this.clients.qmp(this.sock("qmp.sock"), () => {});
    return this.qmpClient;
  }

  /** Returns the guest agent connection, reconnecting if it dropped. */
  async qga(): Promise<Qga> {
    if (this.qgaClient?.connected) return this.qgaClient;
    const c = await this.clients.qga(this.sock("qga.sock"), () => {
      if (this.qgaClient === c) this.qgaClient = null;
    });
    this.qgaClient = c;
    return c;
  }

  private dropClients(): void {
    this.qmpClient?.close();
    this.qgaClient?.close();
    this.qmpClient = null;
    this.qgaClient = null;
  }

  private async powerOff(): Promise<void> {
    this.audit("computer:power-off", {});
    this.error = null;
    if (this.power !== "saving") this.setPower("saving");
    this.clearIdle();
    this.closeViewers();
    try {
      this.qgaClient?.close();
      this.qgaClient = null;
      const active = await this.unitActive(this.cfg.unit);
      if (active) {
        const qmp = await this.qmp();
        const out = (await qmp.humanMonitor(`savevm ${SNAPSHOT}`, this.t.saveMs)).trim();
        // The monitor returns text only when savevm fails.
        if (out) throw new ComputerError(`Saving the RAM state failed: ${out}`);
        this.persisted.hasSavedState = true;
        this.persisted.memoryMiB = this.cfg.memoryMiB;
        this.persisted.cpus = this.cfg.cpus;
        this.save("save state");
        await qmp.quit();
      }
      this.dropClients();
      const stop = await this.systemctl("stop", this.cfg.unit);
      if (stop.code !== 0) throw new ComputerError(`Couldn't stop ${this.cfg.unit}: ${stop.stderr.trim() || `exit ${stop.code}`}`);
      await this.restoreUnits();
      this.save("power off");
      this.error = null;
      this.startedAt = null;
      this.lastActiveAt = null;
      this.setPower("off");
    } catch (err) {
      logError("Computer power off failed", err);
      this.error = message(err);
      this.setPower("error");
    }
  }

  // ---- Activity and viewers ----

  /** Records an agent tool call or viewer input. Publishes at most every few seconds. */
  touch(): void {
    if (this.power !== "on") return;
    this.lastActiveAt = this.now();
    this.armIdle();
    if (this.now() - this.lastPublish >= TOUCH_PUBLISH_MS) this.publish();
  }

  /** Registers a viewer. `close` is called when the computer powers off. Returns the detach function. */
  addViewer(close: () => void): () => void {
    this.viewers.add(close);
    this.lastActiveAt = this.now();
    this.clearIdle();
    this.publish();
    let detached = false;
    return () => {
      if (detached) return;
      detached = true;
      this.viewers.delete(close);
      // Leaving counts as activity, so the idle clock starts from here.
      if (this.power === "on") {
        this.lastActiveAt = this.now();
        this.armIdle();
      }
      this.publish();
    };
  }

  private closeViewers(): void {
    for (const close of [...this.viewers]) {
      try {
        close();
      } catch {
        // The socket is already gone.
      }
    }
    this.viewers.clear();
  }

  // ---- Idle auto-off ----

  private clearIdle(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }

  private armIdle(): void {
    this.clearIdle();
    const idleMs = this.cfg.idleMinutes * 60_000;
    if (this.stopped || idleMs <= 0 || this.power !== "on" || this.viewers.size > 0 || this.lastActiveAt === null) return;
    const wait = Math.max(this.lastActiveAt + idleMs - this.now(), 0);
    this.idleTimer = setTimeout(() => this.checkIdle(), Math.min(wait, 2 ** 31 - 1));
    this.idleTimer.unref?.();
  }

  /** Powers off when the computer has been idle long enough. The timer calls it; tests call it directly. */
  checkIdle(): boolean {
    const idleMs = this.cfg.idleMinutes * 60_000;
    if (this.power !== "on" || idleMs <= 0 || this.viewers.size > 0 || this.lastActiveAt === null) return false;
    if (this.now() - this.lastActiveAt < idleMs) {
      this.armIdle();
      return false;
    }
    log("The computer has been idle, so it's powering off");
    this.audit("computer:idle-off", {});
    this.requestPower(false);
    return true;
  }

  // ---- Screen ----

  /** Throws a message that names the power tool when the computer isn't on. */
  requireOn(): void {
    if (!this.enabled) throw new ComputerError("The computer isn't set up on this server.");
    if (this.power === "on") return;
    const hint =
      this.power === "starting" ? "It's starting. Wait, then try again."
      : this.power === "saving" ? "It's saving and powering off. Use the power tool to turn it on again afterwards."
      : this.power === "error" ? `It's in an error state${this.error ? ` (${this.error})` : ""}. Use the power tool to try again.`
      : "Use the power tool to turn it on.";
    throw new ComputerError(`The computer is ${this.power}. ${hint}`);
  }

  /** Takes a screenshot as PNG bytes. */
  async screenshot(): Promise<Uint8Array> {
    this.requireOn();
    const name = `shot-${++this.shotCounter}.png`;
    const hostPath = join(this.runDir, name);
    const qmp = await this.qmp();
    try {
      await qmp.screendump(`/computer/run/${name}`);
      const bytes = readFileSync(hostPath);
      if (bytes.length === 0) throw new ComputerError("The screenshot file is empty.");
      return bytes;
    } finally {
      rmSync(hostPath, { force: true });
    }
  }
}
