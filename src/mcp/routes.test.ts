import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../config.ts";
import { createApp } from "../server.ts";
import type { McpServer } from "../shared/protocol.ts";
import { handleHttp } from "./fixture-server.ts";

const dir = () => realpathSync(mkdtempSync(join(tmpdir(), "cb-mcp-")));
const ORIGIN = "http://localhost:8787";
const FIXTURE = join(import.meta.dir, "fixture-server.ts");

const mcpHttp = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch: (req) => (req.headers.get("authorization") === "Bearer at-1" ? handleHttp(req) : new Response("Unauthorized", { status: 401 })),
});
const mcpUrl = `http://127.0.0.1:${mcpHttp.port}/mcp`;
const AS = "https://auth.example.com";

const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input);
  if (url.startsWith(new URL(mcpUrl).origin)) {
    if (url.includes("/.well-known/oauth-protected-resource")) return Response.json({ resource: mcpUrl, authorization_servers: [AS] });
    return fetch(input, init);
  }
  if (url.startsWith(`${AS}/.well-known/`)) {
    return Response.json({
      issuer: AS,
      authorization_endpoint: `${AS}/authorize`,
      token_endpoint: `${AS}/token`,
      registration_endpoint: `${AS}/register`,
      response_types_supported: ["code"],
      code_challenge_methods_supported: ["S256"],
    });
  }
  if (url === `${AS}/register`) return Response.json({ client_id: "cid", redirect_uris: [`${ORIGIN}/api/connectors/oauth/callback`] }, { status: 201 });
  if (url === `${AS}/token`) return Response.json({ access_token: "at-1", refresh_token: "rt-1", token_type: "Bearer", expires_in: 3600 });
  // Connector providers and services.
  if (url.includes("oauth2.googleapis.com/token")) return Response.json({ access_token: "g", refresh_token: "r", expires_in: 3600 });
  return Response.json({ email: "me@example.com", emailAddress: "me@example.com", login: "me", id: 1 });
}) as typeof fetch;

const cfg = { ...loadConfig({ DATA_DIR: dir(), WORKSPACE_DIR: dir(), HOME: dir(), PUBLIC_ORIGIN: ORIGIN, DEV_NO_AUTH: "1", HOST: "127.0.0.1" }), port: 0 };
const appPromise = createApp(cfg, { ui: () => new Response("ui"), connectorFetch: fakeFetch, scheduler: false });
afterAll(async () => {
  (await appPromise).stop();
  mcpHttp.stop(true);
});

const call = async (path: string, init: RequestInit = {}) => {
  const app = await appPromise;
  const method = init.method ?? "GET";
  return fetch(`http://127.0.0.1:${app.server.port}${path}`, {
    redirect: "manual",
    ...init,
    headers: { ...(method === "GET" ? {} : { origin: ORIGIN, "content-type": "application/json" }), ...init.headers },
  });
};
const post = (path: string, body: unknown = {}, method = "POST") => call(path, { method, body: JSON.stringify(body) });

