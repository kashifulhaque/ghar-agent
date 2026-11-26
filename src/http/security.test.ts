import { describe, expect, test } from "bun:test";
import { loadConfig } from "../config.ts";
import { mkdtempSync, statSync } from "node:fs";
import { openDb } from "../db/index.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clientIp, isAllowedPushEndpoint, originAllowed, requestOriginOk } from "./security.ts";

const cfg = { publicOrigin: "https://bot.ifkash.dev" };
const req = (method: string, origin?: string) =>
  new Request("https://bot.ifkash.dev/api/x", { method, headers: origin ? { origin } : {} });

describe("origin check", () => {
  test("requires an exact match", () => {
    expect(originAllowed("https://bot.ifkash.dev", cfg)).toBe(true);
    expect(originAllowed("https://bot.ifkash.dev.evil.com", cfg)).toBe(false);
    expect(originAllowed("http://bot.ifkash.dev", cfg)).toBe(false);
    expect(originAllowed(null, cfg)).toBe(false);
  });

  test("applies to state-changing methods only", () => {
    expect(requestOriginOk(req("GET"), cfg)).toBe(true);
    expect(requestOriginOk(req("POST"), cfg)).toBe(false);
    expect(requestOriginOk(req("POST", "https://evil.example"), cfg)).toBe(false);
    expect(requestOriginOk(req("PATCH", cfg.publicOrigin), cfg)).toBe(true);
    expect(requestOriginOk(req("DELETE"), cfg)).toBe(false);
  });
});

describe("config", () => {
  const dir = () => mkdtempSync(join(tmpdir(), "cb-cfg-"));
  const base = () => ({ DATA_DIR: dir(), WORKSPACE_DIR: dir(), HOME: dir() });

  test("DEV_NO_AUTH works only for loopback host and localhost origin", () => {
    const ok = loadConfig({ ...base(), DEV_NO_AUTH: "1", HOST: "127.0.0.1", PUBLIC_ORIGIN: "http://localhost:8787" });
    expect(ok.devNoAuth).toBe(true);
    expect(ok.cookieName).toBe("cb_session");
    expect(ok.secureCookies).toBe(false);
    expect(() => loadConfig({ ...base(), DEV_NO_AUTH: "1", HOST: "0.0.0.0", PUBLIC_ORIGIN: "http://localhost:8787" })).toThrow(/DEV_NO_AUTH/);
    expect(() => loadConfig({ ...base(), DEV_NO_AUTH: "1", HOST: "127.0.0.1" })).toThrow(/DEV_NO_AUTH/);
  });

  test("defaults use the host cookie prefix", () => {
    const c = loadConfig(base());
    expect(c.cookieName).toBe("__Host-cb_session");
    expect(c.port).toBe(8787);
    expect(c.maxLiveQueries).toBe(4);
    expect(c.personalConfigDir.endsWith(".claude-personal")).toBe(true);
  });

  test("DEV_NO_AUTH compares the parsed host and refuses production", () => {
    const e = (o: Record<string, string>) => ({ ...base(), DEV_NO_AUTH: "1", HOST: "127.0.0.1", ...o });
    expect(() => loadConfig(e({ PUBLIC_ORIGIN: "http://localhost.evil.com" }))).toThrow(/DEV_NO_AUTH/);
    expect(() => loadConfig(e({ PUBLIC_ORIGIN: "http://127.0.0.1.evil.com:8787" }))).toThrow(/DEV_NO_AUTH/);
    expect(() => loadConfig(e({ PUBLIC_ORIGIN: "https://localhost:8787" }))).toThrow(/DEV_NO_AUTH/);
    expect(() => loadConfig(e({ PUBLIC_ORIGIN: "http://localhost@evil.com" }))).toThrow(/DEV_NO_AUTH/);
    expect(loadConfig(e({ PUBLIC_ORIGIN: "http://127.0.0.1:8787" })).devNoAuth).toBe(true);
    expect(() => loadConfig(e({ PUBLIC_ORIGIN: "http://localhost:8787", NODE_ENV: "production" }))).toThrow(/production/);
  });

  test("creates the data folder as 0700 and the database as 0600", () => {
    const env = base();
    const c = loadConfig(env);
    expect(statSync(c.dataDir).mode & 0o777).toBe(0o700);
    const dbPath = join(c.dataDir, "bot.sqlite");
    openDb(dbPath).close();
    expect(statSync(dbPath).mode & 0o777).toBe(0o600);
    expect(statSync(join(c.dataDir, "vapid.json")).mode & 0o777).toBe(0o600);
  });

  test("generates VAPID keys once and reuses them", () => {
    const env = base();
    const a = loadConfig(env);
    const b = loadConfig(env);
    expect(a.vapid.publicKey).toBeTruthy();
    expect(b.vapid.publicKey).toBe(a.vapid.publicKey);
  });
});

describe("client IP for rate limiting", () => {
  test("trusts X-Forwarded-For only from a loopback peer", () => {
    expect(clientIp("127.0.0.1", "203.0.113.5, 10.0.0.1")).toBe("203.0.113.5");
    expect(clientIp("::1", "203.0.113.5")).toBe("203.0.113.5");
    expect(clientIp("::ffff:127.0.0.1", " 198.51.100.7 ")).toBe("198.51.100.7");
    expect(clientIp("192.0.2.9", "203.0.113.5")).toBe("192.0.2.9");
    expect(clientIp("127.0.0.1", null)).toBe("127.0.0.1");
    expect(clientIp(undefined, "203.0.113.5")).toBe("unknown");
  });
});

describe("push endpoints", () => {
  test("accepts only HTTPS endpoints on known push hosts", () => {
    for (const ok of [
      "https://web.push.apple.com/abc",
      "https://fcm.googleapis.com/fcm/send/x",
      "https://android.googleapis.com/gcm/send/x",
      "https://updates.push.services.mozilla.com/wpush/v2/x",
      "https://db5p.notify.windows.com/?token=x",
    ]) expect(isAllowedPushEndpoint(ok)).toBe(true);
    for (const bad of [
      "http://web.push.apple.com/abc",
      "https://evil.example/x",
      "https://web.push.apple.com.evil.example/x",
      "https://user@web.push.apple.com/x",
      "https://notify.windows.com.evil.example/",
      "https://169.254.169.254/",
      "not a url",
    ]) expect(isAllowedPushEndpoint(bad)).toBe(false);
  });
});
