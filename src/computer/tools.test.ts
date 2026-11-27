import { afterEach, describe, expect, test } from "bun:test";
import type { PermissionResult } from "@anthropic-ai/claude-agent-sdk";
import { approvalTitle } from "../agent/permissions.ts";
import { computerAutoAllow, computerTitle } from "./approval.ts";
import { PNG, type Rig, rig } from "./testing.ts";
import { COMPUTER_ALLOWED_TOOLS, capShellOutput, computerHandlers, computerOptions, toAction } from "./tools.ts";

const rigs: Rig[] = [];
afterEach(async () => {
  for (const r of rigs.splice(0)) {
    await r.manager.shutdown();
    r.cleanup();
  }
});

function setup(over: Parameters<typeof rig>[0] = {}) {
  const r = rig(over);
  rigs.push(r);
  const asked: { tool: string; input: Record<string, unknown> }[] = [];
  let decision: PermissionResult = { behavior: "allow", updatedInput: {} };
  const broker = {
    request: async (_c: string, tool: string, input: Record<string, unknown>) => {
      asked.push({ tool, input });
      return decision;
    },
  };
  const deps = { manager: r.manager, broker, conversationId: "c1", settleMs: 0, sleep: async () => {}, suspendUnits: r.cfg.suspendUnits };
  return { r, asked, h: computerHandlers(deps), deps, deny: (m: string) => (decision = { behavior: "deny", message: m }) };
}

describe("approval rules", () => {
  test("screenshot, status, and power on skip the broker's card; everything else asks", () => {
    expect(computerAutoAllow("mcp__computer__computer", { action: "screenshot" })).toBe(true);
    expect(computerAutoAllow("mcp__computer__computer", { action: "left_click", coordinate: [1, 1] })).toBe(false);
    expect(computerAutoAllow("mcp__computer__computer", { action: "wait", duration: 1 })).toBe(false);
    expect(computerAutoAllow("mcp__computer__status", {})).toBe(true);
    expect(computerAutoAllow("mcp__computer__power", { on: true })).toBe(true); // the handler asks
    expect(computerAutoAllow("mcp__computer__power", { on: false })).toBe(false);
    expect(computerAutoAllow("mcp__computer__shell", { command: "ls" })).toBe(false);
    expect(computerAutoAllow("mcp__other__computer", { action: "screenshot" })).toBe(false);
    expect(computerAutoAllow("Bash", { action: "screenshot" })).toBe(false);
  });
  test("card titles", () => {
    expect(approvalTitle("mcp__computer__power", { on: true })).toBe("Turn the computer on");
    expect(approvalTitle("mcp__computer__power", { on: false })).toMatch(/off/);
    expect(approvalTitle("mcp__computer__shell", { command: "ls -la" })).toBe("Computer shell: ls -la");
    expect(approvalTitle("mcp__computer__computer", { action: "left_click", coordinate: [10, 20] })).toBe("Computer: left_click at (10, 20)");
    expect(approvalTitle("mcp__computer__computer", { action: "type", text: "hello" })).toBe('Computer: type "hello"');
    expect(computerTitle("Bash", {})).toBeNull();
  });
  test("only status is in allowedTools", () => {
    expect(COMPUTER_ALLOWED_TOOLS).toEqual(["mcp__computer__status"]);
  });
});

describe("computerOptions", () => {
  test("loads only when the computer is enabled", () => {
    const on = setup();
    const opts = computerOptions(on.deps)!;
    expect(Object.keys(opts.mcpServers)).toEqual(["computer"]);
    expect(opts.append).toContain("mcp__computer__power");
    expect(computerOptions(null)).toBeNull();
    const off = setup({ enabled: false });
    expect(computerOptions(off.deps)).toBeNull();
    const noDisk = rig({}, {}, false);
    rigs.push(noDisk);
    expect(computerOptions({ ...on.deps, manager: noDisk.manager })).toBeNull();
  });
});

describe("toAction", () => {
  const base = { action: "left_click" } as never;
  test("checks the fields each action needs", () => {
    expect(() => toAction(base)).toThrow(/coordinate/);
    expect(() => toAction({ action: "type" } as never)).toThrow(/text/);
    expect(() => toAction({ action: "scroll", coordinate: [1, 1] } as never)).toThrow(/scroll_direction/);
    expect(() => toAction({ action: "left_click_drag", coordinate: [1, 1] } as never)).toThrow(/start_coordinate/);
    expect(toAction({ action: "wait", duration: 1 } as never)).toEqual({ action: "wait", duration: 1 });
    expect(toAction({ action: "scroll", coordinate: [1, 2], scroll_direction: "up" } as never)).toEqual({ action: "scroll", coordinate: [1, 2], scroll_direction: "up" });
  });
});

