import { describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Query } from "@anthropic-ai/claude-agent-sdk";
import { loadConfig } from "../config.ts";
import { openDb } from "../db/index.ts";
import { Store } from "../db/store.ts";
import { AccountManager } from "./accounts.ts";
import type { QueryFn } from "./session.ts";
import { UsageRefresher, parseUsage } from "./usage.ts";

const dir = () => realpathSync(mkdtempSync(join(tmpdir(), "cb-usage-")));

const answer = (five: number | null, week: number | null) => ({
  rate_limits_available: true,
  rate_limits: {
    five_hour: five === null ? null : { utilization: five, resets_at: "2026-11-27T15:00:00Z" },
    seven_day: week === null ? null : { utilization: week, resets_at: "2026-12-01T09:00:00Z" },
  },
});

interface FakeOptions {
  usage?: () => Promise<unknown>;
  noMethod?: boolean;
}

function setup(opts: FakeOptions = {}, extra: { timeoutMs?: number; idle?: boolean } = {}) {
  const cfg = loadConfig({ DATA_DIR: dir(), WORKSPACE_DIR: dir(), HOME: dir() });
  const store = new Store(openDb(":memory:"));
  const broadcasts: number[] = [];
  const accounts = new AccountManager(store, cfg, (l) => broadcasts.push(l.length));
  let clock = 1_000_000;
  const started: { env?: Record<string, string | undefined>; cwd?: string }[] = [];
  const calls = { usage: 0, closed: 0 };
  const fakeQuery = {
    close: () => {
      calls.closed++;
    },
    ...(opts.noMethod
      ? {}
      : {
          usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: () => {
            calls.usage++;
            return (opts.usage ?? (() => Promise.resolve(answer(42, 10))))();
          },
        }),
  } as unknown as Query;
  const queryFn: QueryFn = ({ options }) => {
    started.push({ env: options?.env, cwd: options?.cwd });
    return fakeQuery;
  };
  const refresher = new UsageRefresher({
    cfg,
    accounts,
    idleQuery: () => (extra.idle ? fakeQuery : null),
    queryFn,
    timeoutMs: extra.timeoutMs ?? 200,
    now: () => clock,
  });
  return { cfg, accounts, refresher, started, calls, broadcasts, advance: (ms: number) => (clock += ms) };
}

describe("parseUsage", () => {
  test("converts percentages to fractions and ISO times to Unix seconds", () => {
    const w = parseUsage(answer(42, 100))!;
    expect(w.five_hour).toEqual({ utilization: 0.42, resetsAt: Date.parse("2026-11-27T15:00:00Z") / 1000, status: "allowed" });
    expect(w.seven_day!.utilization).toBe(1);
    expect(w.seven_day!.status).toBe("rejected");
  });

  test("skips null windows and returns null when nothing is usable", () => {
    expect(Object.keys(parseUsage(answer(5, null))!)).toEqual(["five_hour"]);
    expect(parseUsage(answer(null, null))).toBeNull();
    expect(parseUsage({ rate_limits_available: false, rate_limits: null })).toBeNull();
    expect(parseUsage(undefined)).toBeNull();
  });
});

describe("UsageRefresher", () => {
  test("stores the windows, broadcasts, and closes the short-lived query", async () => {
    const t = setup();
    const state = await t.refresher.refresh("personal");
    expect(state.windows.five_hour!.utilization).toBeCloseTo(0.42);
    expect(state.windows.seven_day!.utilization).toBeCloseTo(0.1);
    expect(state.status).toBe("allowed");
    expect(t.broadcasts.length).toBe(1);
    expect(t.calls.closed).toBe(1);
    expect(t.started[0]!.cwd).toBe(t.cfg.workspaceDir);
    expect(t.started[0]!.env!.CLAUDE_CONFIG_DIR).toBe(t.cfg.personalConfigDir);
  });

  test("reuses an idle live query and does not close it", async () => {
    const t = setup({}, { idle: true });
    await t.refresher.refresh("work");
    expect(t.started.length).toBe(0);
    expect(t.calls.usage).toBe(1);
    expect(t.calls.closed).toBe(0);
  });

  test("leaves stored data alone when the method is missing", async () => {
    const t = setup({ noMethod: true });
    const state = await t.refresher.refresh("personal");
    expect(state.windows).toEqual({});
    expect(t.broadcasts.length).toBe(0);
    expect(t.calls.closed).toBe(1);
  });

  test("leaves stored data alone when the call throws", async () => {
    const t = setup({ usage: () => Promise.reject(new Error("boom")) });
    const state = await t.refresher.refresh("personal");
    expect(state.windows).toEqual({});
    expect(t.calls.closed).toBe(1);
  });

  test("leaves stored data alone when rate limits are not available", async () => {
    const t = setup({ usage: () => Promise.resolve({ rate_limits_available: false, rate_limits: null }) });
    expect((await t.refresher.refresh("personal")).windows).toEqual({});
  });

  test("gives up after the timeout and closes the query", async () => {
    const t = setup({ usage: () => new Promise(() => {}) }, { timeoutMs: 30 });
    const state = await t.refresher.refresh("personal");
    expect(state.windows).toEqual({});
    expect(t.calls.closed).toBe(1);
  });

  test("shares one refresh between concurrent calls", async () => {
    const t = setup({ usage: () => Bun.sleep(20).then(() => answer(1, 2)) });
    await Promise.all([t.refresher.refresh("personal"), t.refresher.refresh("personal")]);
    expect(t.calls.usage).toBe(1);
  });

  test("throttles to once per 2 minutes per account", async () => {
    const t = setup();
    await t.refresher.refresh("personal");
    await t.refresher.refresh("personal");
    expect(t.calls.usage).toBe(1);
    await t.refresher.refresh("work");
    expect(t.calls.usage).toBe(2);
    t.advance(120_001);
    await t.refresher.refresh("personal");
    expect(t.calls.usage).toBe(3);
  });

  test("keeps an earlier warning while the same window runs, and clears a rejection after a reset", async () => {
    const t = setup({ usage: () => Promise.resolve(answer(80, 10)) });
    const resetsAt = Date.parse("2026-11-27T15:00:00Z") / 1000;
    t.accounts.applyRateLimit("personal", {
      status: "allowed_warning",
      rateLimitType: "five_hour",
      resetsAt,
      utilization: 0.75,
      unifiedWindows: { five_hour: { utilization: 0.75, resetsAt, status: "allowed_warning" } },
    });
    const state = await t.refresher.refresh("personal");
    expect(state.windows.five_hour!.status).toBe("allowed_warning");
    expect(state.status).toBe("allowed_warning");
    expect(state.windows.seven_day!.status).toBe("allowed");

    t.accounts.markRejected("work", resetsAt);
    t.advance(1);
    const work = await t.refresher.refresh("work");
    expect(work.status).toBe("allowed");
  });

  test("marks the account rejected when a main window is full", async () => {
    const t = setup({ usage: () => Promise.resolve(answer(100, 30)) });
    const state = await t.refresher.refresh("personal");
    expect(state.status).toBe("rejected");
    expect(state.resetsAt).toBe(Date.parse("2026-11-27T15:00:00Z") / 1000);
  });
});