describe("MCP server routes", () => {
  let stdioId = "";
  let oauthId = "";

  test("create checks the server right away", async () => {
    const res = await post("/api/mcp-servers", { label: "Fixture", transport: "stdio", command: process.execPath, args: [FIXTURE], env: { KEY: "secret-env" } });
    expect(res.status).toBe(200);
    const s = (await res.json()) as McpServer;
    stdioId = s.id;
    expect(s).toMatchObject({ name: "fixture", status: "ok", envNames: ["KEY"], enabledInChats: true });
    expect(s.tools.map((t) => t.name).sort()).toEqual(["add", "echo"]);
    expect(JSON.stringify(s)).not.toContain("secret-env");
  });

  test("lists, validates, and checks the origin", async () => {
    const list = (await (await call("/api/mcp-servers")).json()) as McpServer[];
    expect(list.map((s) => s.id)).toEqual([stdioId]);
    expect((await post("/api/mcp-servers", { label: "X", transport: "http", url: "http://example.com/mcp" })).status).toBe(400);
    expect((await post("/api/mcp-servers", { label: "X", name: "bot", transport: "stdio", command: "x" })).status).toBe(400);
    expect((await post("/api/mcp-servers", { label: "X", transport: "ftp" })).status).toBe(400);
    expect((await post("/api/mcp-servers", { transport: "stdio", command: "x" })).status).toBe(400);
    const evil = await call("/api/mcp-servers", { method: "POST", headers: { origin: "http://evil.example" }, body: "{}" });
    expect(evil.status).toBe(403);
    expect((await post("/api/mcp-servers/nope/check")).status).toBe(400);
  });


  test("OAuth runs through the shared callback and returns to the MCP view", async () => {
    const created = await post("/api/mcp-servers", { label: "Remote", transport: "http", url: mcpUrl, auth: "oauth" });
    const s = (await created.json()) as McpServer;
    oauthId = s.id;
    expect(s.status).toBe("needs_auth");

    const connect = await post(`/api/mcp-servers/${oauthId}/connect`);
    const { url } = (await connect.json()) as { url: string };
    expect(url).toStartWith(`${AS}/authorize?`);
    const state = new URL(url).searchParams.get("state")!;

    const ok = await call(`/api/connectors/oauth/callback?code=abc&state=${state}`);
    expect(ok.status).toBe(303);
    expect(ok.headers.get("location")).toBe(`/?view=mcp&connected=${oauthId}`);
    const list = (await (await call("/api/mcp-servers")).json()) as McpServer[];
    expect(list.find((x) => x.id === oauthId)).toMatchObject({ status: "ok" });

    // Declined at the provider: back to the MCP view with an error.
    const again = await post(`/api/mcp-servers/${oauthId}/connect`);
    const state2 = new URL(((await again.json()) as { url: string }).url).searchParams.get("state")!;
    const denied = await call(`/api/connectors/oauth/callback?error=access_denied&state=${state2}`);
    expect(denied.headers.get("location")).toStartWith("/?view=mcp&connectError=");
    // The state is gone now.
    const reused = await call(`/api/connectors/oauth/callback?code=abc&state=${state2}`);
    expect(reused.headers.get("location")).toContain("connectError=");
  });

  test("connector states still return to the Connectors view", async () => {
    await post("/api/connectors/providers/google", { clientId: "cid", clientSecret: "s" }, "PUT");
    const connect = await post("/api/connectors/gmail/connect");
    const state = new URL(((await connect.json()) as { url: string }).url).searchParams.get("state")!;
    const ok = await call(`/api/connectors/oauth/callback?code=abc&state=${state}`);
    expect(ok.headers.get("location")).toBe("/?view=connectors&connected=gmail");
  });

  test("the socket sends the list on connect", async () => {
    const app = await appPromise;
    const ws = new WebSocket(`ws://127.0.0.1:${app.server.port}/ws`, { headers: { origin: ORIGIN } } as never);
    const msg = await new Promise<{ type: string; servers: McpServer[] }>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("no mcp_servers message")), 5000);
      ws.onmessage = (e) => {
        const m = JSON.parse(String(e.data));
        if (m.type === "mcp_servers") {
          clearTimeout(timer);
          resolve(m);
        }
      };
    });
    ws.close();
    expect(msg.servers.map((s) => s.id).sort()).toEqual([stdioId, oauthId].sort());
  });

  test("delete removes the server", async () => {
    expect(await (await call(`/api/mcp-servers/${stdioId}`, { method: "DELETE", headers: { origin: ORIGIN } })).json()).toEqual({ ok: true });
    expect(await (await call(`/api/mcp-servers/${oauthId}`, { method: "DELETE", headers: { origin: ORIGIN } })).json()).toEqual({ ok: true });
    expect(await (await call("/api/mcp-servers")).json()).toEqual([]);
  });
});