describe("power tool", () => {
  test("on asks first, then waits until the computer is on", async () => {
    const t = setup();
    const res = await t.h.power({ on: true });
    expect(res.isError).toBeUndefined();
    expect(res.content[0]).toMatchObject({ type: "text", text: expect.stringContaining("on") });
    expect(t.asked).toEqual([{ tool: "mcp__computer__power", input: { on: true, stops_services_while_on: ["llama-router.service", "d1.service"] } }]);
    expect(t.r.manager.state().power).toBe("on");
  });
  test("a denied power on never starts anything", async () => {
    const t = setup();
    t.deny("The user denied this request.");
    const res = await t.h.power({ on: true });
    expect(res.isError).toBe(true);
    expect(t.r.host.commands).toEqual([]);
  });
  test("already on skips the ask", async () => {
    const t = setup();
    await t.h.power({ on: true });
    t.asked.length = 0;
    expect((await t.h.power({ on: true })).content[0]).toMatchObject({ text: "The computer is already on." });
    expect(t.asked).toEqual([]);
  });
  test("off doesn't ask itself (the mode decides) and saves", async () => {
    const t = setup();
    await t.h.power({ on: true });
    t.asked.length = 0;
    const res = await t.h.power({ on: false });
    expect(res.isError).toBeUndefined();
    expect(t.asked).toEqual([]);
    expect(t.r.manager.state().power).toBe("off");
  });
  test("a failed transition is an error result", async () => {
    const t = setup();
    t.r.host.fail = (c) => (c[2] === "start" ? "Failed to start" : null);
    const res = await t.h.power({ on: true });
    expect(res.isError).toBe(true);
    expect(JSON.stringify(res.content)).toContain("Failed to start");
  });
});

describe("computer tool", () => {
  test("when off, tells the model to use the power tool", async () => {
    const t = setup();
    for (const a of [{ action: "screenshot" }, { action: "left_click", coordinate: [1, 1] }]) {
      const res = await t.h.computer(a as never);
      expect(res.isError).toBe(true);
      expect(JSON.stringify(res.content)).toMatch(/power tool/);
    }
    const sh = await t.h.shell({ command: "ls" });
    expect(sh.isError).toBe(true);
    expect(JSON.stringify(sh.content)).toMatch(/power tool/);
  });
  test("screenshot returns an image content block", async () => {
    const t = setup();
    await t.h.power({ on: true });
    const res = await t.h.computer({ action: "screenshot" } as never);
    expect(res.content).toHaveLength(1);
    expect(res.content[0]).toEqual({ type: "image", data: Buffer.from(PNG).toString("base64"), mimeType: "image/png" });
  });
  test("a click sends input and returns text plus a screenshot", async () => {
    const t = setup();
    await t.h.power({ on: true });
    const res = await t.h.computer({ action: "left_click", coordinate: [640, 400] } as never);
    expect(res.content.map((c) => c.type)).toEqual(["text", "image"]);
    expect(t.r.qmp.inputs.length).toBeGreaterThan(0);
  });
  test("wait returns without a screenshot pause but still a screenshot", async () => {
    const t = setup();
    await t.h.power({ on: true });
    const res = await t.h.computer({ action: "wait", duration: 1 } as never);
    expect(res.content.map((c) => c.type)).toEqual(["text", "image"]);
    expect(t.r.qmp.inputs).toEqual([]);
  });
  test("a bad key is an error and sends nothing", async () => {
    const t = setup();
    await t.h.power({ on: true });
    const res = await t.h.computer({ action: "key", text: "ctrl+Bogus" } as never);
    expect(res.isError).toBe(true);
    expect(t.r.qmp.inputs).toEqual([]);
  });
  test("calls count as activity", async () => {
    const t = setup();
    await t.h.power({ on: true });
    t.r.clock.now += 120_000;
    await t.h.computer({ action: "screenshot" } as never);
    expect(t.r.manager.state().lastActiveAt).toBe(new Date(t.r.clock.now).toISOString());
  });
});

describe("shell tool", () => {
  test("runs through timeout and runuser with the display set", async () => {
    const t = setup();
    await t.h.power({ on: true });
    t.r.qga.result = { exitCode: 0, signal: null, stdout: "hi\n", stderr: "", stdoutTruncated: false, stderrTruncated: false };
    const res = await t.h.shell({ command: "echo hi", timeout_seconds: 30 });
    expect(res.isError).toBeUndefined();
    expect(JSON.stringify(res.content)).toContain("exit code: 0");
    const run = t.r.qga.runs.at(-1)!;
    expect(run.path).toBe("/usr/bin/timeout");
    expect(run.opts!.args).toEqual(["-k", "5", "30", "/usr/sbin/runuser", "-l", "agent", "-c", "export DISPLAY=:0; echo hi"]);
    expect(run.opts!.timeoutMs).toBe(60_000);
  });
  test("defaults to 120 s", async () => {
    const t = setup();
    await t.h.power({ on: true });
    await t.h.shell({ command: "true" });
    expect(t.r.qga.runs.at(-1)!.opts!.args![2]).toBe("120");
  });
  test("a non-zero exit is an error result with both streams, and 124 says it timed out", async () => {
    const t = setup();
    await t.h.power({ on: true });
    t.r.qga.result = { exitCode: 124, signal: null, stdout: "out", stderr: "err", stdoutTruncated: false, stderrTruncated: false };
    const res = await t.h.shell({ command: "sleep 999", timeout_seconds: 1 });
    expect(res.isError).toBe(true);
    const body = JSON.stringify(res.content);
    expect(body).toContain("timed out after 1 s");
    expect(body).toContain("stdout");
    expect(body).toContain("stderr");
  });
  test("caps long output, keeping the start and the end", () => {
    const s = `${"a".repeat(100)}${"b".repeat(100)}`;
    const out = capShellOutput(s, 50);
    expect(out.startsWith("a".repeat(20))).toBe(true);
    expect(out.endsWith("b".repeat(30))).toBe(true);
    expect(out).toContain("150 characters cut");
    expect(capShellOutput("short", 50)).toBe("short");
  });
});
