import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../config.ts";
import { createApp } from "../server.ts";

const dir = () => realpathSync(mkdtempSync(join(tmpdir(), "cb-conn-")));
const ORIGIN = "http://localhost:8787";
const dataDir = dir();

const fakeFetch = (async (input: RequestInfo | URL) => {
  const url = String(input);
  if (url.includes("oauth2.googleapis.com/token")) return Response.json({ access_token: "at", refresh_token: "rt", expires_in: 3600, scope: "openid email" });
  if (url.includes("/revoke")) return new Response("{}");
  // Service lookups made by whoAmI.
  return Response.json({ email: "me@example.com", emailAddress: "me@example.com", login: "me", id: 1 });
}) as typeof fetch;

const cfg = { ...loadConfig({ DATA_DIR: dataDir, WORKSPACE_DIR: dir(), HOME: dir(), PUBLIC_ORIGIN: ORIGIN, DEV_NO_AUTH: "1", HOST: "127.0.0.1" }), port: 0 };
const appPromise = createApp(cfg, { ui: () => new Response("ui"), connectorFetch: fakeFetch, scheduler: false });
afterAll(async () => (await appPromise).stop());

const call = async (path: string, init: RequestInit = {}) => {
  const app = await appPromise;
  const method = init.method ?? "GET";
  return fetch(`http://127.0.0.1:${app.server.port}${path}`, {
    redirect: "manual",
    ...init,
    headers: { ...(method === "GET" ? {} : { origin: ORIGIN, "content-type": "application/json" }), ...init.headers },
  });
};

describe("connector routes", () => {

  test("lists connectors and providers without secrets", async () => {
    const res = await call("/api/connectors");
    expect(res.status).toBe(200);
    const state = (await res.json()) as { connectors: { id: string }[]; providers: { provider: string; redirectUri: string }[] };
    expect(state.connectors.map((c) => c.id)).toEqual(["gmail", "gcalendar", "gdrive", "github"]);
    expect(state.providers.find((p) => p.provider === "google")!.redirectUri).toBe(`${ORIGIN}/api/connectors/oauth/callback`);
  });

  test("connect fails until the provider is configured; saving the client fixes it", async () => {
    const before = await call("/api/connectors/gmail/connect", { method: "POST" });
    expect(before.status).toBe(400);
    const put = await call("/api/connectors/providers/google", { method: "PUT", body: JSON.stringify({ clientId: "cid", clientSecret: "secret" }) });
    expect(put.status).toBe(200);
    expect(JSON.stringify(await put.json())).not.toContain("secret");
    const res = await call("/api/connectors/gmail/connect", { method: "POST" });
    const { url } = (await res.json()) as { url: string };
    expect(url).toStartWith("https://accounts.google.com/o/oauth2/v2/auth?");
    expect(new URL(url).searchParams.get("client_id")).toBe("cid");
  });

  test("checks the origin, bodies, and unknown ids", async () => {
    expect((await call("/api/connectors/gmail", { method: "PATCH", headers: { origin: "http://evil.example" }, body: "{}" })).status).toBe(403);
    expect((await call("/api/connectors/gmail", { method: "PATCH", body: JSON.stringify({ enabledInChats: "yes" }) })).status).toBe(400);
    expect((await call("/api/connectors/nope", { method: "PATCH", body: "{}" })).status).toBe(400);
    expect((await call("/api/connectors/providers/other", { method: "PUT", body: JSON.stringify({ clientId: "a", clientSecret: "b" }) })).status).toBe(404);
    const ok = await call("/api/connectors/gmail", { method: "PATCH", body: JSON.stringify({ enabledInChats: false }) });
    expect(await ok.json()).toMatchObject({ id: "gmail", enabledInChats: false });
  });

  test("the callback is public, redirects, and accepts each state once", async () => {
    const connect = await call("/api/connectors/gmail/connect", { method: "POST" });
    const state = new URL(((await connect.json()) as { url: string }).url).searchParams.get("state")!;
    const ok = await call(`/api/connectors/oauth/callback?code=abc&state=${state}`);
    expect(ok.status).toBe(303);
    expect(ok.headers.get("location")).toBe("/?view=connectors&connected=gmail");
    expect(ok.headers.get("content-security-policy")).toBeTruthy();
    const again = await call(`/api/connectors/oauth/callback?code=abc&state=${state}`);
    expect(again.status).toBe(303);
    expect(again.headers.get("location")).toContain("connectError=");
    const denied = await call("/api/connectors/oauth/callback?error=access_denied&state=x");
    expect(denied.headers.get("location")).toContain("connectError=");
    // An unknown state gets a generic message, never the provider's text.
    expect(decodeURIComponent(denied.headers.get("location")!)).not.toContain("access_denied");
    const connect3 = await call("/api/connectors/gmail/connect", { method: "POST" });
    const state3 = new URL(((await connect3.json()) as { url: string }).url).searchParams.get("state")!;
    const known = await call(`/api/connectors/oauth/callback?error=access_denied&state=${state3}`);
    expect(decodeURIComponent(known.headers.get("location")!)).toContain("access_denied");
    const state2 = await (await call("/api/connectors")).json() as { connectors: { id: string; status: string; accountLabel: string }[] };
    expect(state2.connectors.find((c) => c.id === "gmail")).toMatchObject({ status: "connected", accountLabel: "me@example.com" });
  });

  test("test and disconnect work on a connected connector", async () => {
    expect(await (await call("/api/connectors/gmail/test", { method: "POST" })).json()).toMatchObject({ ok: true });
    const gone = await call("/api/connectors/gmail", { method: "DELETE" });
    expect(await gone.json()).toMatchObject({ status: "disconnected", accountLabel: null });
    const d = await call("/api/connectors/providers/google", { method: "DELETE" });
    expect(d.status).toBe(200);
  });

  test("bots accept connector IDs and reject unknown ones", async () => {
    const bad = await call("/api/bots", { method: "POST", body: JSON.stringify({ name: "B", instructions: "", connectors: ["slack"] }) });
    expect(bad.status).toBe(400);
    const res = await call("/api/bots", { method: "POST", body: JSON.stringify({ name: "B", instructions: "", connectors: ["gmail", "gmail"], mcpServers: ["m1"] }) });
    const bot = (await res.json()) as { id: string; connectors: string[]; mcpServers: string[] };
    expect(bot).toMatchObject({ connectors: ["gmail"], mcpServers: ["m1"] });
    const patched = await call(`/api/bots/${bot.id}`, { method: "PATCH", body: JSON.stringify({ connectors: ["github"] }) });
    expect(await patched.json()).toMatchObject({ connectors: ["github"] });
  });
});
