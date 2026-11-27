import { describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildEnv } from "../agent/accounts.ts";
import { loadConfig } from "../config.ts";

const dir = () => realpathSync(mkdtempSync(join(tmpdir(), "cb-ccfg-")));
const load = (env: Record<string, string> = {}) => loadConfig({ DATA_DIR: dir(), WORKSPACE_DIR: dir(), HOME: "/home/u", ...env });

describe("computer config", () => {
  test("is off by default, with the documented defaults", () => {
    expect(load().computer).toEqual({
      enabled: false,
      dir: "/home/u/.local/share/claude-bot-computer",
      unit: "claude-computer.service",
      memoryMiB: 5120,
      cpus: 4,
      suspendUnits: ["llama-router.service", "d1.service"],
      idleMinutes: 60,
    });
  });
  test("only COMPUTER_ENABLED=1 turns it on", () => {
    expect(load({ COMPUTER_ENABLED: "1" }).computer.enabled).toBe(true);
    expect(load({ COMPUTER_ENABLED: "true" }).computer.enabled).toBe(false);
    expect(load({ COMPUTER_ENABLED: "0" }).computer.enabled).toBe(false);
  });
  test("reads every variable", () => {
    const c = load({
      COMPUTER_ENABLED: "1", COMPUTER_DIR: "/x/c", COMPUTER_UNIT: "u.service", COMPUTER_MEMORY_MIB: "2048",
      COMPUTER_CPUS: "2", COMPUTER_SUSPEND_UNITS: " a.service , b.service,, ", COMPUTER_IDLE_MINUTES: "15",
    }).computer;
    expect(c).toEqual({ enabled: true, dir: "/x/c", unit: "u.service", memoryMiB: 2048, cpus: 2, suspendUnits: ["a.service", "b.service"], idleMinutes: 15 });
  });
  test("an empty suspend list and idle 0 are allowed; bad numbers throw", () => {
    expect(load({ COMPUTER_SUSPEND_UNITS: "" }).computer.suspendUnits).toEqual([]);
    expect(load({ COMPUTER_IDLE_MINUTES: "0" }).computer.idleMinutes).toBe(0);
    expect(() => load({ COMPUTER_IDLE_MINUTES: "-1" })).toThrow(/COMPUTER_IDLE_MINUTES/);
    expect(() => load({ COMPUTER_MEMORY_MIB: "0" })).toThrow(/COMPUTER_MEMORY_MIB/);
    expect(() => load({ COMPUTER_CPUS: "x" })).toThrow(/COMPUTER_CPUS/);
  });
  test("buildEnv still strips secrets and keeps the computer settings out of the way", () => {
    const env = buildEnv("work", { personalConfigDir: "/p" }, { EXA_API_KEY: "k", COMPUTER_ENABLED: "1", PATH: "/bin" });
    expect(env.EXA_API_KEY).toBeUndefined();
    expect(env.PATH).toBe("/bin");
  });
});
