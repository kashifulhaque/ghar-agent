// Fakes for the computer tests. They stand in for systemd, podman, QEMU, and the guest agent.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ComputerConfig } from "../config.ts";
import type { ExecOptions, ExecResult, Qga } from "./qga.ts";
import type { InputEvent, Qmp } from "./qmp.ts";
import { ComputerManager, type CommandResult, type ComputerClients, type ComputerManagerDeps } from "./manager.ts";
import type { ComputerState } from "../shared/protocol.ts";

export const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

export class FakeQmp implements Qmp {
  connected = true;
  monitor: string[] = [];
  inputs: InputEvent[][] = [];
  dumps: string[] = [];
  quit_ = false;
  monitorReply = "";
  constructor(private hostRunDir: string) {}
  async humanMonitor(command: string): Promise<string> {
    this.monitor.push(command);
    return this.monitorReply;
  }
  async screendump(file: string): Promise<void> {
    this.dumps.push(file);
    writeFileSync(join(this.hostRunDir, file.split("/").pop()!), PNG);
  }
  async inputSend(events: InputEvent[]): Promise<void> {
    this.inputs.push(events);
  }
  async quit(): Promise<void> {
    this.quit_ = true;
  }
  close(): void {
    this.connected = false;
  }
}

export class FakeQga implements Qga {
  connected = true;
  pings = 0;
  times: number[] = [];
  runs: { path: string; opts?: ExecOptions }[] = [];
  pingFailures = 0;
  setTimeError: string | null = null;
  result: ExecResult = { exitCode: 0, signal: null, stdout: "", stderr: "", stdoutTruncated: false, stderrTruncated: false };
  async ping(): Promise<void> {
    this.pings++;
    if (this.pingFailures > 0) {
      this.pingFailures--;
      throw new Error("no answer");
    }
  }
  async setTime(ms: number): Promise<void> {
    this.times.push(ms);
    if (this.setTimeError) throw new Error(this.setTimeError);
  }
  async run(path: string, opts?: ExecOptions): Promise<ExecResult> {
    this.runs.push({ path, opts });
    return this.result;
  }
  close(): void {
    this.connected = false;
  }
}

/** A host with systemd units. `fail` makes a matching command exit 1. */
export class FakeHost {
  active = new Set<string>();
  commands: string[][] = [];
  fail: ((cmd: string[]) => string | null) | null = null;
  constructor(private runDir: string, private unit: string) {}
  run = async (cmd: string[]): Promise<CommandResult> => {
    this.commands.push(cmd);
    const why = this.fail?.(cmd);
    if (why) return { code: 1, stdout: "", stderr: why };
    if (cmd[0] === "systemctl") {
      const [, , verb, unit] = cmd;
      if (verb === "is-active") return { code: this.active.has(unit!) ? 0 : 3, stdout: this.active.has(unit!) ? "active\n" : "inactive\n", stderr: "" };
      if (verb === "start") {
        this.active.add(unit!);
        if (unit === this.unit) writeFileSync(join(this.runDir, "qmp.sock"), "");
      }
      if (verb === "stop") {
        this.active.delete(unit!);
        if (unit === this.unit) rmSync(join(this.runDir, "qmp.sock"), { force: true });
      }
    }
    return { code: 0, stdout: "", stderr: "" };
  };
  /** The commands with this verb, for example "stop". */
  verbs(verb: string): string[] {
    return this.commands.filter((c) => c[0] === "systemctl" && c[2] === verb).map((c) => c[3]!);
  }
}

export interface Rig {
  dir: string;
  cfg: ComputerConfig;
  host: FakeHost;
  qmp: FakeQmp;
  qga: FakeQga;
  manager: ComputerManager;
  states: ComputerState[];
  clock: { now: number };
  cleanup(): void;
}

export function rig(over: Partial<ComputerConfig> = {}, deps: Partial<ComputerManagerDeps> = {}, withDisk = true): Rig {
  const dir = over.dir ?? realpathSync(mkdtempSync(join(tmpdir(), "cb-comp-")));
  if (!over.dir) {
    mkdirSync(join(dir, "run"));
    if (withDisk) writeFileSync(join(dir, "disk.qcow2"), "");
  }
  const cfg: ComputerConfig = {
    enabled: true,
    dir,
    unit: "claude-computer.service",
    memoryMiB: 5120,
    cpus: 4,
    suspendUnits: ["llama-router.service", "d1.service"],
    idleMinutes: 60,
    ...over,
  };
  const host = new FakeHost(join(dir, "run"), cfg.unit);
  const qmp = new FakeQmp(join(dir, "run"));
  const qga = new FakeQga();
  const clients: ComputerClients = { qmp: async () => ((qmp.connected = true), qmp), qga: async () => ((qga.connected = true), qga) };
  const states: ComputerState[] = [];
  const clock = { now: 1_800_000_000_000 };
  const manager = new ComputerManager({
    cfg,
    runner: host.run,
    clients,
    now: () => clock.now,
    sleep: async () => {
      clock.now += 500;
    },
    onChange: (s) => states.push(s),
    timeouts: { socketMs: 5_000, guestMs: 5_000, saveMs: 5_000, pollMs: 500 },
    ...deps,
  });
  return { dir, cfg, host, qmp, qga, manager, states, clock, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}
