import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PNG, type Rig, rig } from "./testing.ts";

const rigs: Rig[] = [];
const make = (...args: Parameters<typeof rig>) => {
  const r = rig(...args);
  rigs.push(r);
  return r;
};
afterEach(async () => {
  for (const r of rigs.splice(0)) {
    await r.manager.shutdown();
    r.cleanup();
  }
});
const stateFile = (r: Rig) => JSON.parse(readFileSync(join(r.dir, "state.json"), "utf8"));

describe("enabled", () => {
  test("needs the flag and the disk", () => {
    expect(make().manager.enabled).toBe(true);
    expect(make({}, {}, false).manager.enabled).toBe(false);
    expect(make({ enabled: false }).manager.enabled).toBe(false);
    expect(make({}, {}, false).manager.state().enabled).toBe(false);
  });
  test("power on refuses when disabled", () => {
    expect(() => make({ enabled: false }).manager.requestPower(true)).toThrow(/isn't set up/);
  });
});

describe("power on", () => {
  test("stops the active units, records them first, starts the VM, and reports on", async () => {
    const r = make();
    r.host.active.add("llama-router.service"); // d1.service is not running
    const { state, done } = r.manager.requestPower(true);
    expect(state.power).toBe("starting");
    const final = await done;
    expect(final.power).toBe("on");
    expect(final.suspendedServices).toEqual(["llama-router.service"]);
    expect(r.host.verbs("stop")).toEqual(["llama-router.service"]);
    expect(r.host.verbs("start")).toEqual(["claude-computer.service"]);
    expect(stateFile(r)).toMatchObject({ restore: ["llama-router.service"], memoryMiB: 5120, cpus: 4 });
    expect(final.startedAt).not.toBeNull();
    expect(final.autoOffAt).not.toBeNull();
    expect(r.qga.pings).toBe(1);
    expect(r.qga.times).toEqual([]); // A cold boot doesn't set the clock.
    expect(r.states.map((s) => s.power)).toContain("starting");
    expect(r.states.at(-1)!.power).toBe("on");
  });

  test("the restore list is on disk before the first stop", async () => {
    const base = make();
    base.host.active.add("d1.service");
    let listedAtStop = null as string[] | null;
    const m = make({ dir: base.dir }, {
      runner: async (cmd) => {
        if (cmd[2] === "stop" && cmd[3] === "d1.service") listedAtStop = stateFile(base).restore;
        return base.host.run(cmd);
      },
    });
    await m.manager.requestPower(true).done;
    expect(listedAtStop).toEqual(["d1.service"]);
  });

  test("sets the guest clock after a resume", async () => {
    const r = make();
    await r.manager.requestPower(true).done;
    await r.manager.requestPower(false).done;
    expect(r.manager.state().hasSavedState).toBe(true);
    r.qga.times.length = 0;
    await r.manager.requestPower(true).done;
    expect(r.qga.times).toHaveLength(1);
  });

  test("falls back to date when guest-set-time fails after a resume", async () => {
    const r = make();
    await r.manager.requestPower(true).done;
    await r.manager.requestPower(false).done;
    r.qga.setTimeError = "failed to exec '/sbin/hwclock'";
    const final = await r.manager.requestPower(true).done;
    expect(final.power).toBe("on");
    expect(r.qga.runs.some((x) => x.path === "/usr/bin/date")).toBe(true);
  });

  test("asking again while starting does nothing new", async () => {
    const r = make();
    const a = r.manager.requestPower(true);
    const b = r.manager.requestPower(true);
    expect(b.state.power).toBe("starting");
    await Promise.all([a.done, b.done]);
    expect(r.host.verbs("start")).toEqual(["claude-computer.service"]);
  });

  test("waits for the guest agent, which may need several tries", async () => {
    const r = make();
    r.qga.pingFailures = 3;
    expect((await r.manager.requestPower(true).done).power).toBe("on");
    expect(r.qga.pings).toBe(4);
  });

  test("a guest agent that never answers ends in error, stops the VM, and restores the services", async () => {
    const r = make();
    r.host.active.add("d1.service");
    r.qga.pingFailures = 1_000;
    const final = await r.manager.requestPower(true).done;
    expect(final.power).toBe("error");
    expect(final.error).toMatch(/guest agent/i);
    expect(final.suspendedServices).toEqual([]);
    expect(r.host.active.has("d1.service")).toBe(true);
    expect(r.host.verbs("stop")).toContain("claude-computer.service");
  });

  test("a unit that fails to start ends in error", async () => {
    const r = make();
    r.host.fail = (c) => (c[2] === "start" ? "Failed to start" : null);
    const final = await r.manager.requestPower(true).done;
    expect(final.power).toBe("error");
    expect(final.error).toContain("Failed to start");
  });

  test("a unit that dies before the socket appears fails early", async () => {
    const base = make();
    const m = make({ dir: base.dir }, {
      runner: async (cmd) => {
        const out = await base.host.run(cmd);
        if (cmd[2] === "start" && cmd[3] === "claude-computer.service") {
          base.host.active.delete("claude-computer.service");
          rmSync(join(base.dir, "run", "qmp.sock"), { force: true });
        }
        return out;
      },
    });
    const final = await m.manager.requestPower(true).done;
    expect(final.power).toBe("error");
    expect(final.error).toMatch(/stopped before QEMU came up/);
  });

  test("power on from error retries and succeeds", async () => {
    const r = make();
    r.qga.pingFailures = 1_000;
    await r.manager.requestPower(true).done;
    expect(r.manager.state().power).toBe("error");
    r.qga.pingFailures = 0;
    const final = await r.manager.requestPower(true).done;
    expect(final.power).toBe("on");
    expect(final.error).toBeNull();
  });
});

describe("power off", () => {
  async function on(r: Rig) {
    r.host.active.add("llama-router.service");
    await r.manager.requestPower(true).done;
  }

  test("saves the state, quits, stops the unit, and restores the services", async () => {
    const r = make();
    await on(r);
    const { state, done } = r.manager.requestPower(false);
    expect(state.power).toBe("saving");
    const final = await done;
    expect(final.power).toBe("off");
    expect(r.qmp.monitor).toEqual(["savevm saved"]);
    expect(r.qmp.quit_).toBe(true);
    expect(r.host.verbs("start").at(-1)).toBe("llama-router.service");
    expect(final.suspendedServices).toEqual([]);
    expect(final.hasSavedState).toBe(true);
    expect(final.startedAt).toBeNull();
    expect(final.autoOffAt).toBeNull();
    expect(stateFile(r)).toMatchObject({ restore: [], hasSavedState: true, memoryMiB: 5120 });
    // Order: savevm, then stop the VM, then restore.
    const verbs = r.host.commands.filter((c) => c[0] === "systemctl" && (c[2] === "stop" || c[2] === "start")).map((c) => `${c[2]} ${c[3]}`);
    expect(verbs.slice(-2)).toEqual(["stop claude-computer.service", "start llama-router.service"]);
  });

  test("closes the viewers", async () => {
    const r = make();
    await on(r);
    let closed = 0;
    r.manager.addViewer(() => closed++);
    await r.manager.requestPower(false).done;
    expect(closed).toBe(1);
    expect(r.manager.state().viewers).toBe(0);
  });

  test("a failed savevm leaves power in error, the VM running, and the list kept", async () => {
    const r = make();
    await on(r);
    r.qmp.monitorReply = "Error: no space left";
    const final = await r.manager.requestPower(false).done;
    expect(final.power).toBe("error");
    expect(final.error).toContain("no space left");
    expect(final.suspendedServices).toEqual(["llama-router.service"]);
    expect(r.host.active.has("claude-computer.service")).toBe(true);
    // The next power off retries.
    r.qmp.monitorReply = "";
    const again = await r.manager.requestPower(false).done;
    expect(again.power).toBe("off");
    expect(again.suspendedServices).toEqual([]);
  });

  test("a unit that won't start again keeps the rest of the list in error", async () => {
    const r = make();
    r.host.active.add("llama-router.service");
    r.host.active.add("d1.service");
    await r.manager.requestPower(true).done;
    r.host.fail = (c) => (c[2] === "start" && c[3] === "llama-router.service" ? "unit masked" : null);
    const final = await r.manager.requestPower(false).done;
    expect(final.power).toBe("error");
    expect(final.suspendedServices).toEqual(["llama-router.service"]);
    expect(r.host.active.has("d1.service")).toBe(true);
    r.host.fail = null;
    expect((await r.manager.requestPower(false).done).power).toBe("off");
    expect(r.host.active.has("llama-router.service")).toBe(true);
  });

  test("off when already off does nothing", async () => {
    const r = make();
    const { state, done } = r.manager.requestPower(false);
    expect(state.power).toBe("off");
    await done;
    expect(r.host.commands).toEqual([]);
  });

  test("a power on requested during saving runs afterwards", async () => {
    const r = make();
    await on(r);
    const off = r.manager.requestPower(false);
    const again = r.manager.requestPower(true);
    expect(again.state.power).toBe("saving");
    expect((await off.done).power).toBe("off");
    expect((await again.done).power).toBe("on");
  });
});

describe("snapshot invalidation", () => {
  test("deletes the saved snapshot through podman when the size changed", async () => {
    const r = make();
    await r.manager.requestPower(true).done;
    await r.manager.requestPower(false).done;
    // A second manager over the same directory, configured with more RAM.
    const bigger = make({ dir: r.dir, memoryMiB: 8192 }, { runner: r.host.run });
    expect(bigger.manager.state().hasSavedState).toBe(true);
    await bigger.manager.requestPower(true).done;
    const podman = r.host.commands.find((c) => c[0] === "podman")!;
    expect(podman).toEqual([
      "podman", "run", "--rm", "-v", `${r.dir}:/computer:Z`, "localhost/claude-computer:latest",
      "qemu-img", "snapshot", "-d", "saved", "/computer/disk.qcow2",
    ]);
    // podman ran while the unit was stopped, before the second start.
    const at = r.host.commands.indexOf(podman);
    const starts = r.host.commands.map((c, i) => (c[2] === "start" && c[3] === "claude-computer.service" ? i : -1)).filter((i) => i >= 0);
    expect(starts).toHaveLength(2);
    expect(at).toBeGreaterThan(starts[0]!);
    expect(at).toBeLessThan(starts[1]!);
    expect(bigger.manager.state().hasSavedState).toBe(false);
    expect(stateFile(bigger)).toMatchObject({ memoryMiB: 8192 });
  });

  test("keeps the snapshot when the size is the same, and when there is none", async () => {
    const r = make();
    await r.manager.requestPower(true).done;
    await r.manager.requestPower(false).done;
    await r.manager.requestPower(true).done;
    expect(r.host.commands.some((c) => c[0] === "podman")).toBe(false);
  });

  test("a snapshot that's already gone isn't an error", async () => {
    const r = make();
    await r.manager.requestPower(true).done;
    await r.manager.requestPower(false).done;
    const m = make({ dir: r.dir, cpus: 2 }, { runner: async (c) => (c[0] === "podman" ? { code: 1, stdout: "", stderr: "Could not find snapshot 'saved'" } : r.host.run(c)) });
    expect((await m.manager.requestPower(true).done).power).toBe("on");
  });

  test("a real podman failure is an error", async () => {
    const r = make();
    await r.manager.requestPower(true).done;
    await r.manager.requestPower(false).done;
    const m = make({ dir: r.dir, cpus: 2 }, { runner: async (c) => (c[0] === "podman" ? { code: 125, stdout: "", stderr: "image not found" } : r.host.run(c)) });
    const final = await m.manager.requestPower(true).done;
    expect(final.power).toBe("error");
    expect(final.error).toContain("image not found");
  });
});

describe("start-up", () => {
  test("restores units a crashed run left stopped", async () => {
    const r = make();
    writeFileSync(join(r.dir, "state.json"), JSON.stringify({ restore: ["d1.service"], hasSavedState: true, memoryMiB: 5120, cpus: 4, history: [] }));
    const m = make({ dir: r.dir }, { runner: r.host.run });
    await m.manager.start();
    expect(r.host.active.has("d1.service")).toBe(true);
    expect(m.manager.state().suspendedServices).toEqual([]);
    expect(m.manager.state().power).toBe("off");
    expect(stateFile(m).restore).toEqual([]);
  });

  test("a failed restore at start-up is an error that keeps the list", async () => {
    const r = make();
    writeFileSync(join(r.dir, "state.json"), JSON.stringify({ restore: ["d1.service"] }));
    r.host.fail = (c) => (c[2] === "start" ? "boom" : null);
    const m = make({ dir: r.dir }, { runner: r.host.run });
    await m.manager.start();
    expect(m.manager.state()).toMatchObject({ power: "error", suspendedServices: ["d1.service"] });
  });

  test("adopts a unit that's still running and leaves the list alone", async () => {
    const r = make();
    writeFileSync(join(r.dir, "state.json"), JSON.stringify({ restore: ["d1.service"] }));
    r.host.active.add("claude-computer.service");
    const m = make({ dir: r.dir }, { runner: r.host.run });
    await m.manager.start();
    expect(m.manager.state()).toMatchObject({ power: "on", suspendedServices: ["d1.service"] });
    expect(r.host.verbs("start")).toEqual([]);
  });

  test("does nothing when the feature is off", async () => {
    const r = make({ enabled: false });
    await r.manager.start();
    expect(r.host.commands).toEqual([]);
  });
});

describe("screenshots", () => {
  test("take a PNG through QMP at the container path and read it from the host path", async () => {
    const r = make();
    await r.manager.requestPower(true).done;
    const png = await r.manager.screenshot();
    expect(Array.from(png)).toEqual(Array.from(PNG));
    expect(r.qmp.dumps[0]).toMatch(/^\/computer\/run\/shot-\d+\.png$/);
    expect(existsSync(join(r.dir, "run", r.qmp.dumps[0]!.split("/").pop()!))).toBe(false); // cleaned up
  });
  test("refuse with a message that names the power tool when off", async () => {
    const r = make();
    await expect(r.manager.screenshot()).rejects.toThrow(/power tool/);
  });
});

describe("activity and idle auto-off", () => {
  test("touch updates the last activity and publishes at most every few seconds", async () => {
    const r = make();
    await r.manager.requestPower(true).done;
    const before = r.states.length;
    r.clock.now += 1000;
    r.manager.touch();
    r.manager.touch();
    expect(r.states.length).toBe(before);
    expect(r.manager.state().lastActiveAt).toBe(new Date(r.clock.now).toISOString());
    r.clock.now += 6000;
    r.manager.touch();
    expect(r.states.length).toBe(before + 1);
  });

  test("touch while off does nothing", () => {
    const r = make();
    r.manager.touch();
    expect(r.manager.state().lastActiveAt).toBeNull();
  });

  test("checkIdle powers off after the idle time and not before", async () => {
    const r = make({ idleMinutes: 10 });
    await r.manager.requestPower(true).done;
    r.clock.now += 9 * 60_000;
    expect(r.manager.checkIdle()).toBe(false);
    r.manager.touch();
    r.clock.now += 9 * 60_000;
    expect(r.manager.checkIdle()).toBe(false);
    r.clock.now += 2 * 60_000;
    expect(r.manager.checkIdle()).toBe(true);
    expect(r.manager.state().power).toBe("saving");
    await Bun.sleep(20);
    await r.manager.requestPower(false).done;
    expect(r.manager.state().power).toBe("off");
  });

  test("a viewer holds off auto-off, hides autoOffAt, and leaving restarts the clock", async () => {
    const r = make({ idleMinutes: 10 });
    await r.manager.requestPower(true).done;
    const detach = r.manager.addViewer(() => {});
    expect(r.manager.state()).toMatchObject({ viewers: 1, autoOffAt: null });
    r.clock.now += 60 * 60_000;
    expect(r.manager.checkIdle()).toBe(false);
    detach();
    detach(); // A second call does nothing.
    expect(r.manager.state().viewers).toBe(0);
    expect(r.manager.state().autoOffAt).toBe(new Date(r.clock.now + 10 * 60_000).toISOString());
    expect(r.manager.checkIdle()).toBe(false);
  });

  test("idleMinutes 0 disables auto-off", async () => {
    const r = make({ idleMinutes: 0 });
    await r.manager.requestPower(true).done;
    expect(r.manager.state().autoOffAt).toBeNull();
    r.clock.now += 1e10;
    expect(r.manager.checkIdle()).toBe(false);
  });
});
