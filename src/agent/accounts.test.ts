import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../db/index.ts";
import { Store } from "../db/store.ts";
import {
  AccountManager,
  buildEnv,
  copyTranscript,
  encodeCwd,
  parseRateLimitInfo,
  transcriptPath,
  turnCost,
} from "./accounts.ts";

const tmp = () => realpathSync(mkdtempSync(join(tmpdir(), "cb-acc-")));

describe("transcript path", () => {
  test("replaces every non-alphanumeric character with a dash", () => {
    expect(encodeCwd("/var/home/ifkash/claude-bot-spike/workspace")).toBe(
      "-var-home-ifkash-claude-bot-spike-workspace",
    );
  });

  test("resolves symlinks before encoding", () => {
    const root = tmp();
    mkdirSync(join(root, "real"));
    symlinkSync(join(root, "real"), join(root, "link"));
    expect(encodeCwd(join(root, "link"))).toBe(encodeCwd(join(root, "real")));
  });

});

describe("env per account", () => {
  const base = {
    PATH: "/bin",
    ANTHROPIC_API_KEY: "k",
    ANTHROPIC_AUTH_TOKEN: "t",
    CLAUDE_CODE_OAUTH_TOKEN: "o",
    CLAUDE_CONFIG_DIR: "/elsewhere",
  };
  const cfg = { personalConfigDir: "/home/me/.claude-personal" };

  test("personal sets CLAUDE_CONFIG_DIR and drops credentials", () => {
    const env = buildEnv("personal", cfg, base);
    expect(env.CLAUDE_CONFIG_DIR).toBe("/home/me/.claude-personal");
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
    expect(env.PATH).toBe("/bin");
  });

  test("work leaves CLAUDE_CONFIG_DIR unset", () => {
    const env = buildEnv("work", cfg, base);
    expect("CLAUDE_CONFIG_DIR" in env).toBe(false);
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
  });

  test("does not mutate the base environment", () => {
    buildEnv("work", cfg, base);
    expect(base.ANTHROPIC_API_KEY).toBe("k");
  });
});

describe("quota parsing", () => {
  const event = {
    status: "allowed",
    resetsAt: 1795726200,
    rateLimitType: "five_hour",
    overageStatus: "rejected",
    isUsingOverage: false,
    unifiedWindows: {
      five_hour: { utilization: 0, resetsAt: 1795726200, status: "allowed" },
      seven_day: { utilization: 0.48, resetsAt: 1796050800, status: "allowed" },
    },
  };

  test("reads the verified event", () => {
    const q = parseRateLimitInfo(event)!;
    expect(q.status).toBe("allowed");
    expect(q.rateLimitType).toBe("five_hour");
    expect(q.resetsAt).toBe(1795726200);
    expect(q.windows.seven_day).toEqual({ utilization: 0.48, resetsAt: 1796050800, status: "allowed" });
    expect(Object.keys(q.windows)).toEqual(["five_hour", "seven_day"]);
  });

  test("falls back to top-level fields without unifiedWindows", () => {
    const q = parseRateLimitInfo({ status: "allowed_warning", rateLimitType: "seven_day", utilization: 0.9, resetsAt: 5 })!;
    expect(q.windows.seven_day).toEqual({ utilization: 0.9, resetsAt: 5, status: "allowed_warning" });
  });

  test("ignores malformed windows and unknown statuses", () => {
    expect(parseRateLimitInfo({ status: "weird" })).toBeNull();
    expect(parseRateLimitInfo(null)).toBeNull();
    const q = parseRateLimitInfo({ status: "rejected", unifiedWindows: { five_hour: "nope", x: { utilization: "a" } } })!;
    expect(q.windows.five_hour).toBeUndefined();
    expect(q.windows.x).toEqual({ utilization: 0, resetsAt: undefined, status: "allowed" });
  });

  test("AccountManager stores state and clears rejection after the reset", () => {
    const store = new Store(openDb(":memory:"));
    let now = 1_000_000;
    const changes: number[] = [];
    const mgr = new AccountManager(store, { personalConfigDir: "/x", workConfigDir: "/y" }, () => changes.push(1), () => now);
    mgr.applyRateLimit("personal", { status: "rejected", resetsAt: 2000, rateLimitType: "five_hour" });
    expect(mgr.state("personal").status).toBe("rejected");
    now = 2_000_001;
    expect(mgr.state("personal").status).toBe("unknown");
    mgr.applyRateLimit("work", event);
    expect(mgr.state("work").windows.seven_day?.utilization).toBe(0.48);
    expect(changes.length).toBe(2);
  });
});

describe("cost difference", () => {


  test("treats a smaller total as a counter reset", () => {
    expect(turnCost(5, 0.3)).toBeCloseTo(0.3);
  });
});

describe("copyTranscript", () => {
  test("copies between account config dirs", () => {
    const root = tmp();
    const cfg = {
      personalConfigDir: join(root, "personal"),
      workConfigDir: join(root, "work"),
      workspaceDir: join(root, "ws"),
    };
    mkdirSync(cfg.workspaceDir);
    const src = transcriptPath(cfg.personalConfigDir, cfg.workspaceDir, "abc");
    mkdirSync(join(src, ".."), { recursive: true });
    writeFileSync(src, "line\n");
    expect(copyTranscript(cfg, "personal", "work", "abc")).toBe(true);
    const dst = transcriptPath(cfg.workConfigDir, cfg.workspaceDir, "abc");
    expect(existsSync(dst)).toBe(true);
    expect(readFileSync(dst, "utf8")).toBe("line\n");
    expect(copyTranscript(cfg, "personal", "work", "missing")).toBe(false);
  });

  test("copies between working folders on the same account", () => {
    const root = tmp();
    const cfg = {
      personalConfigDir: join(root, "personal"),
      workConfigDir: join(root, "work"),
      workspaceDir: join(root, "ws"),
    };
    const app = join(root, "app");
    mkdirSync(cfg.workspaceDir);
    mkdirSync(app);
    const src = transcriptPath(cfg.personalConfigDir, cfg.workspaceDir, "abc");
    mkdirSync(join(src, ".."), { recursive: true });
    writeFileSync(src, "line\n");
    expect(copyTranscript(cfg, "personal", "personal", "abc", cfg.workspaceDir, app)).toBe(true);
    expect(readFileSync(transcriptPath(cfg.personalConfigDir, app, "abc"), "utf8")).toBe("line\n");
    // The same folder and account is already in place.
    expect(copyTranscript(cfg, "personal", "personal", "abc", app)).toBe(true);
  });
});

describe("buildEnv", () => {
  test("drops server secrets and keeps ordinary variables", () => {
    const env = buildEnv("work", { personalConfigDir: "/p" }, {
      PATH: "/usr/bin",
      HOME: "/home/u",
      LANG: "en_US.UTF-8",
      GOOGLE_OAUTH_CLIENT_ID: "id",
      GOOGLE_OAUTH_CLIENT_SECRET: "s",
      GITHUB_OAUTH_CLIENT_SECRET: "s",
      VAPID_PRIVATE_KEY: "k",
      EXA_API_KEY: "k",
      SOME_API_KEY: "k",
      GH_TOKEN: "t",
      ANTHROPIC_API_KEY: "k",
    });
    expect(env).toEqual({ PATH: "/usr/bin", HOME: "/home/u", LANG: "en_US.UTF-8" });
  });
});
