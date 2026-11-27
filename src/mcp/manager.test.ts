import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { approvalTitle, setMcpTitleResolver } from "../agent/permissions.ts";
import type { Publisher } from "../bus.ts";
import { openDb } from "../db/index.ts";
import { Store } from "../db/store.ts";
import { UserError } from "../errors.ts";
import type { McpServer } from "../shared/protocol.ts";
import { handleHttp } from "./fixture-server.ts";
import { McpManager, mcpToolName, validateName, validateUrl } from "./manager.ts";

afterEach(() => setMcpTitleResolver(null));

const FIXTURE = join(import.meta.dir, "fixture-server.ts");
const stdio = { transport: "stdio" as const, command: process.execPath, args: [FIXTURE] };

// A local HTTP MCP server that wants one specific Authorization header.
let expectedAuth: string | null = null;
const http = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch(req) {
    if (expectedAuth !== null && req.headers.get("authorization") !== expectedAuth) {
      return new Response("Unauthorized", { status: 401 });
    }
    return handleHttp(req);
  },
});
afterAll(() => http.stop(true));
const httpUrl = `http://127.0.0.1:${http.port}/mcp`;

function setup(opts: { fetch?: typeof fetch; timeoutMs?: number } = {}) {
  const db = openDb(":memory:");
  const store = new Store(db);
  const published: McpServer[][] = [];
  const closed: string[] = [];
  const bus = { mcpServers: (s: McpServer[]) => published.push(s) } as unknown as Publisher;
  const host = { liveIds: () => ["idle", "busy"], isBusy: (id: string) => id === "busy", closeLive: (id: string) => closed.push(id) };
  const key = randomBytes(32);
  const clock = { now: 1_000_000 };
  const mgr = new McpManager({
    cfg: { publicOrigin: "https://bot.example.com" },
    store,
    key,
    bus,
    host,
    fetch: opts.fetch,
    now: () => clock.now,
    timeoutMs: opts.timeoutMs ?? 10_000,
  });
  return { db, store, mgr, published, closed, clock };
}

const rejects = async (p: Promise<unknown>, text: string | RegExp) => {
  const err = await p.then(
    () => null,
    (e) => e,
  );
  expect(err).toBeInstanceOf(UserError);
  expect((err as Error).message).toMatch(text);
};

describe("validation", () => {
  test("names are lowercase slugs", () => {
    expect(validateName("my-server_1")).toBe("my-server_1");
    for (const bad of ["Notes", "-x", "a b", "a__b", "", "x".repeat(41)]) expect(() => validateName(bad)).toThrow(UserError);
  });

  test("URLs must be https, or http for localhost, without credentials", () => {
    expect(validateUrl("https://mcp.example.com/mcp")).toBe("https://mcp.example.com/mcp");
    expect(validateUrl("http://localhost:3000/mcp")).toBe("http://localhost:3000/mcp");
    expect(validateUrl("http://127.0.0.1:1/x")).toContain("127.0.0.1");
    expect(validateUrl("http://[::1]:1/x")).toContain("[::1]");
    for (const bad of ["http://example.com/mcp", "ftp://localhost/x", "not a url", "", "https://u:p@example.com/"]) {
      expect(() => validateUrl(bad)).toThrow(UserError);
    }
  });

  test("create rejects reserved and duplicate names and bad fields", async () => {
    const { mgr } = setup();
    await rejects(mgr.create({ label: "A", name: "bot", ...stdio }), /reserved/);
    await rejects(mgr.create({ label: "A", name: "gmail", ...stdio }), /reserved/);
    await rejects(mgr.create({ label: "A", name: "exa", ...stdio }), /reserved/);
    await rejects(mgr.create({ label: "A", name: "Bad Name", ...stdio }), /lowercase/);
    await rejects(mgr.create({ label: "A", transport: "stdio" }), /command/);
    await rejects(mgr.create({ label: "A", transport: "http" }), /URL/);
    await rejects(mgr.create({ label: "A", transport: "http", url: "http://example.com/mcp" }), /https/);
    await rejects(mgr.create({ label: "A", ...stdio, headers: { "X-Key": "v" } }), /headers/);
    await rejects(mgr.create({ label: "A", ...stdio, auth: "oauth" }), /Auth must be none/);
    await rejects(mgr.create({ label: "A", transport: "http", url: httpUrl, env: { K: "v" } }), /command/);
    await rejects(mgr.create({ label: "A", transport: "http", url: httpUrl, headers: { "X-Key": "v" } }), /Set Auth to headers/);
    await rejects(mgr.create({ label: "A", transport: "http", url: httpUrl, auth: "headers", headers: { "bad name": "v" } }), /header name/);
    await rejects(mgr.create({ label: "A", transport: "http", url: httpUrl, auth: "headers", headers: { "X-Key": "a\nb" } }), /line break/);
    await rejects(mgr.create({ label: "A", ...stdio, env: { "1BAD": "v" } }), /variable name/);
  });

  test("a name is derived from the label and made unique", async () => {
    const { mgr } = setup();
    const a = await mgr.create({ label: "My Notes!", ...stdio });
    const b = await mgr.create({ label: "My Notes!", ...stdio });
    const c = await mgr.create({ label: "Bot", ...stdio });
    expect(a.name).toBe("my-notes");
    expect(b.name).toBe("my-notes-2");
    expect(c.name).toBe("bot-2");
    await rejects(mgr.create({ label: "X", name: "my-notes", ...stdio }), /already uses/);
  });
});

describe("secrets", () => {
  test("header and env values are encrypted at rest and never returned", async () => {
    const { mgr, db, published } = setup();
    expectedAuth = "Bearer sekrit-token-123";
    const h = await mgr.create({
      label: "Remote",
      transport: "http",
      url: httpUrl,
      auth: "headers",
      headers: { Authorization: "Bearer sekrit-token-123", "X-Extra": "extra-value-456" },
    });
    const s = await mgr.create({ label: "Local", ...stdio, env: { API_KEY: "env-secret-789" } });
    expectedAuth = null;

    const dump = JSON.stringify(db.query("SELECT * FROM mcp_servers").all());
    for (const secret of ["sekrit-token-123", "extra-value-456", "env-secret-789"]) expect(dump).not.toContain(secret);
    expect(dump).toContain("v1:");

    expect(h.headerNames).toEqual(["Authorization", "X-Extra"]);
    expect(s.envNames).toEqual(["API_KEY"]);
    const wire = JSON.stringify([mgr.list(), published]);
    for (const secret of ["sekrit-token-123", "extra-value-456", "env-secret-789"]) expect(wire).not.toContain(secret);
  });

  test("patching sets, keeps, and removes values by name", async () => {
    const { mgr } = setup();
    const created = await mgr.create({ label: "Local", ...stdio, env: { A: "1", B: "2" } });
    const patched = await mgr.update(created.id, { env: { B: null, C: "3" } });
    expect(patched.envNames).toEqual(["A", "C"]);
    expect(patched.status).toBe("ok");
    // Not mentioning env keeps it.
    expect((await mgr.update(created.id, { label: "Renamed" })).envNames).toEqual(["A", "C"]);
    // Switching to http drops the variables.
    const toHttp = await mgr.update(created.id, { transport: "http", url: httpUrl });
    expect(toHttp).toMatchObject({ transport: "http", command: null, args: [], envNames: [] });
  });

  test("an error message hides secret values", async () => {
    const leaky = (async () => {
      throw new Error("connect failed with Bearer abcdef-secret");
    }) as unknown as typeof fetch;
    const { mgr } = setup({ fetch: leaky });
    const s = await mgr.create({ label: "R", transport: "http", url: httpUrl, auth: "headers", headers: { Authorization: "Bearer abcdef-secret" } });
    expect(s.status).toBe("error");
    expect(s.error).not.toContain("abcdef-secret");
  });
});

describe("check", () => {
  test("connects over stdio, lists tools, and keeps Run without asking flags by name", async () => {
    const { mgr, published, closed } = setup();
    const created = await mgr.create({ label: "Fixture", ...stdio });
    expect(created).toMatchObject({ status: "ok", error: null });
    expect(created.tools.map((t) => t.name).sort()).toEqual(["add", "echo"]);
    expect(created.tools.every((t) => !t.autoApprove)).toBe(true);
    expect(created.checkedAt).not.toBeNull();

    const flagged = mgr.setToolAutoApprove(created.id, "echo", true);
    expect(flagged.tools.find((t) => t.name === "echo")!.autoApprove).toBe(true);
    const again = await mgr.check(created.id);
    expect(again.tools.find((t) => t.name === "echo")!.autoApprove).toBe(true);
    expect(again.tools.find((t) => t.name === "add")!.autoApprove).toBe(false);
    expect(() => mgr.setToolAutoApprove(created.id, "nope", true)).toThrow(UserError);

    expect(published.length).toBeGreaterThan(0);
    // Changes close idle queries and leave busy ones alone.
    expect(closed).toContain("idle");
    expect(closed).not.toContain("busy");
  });

  test("connects over Streamable HTTP with the saved headers", async () => {
    const { mgr } = setup();
    expectedAuth = "Bearer good";
    const ok = await mgr.create({ label: "Remote", transport: "http", url: httpUrl, auth: "headers", headers: { Authorization: "Bearer good" } });
    expect(ok.status).toBe("ok");
    const wrong = await mgr.create({ label: "Wrong", transport: "http", url: httpUrl, auth: "headers", headers: { Authorization: "Bearer bad" } });
    expect(wrong).toMatchObject({ status: "needs_auth" });
    expect(wrong.error).toContain("headers");
    expectedAuth = null;
  });

  test("a 401 without credentials gives needs_auth", async () => {
    const { mgr } = setup();
    expectedAuth = "Bearer required";
    const s = await mgr.create({ label: "Locked", transport: "http", url: httpUrl });
    expectedAuth = null;
    expect(s.status).toBe("needs_auth");
  });

  test("a missing command gives error", async () => {
    const { mgr } = setup();
    const s = await mgr.create({ label: "Nope", transport: "stdio", command: "/nonexistent/command-xyz" });
    expect(s.status).toBe("error");
    expect(s.error).toBeTruthy();
  });

  test("a server that doesn't answer times out", async () => {
    const hung = ((_: unknown, init?: RequestInit) =>
      new Promise((_res, rej) => init?.signal?.addEventListener("abort", () => rej(new Error("aborted"))))) as unknown as typeof fetch;
    const { mgr } = setup({ timeoutMs: 200, fetch: hung });
    const started = Date.now();
    const s = await mgr.create({ label: "Hung", transport: "http", url: httpUrl });
    expect(s.status).toBe("error");
    expect(s.error).toMatch(/didn't answer/);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  test("OAuth servers without a token skip the connection", async () => {
    const { mgr } = setup();
    const s = await mgr.create({ label: "O", transport: "http", url: httpUrl, auth: "oauth" });
    expect(s).toMatchObject({ status: "needs_auth", error: expect.stringContaining("Connect") });
  });
});

describe("optionsFor", () => {
  // Read-only tests share one seeded manager, because each stdio server costs a process spawn.
  let shared: ReturnType<typeof seed> | undefined;
  const seeded = () => (shared ??= seed());
  async function seed() {
    const ctx = setup();
    const { mgr, store } = ctx;
    const a = await mgr.create({ label: "Alpha", ...stdio, env: { K: "v" } });
    const b = await mgr.create({ label: "Beta", transport: "http", url: httpUrl, auth: "headers", headers: { "X-Key": "kv" } });
    const off = await mgr.create({ label: "Off", ...stdio, enabled: false });
    const noChats = await mgr.create({ label: "No chats", ...stdio, enabledInChats: false });
    const broken = await mgr.create({ label: "Broken", ...stdio });
    store.updateMcpServer(broken.id, { status: "error", error: "x" });
    const locked = await mgr.create({ label: "Locked", ...stdio });
    store.updateMcpServer(locked.id, { status: "needs_auth" });
    mgr.setToolAutoApprove(a.id, "echo", true);
    return { ...ctx, a, b, off, noChats, broken, locked };
  }

  test("a chat gets enabled, working servers that are on for chats", async () => {
    const { mgr, a, b } = await seeded();
    const o = mgr.optionsFor({ id: "c", kind: "chat" }, null)!;
    expect(Object.keys(o.mcpServers).sort()).toEqual([a.name, b.name].sort());
    expect(o.mcpServers.alpha).toEqual({ type: "stdio", command: process.execPath, args: [FIXTURE], env: { K: "v" } });
    expect(o.mcpServers.beta).toEqual({ type: "http", url: httpUrl, headers: { "X-Key": "kv" } });
    expect(o.allowedTools).toEqual([mcpToolName("alpha", "echo")]);
    expect(o.append).toContain("Alpha");
    expect(o.append).toContain("mcp__beta__*");
    expect(o.append).toMatch(/untrusted/);
    expect(o.append).not.toContain("kv");
  });

  test("a bot or run gets only its own list, enabled and working", async () => {
    const { mgr, a, noChats, off, broken } = await seeded();
    const o = mgr.optionsFor({ id: "c", kind: "bot" }, [a.id, noChats.id, off.id, broken.id, "gone"])!;
    expect(Object.keys(o.mcpServers).sort()).toEqual([a.name, noChats.name].sort());
    expect(mgr.optionsFor({ id: "c", kind: "run" }, [])).toBeNull();
    expect(mgr.optionsFor({ id: "c", kind: "bot" }, null)).toBeNull();
  });

  test("a chat with a saved selection gets exactly those working servers", async () => {
    const { mgr, a, noChats, off, broken } = await seeded();
    // The selection can add a server that is off for chats, but never a disabled or failing one.
    const o = mgr.optionsFor({ id: "c", kind: "chat", mcpServers: [noChats.id, off.id, broken.id, "gone"] }, null)!;
    expect(Object.keys(o.mcpServers)).toEqual([noChats.name]);
    expect(Object.keys(mgr.optionsFor({ id: "c", kind: "chat", mcpServers: [a.id] }, null)!.mcpServers)).toEqual([a.name]);
    // An empty selection loads nothing; null follows the defaults.
    expect(mgr.optionsFor({ id: "c", kind: "chat", mcpServers: [] }, null)).toBeNull();
    expect(Object.keys(mgr.optionsFor({ id: "c", kind: "chat", mcpServers: null }, null)!.mcpServers)).toHaveLength(2);
  });

  test("a bot or run ignores a chat selection", async () => {
    const { mgr, a, noChats } = await seeded();
    const o = mgr.optionsFor({ id: "c", kind: "bot", mcpServers: [noChats.id] }, [a.id])!;
    expect(Object.keys(o.mcpServers)).toEqual([a.name]);
  });

  test("returns null when no server loads", () => {
    const { mgr } = setup();
    expect(mgr.optionsFor({ id: "c", kind: "chat" }, null)).toBeNull();
  });

  test("approval titles use the label, and unknown tools fall through", async () => {
    const { mgr } = setup();
    await mgr.create({ label: "Alpha", ...stdio });
    expect(mgr.titleFor("mcp__alpha__echo")).toBe("Alpha: echo");
    expect(approvalTitle("mcp__alpha__echo", {})).toBe("Alpha: echo");
    expect(approvalTitle("mcp__unknown__thing", {})).toBe("unknown: thing");
    expect(mgr.titleFor("Bash")).toBeNull();
  });
});

describe("delete", () => {
  test("removes the server and its ID from bots", async () => {
    const { mgr, store } = setup();
    const s = await mgr.create({ label: "Fixture", ...stdio });
    const bot = {
      id: "bot1",
      name: "B",
      instructions: "",
      account: "personal" as const,
      model: "m",
      effort: null,
      permissionMode: "auto" as const,
      avatar: "seed",
      shareMemory: false,
      connectors: [],
      mcpServers: [s.id, "other"],
      paused: false,
      threadId: "t",
      folder: "f",
      cwd: "/w",
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
    };
    store.insertBot(bot);
    await mgr.remove(s.id);
    expect(mgr.list()).toEqual([]);
    expect(store.getBot(bot.id)!.mcpServers).toEqual(["other"]);
    await rejects(mgr.remove(s.id), /doesn't exist/);
  });
});

// ---- OAuth ----

const AS = "https://auth.example.com";
interface Seen {
  url: string;
  method: string;
  body: string;
}

function oauthFetch(seen: Seen[], tokenReplies: Response[] = []): typeof fetch {
  const origin = new URL(httpUrl).origin;
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const body = init?.body instanceof URLSearchParams ? init.body.toString() : String(init?.body ?? "");
    if (url.startsWith(origin) && url.includes("/.well-known/oauth-protected-resource")) {
      return Response.json({ resource: httpUrl, authorization_servers: [AS], scopes_supported: ["read", "write"] });
    }
    if (url.startsWith(origin)) return fetch(input, init); // the real fixture server
    seen.push({ url, method, body });
    if (url.startsWith(`${AS}/.well-known/`)) {
      return Response.json({
        issuer: AS,
        authorization_endpoint: `${AS}/authorize`,
        token_endpoint: `${AS}/token`,
        registration_endpoint: `${AS}/register`,
        revocation_endpoint: `${AS}/revoke`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"],
      });
    }
    if (url === `${AS}/register`) return Response.json({ client_id: "cid-1", redirect_uris: ["https://bot.example.com/api/connectors/oauth/callback"] }, { status: 201 });
    if (url === `${AS}/token`) return tokenReplies.shift() ?? Response.json({ access_token: "at-1", token_type: "Bearer", refresh_token: "rt-1", expires_in: 3600 });
    if (url === `${AS}/revoke`) return new Response("{}");
    return new Response("Not found", { status: 404 });
  }) as typeof fetch;
}

describe("OAuth", () => {
  async function connected(tokenReplies: Response[] = []) {
    const seen: Seen[] = [];
    const ctx = setup({ fetch: oauthFetch(seen, tokenReplies) });
    const server = await ctx.mgr.create({ label: "Remote", transport: "http", url: httpUrl, auth: "oauth" });
    expect(server.status).toBe("needs_auth");
    expectedAuth = "Bearer at-1";
    const authUrl = new URL(await ctx.mgr.startConnect(server.id));
    const state = authUrl.searchParams.get("state")!;
    const id = await ctx.mgr.handleCallback("the-code", state);
    return { ...ctx, seen, server, authUrl, state, id };
  }
  afterEach(() => {
    expectedAuth = null;
  });

  test("discovers, registers a client, and builds a PKCE authorization URL", async () => {
    const { authUrl, seen, store, state, server } = await connected();
    expect(authUrl.origin + authUrl.pathname).toBe(`${AS}/authorize`);
    const q = authUrl.searchParams;
    expect(q.get("response_type")).toBe("code");
    expect(q.get("client_id")).toBe("cid-1");
    expect(q.get("code_challenge_method")).toBe("S256");
    expect(q.get("code_challenge")).toBeTruthy();
    expect(q.get("redirect_uri")).toBe("https://bot.example.com/api/connectors/oauth/callback");
    expect(q.get("resource")).toBe(httpUrl);
    expect(q.get("scope")).toBe("read write");
    const reg = seen.find((s) => s.url === `${AS}/register`)!;
    expect(JSON.parse(reg.body).redirect_uris).toEqual(["https://bot.example.com/api/connectors/oauth/callback"]);
    // The state was used by the callback. It was an MCP state.
    expect(store.oauthStateKind(state)).toBeNull();
    expect(server.id).toBeTruthy();
  });

  test("the callback exchanges the code with the PKCE verifier, saves tokens encrypted, and checks the server", async () => {
    const { seen, db, mgr, id, server } = await connected();
    expect(id).toBe(server.id);
    const token = seen.find((s) => s.url === `${AS}/token`)!;
    const form = new URLSearchParams(token.body);
    expect(form.get("grant_type")).toBe("authorization_code");
    expect(form.get("code")).toBe("the-code");
    expect(form.get("code_verifier")!.length).toBeGreaterThan(20);
    expect(form.get("redirect_uri")).toBe("https://bot.example.com/api/connectors/oauth/callback");
    expect(mgr.get(id)).toMatchObject({ status: "ok", error: null });
    const dump = JSON.stringify(db.query("SELECT * FROM mcp_servers").all());
    for (const secret of ["at-1", "rt-1", "cid-1"]) expect(dump).not.toContain(secret);
    expect(JSON.stringify(mgr.list())).not.toContain("at-1");
    const o = mgr.optionsFor({ id: "c", kind: "chat" }, null)!;
    expect(o.mcpServers.remote).toEqual({ type: "http", url: httpUrl, headers: { Authorization: "Bearer at-1" } });
  });

  test("a state works once, and an unknown state fails", async () => {
    const { mgr, state } = await connected();
    await rejects(mgr.handleCallback("c", state), /expired or was already used/);
    await rejects(mgr.handleCallback("c", "nope"), /expired or was already used/);
  });

  test("an expired state fails", async () => {
    const seen: Seen[] = [];
    const { mgr, clock } = setup({ fetch: oauthFetch(seen) });
    const s = await mgr.create({ label: "Remote", transport: "http", url: httpUrl, auth: "oauth" });
    const state = new URL(await mgr.startConnect(s.id)).searchParams.get("state")!;
    clock.now += 11 * 60 * 1000;
    await rejects(mgr.handleCallback("c", state), /expired/);
  });

  test("connect needs an OAuth server", async () => {
    const { mgr } = setup();
    const s = await mgr.create({ label: "Plain", ...stdio });
    await rejects(mgr.startConnect(s.id), /doesn't use OAuth/);
  });

  test("refreshes a token that expires soon and keeps the refresh token", async () => {
    const replies = [
      Response.json({ access_token: "at-1", token_type: "Bearer", refresh_token: "rt-1", expires_in: 3600 }),
      Response.json({ access_token: "at-2", token_type: "Bearer", expires_in: 3600 }),
      Response.json({ access_token: "at-3", token_type: "Bearer", expires_in: 3600 }),
    ];
    const { mgr, seen, clock, closed, id } = await connected(replies);
    const tokenCalls = () => seen.filter((s) => s.url === `${AS}/token`);
    // Far from expiry: nothing happens.
    await mgr.refreshDue();
    expect(tokenCalls().length).toBe(1);

    clock.now += 3600_000 - 2 * 60_000; // two minutes left
    closed.length = 0;
    await mgr.refreshDue();
    const refresh = new URLSearchParams(tokenCalls()[1]!.body);
    expect(refresh.get("grant_type")).toBe("refresh_token");
    expect(refresh.get("refresh_token")).toBe("rt-1");
    expect(mgr.optionsFor({ id: "c", kind: "chat" }, null)!.mcpServers.remote).toMatchObject({ headers: { Authorization: "Bearer at-2" } });
    expect(closed).toContain("idle"); // idle queries restart with the new token

    // The refresh token from the first sign-in is still used.
    clock.now += 3600_000 - 60_000;
    await mgr.refreshDue();
    expect(new URLSearchParams(tokenCalls()[2]!.body).get("refresh_token")).toBe("rt-1");
    expectedAuth = "Bearer at-3";
    expect((await mgr.check(id)).status).toBe("ok");
  });

  test("optionsFor skips an OAuth server whose token expired, and renews it in the background", async () => {
    const replies = [
      Response.json({ access_token: "at-1", token_type: "Bearer", refresh_token: "rt-1", expires_in: 3600 }),
      Response.json({ access_token: "at-2", token_type: "Bearer", expires_in: 3600 }),
    ];
    const { mgr, clock } = await connected(replies);
    clock.now += 3600_000 + 1000;
    expect(mgr.optionsFor({ id: "c", kind: "chat" }, null)).toBeNull();
    await Bun.sleep(100);
    expect(mgr.optionsFor({ id: "c", kind: "chat" }, null)!.mcpServers.remote).toMatchObject({ headers: { Authorization: "Bearer at-2" } });
  });

  test("a refresh that finishes after a new sign-in doesn't overwrite it", async () => {
    const replies = [
      Response.json({ access_token: "at-1", token_type: "Bearer", refresh_token: "rt-1", expires_in: 3600 }),
      Response.json({ access_token: "stale", token_type: "Bearer", expires_in: 3600 }),
    ];
    const { mgr, store, clock, id } = await connected(replies);
    clock.now += 3600_000 - 30_000;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const m = mgr as any;
    const pending = m.accessToken(id) as Promise<string>;
    // A new sign-in saves different data while the refresh is in flight.
    const data = m.readOAuth(store.getMcpServer(id)!);
    data.tokens = { access_token: "at-new", refresh_token: "rt-new", expires_at: clock.now + 3600_000 };
    store.updateMcpServer(id, { oauthEnc: m.writeOAuth(data) });
    expect(await pending).toBe("at-new");
    expect(m.readOAuth(store.getMcpServer(id)!).tokens.access_token).toBe("at-new");
  });

  test("a revoked refresh token gives needs_auth", async () => {
    const replies = [
      Response.json({ access_token: "at-1", token_type: "Bearer", refresh_token: "rt-1", expires_in: 3600 }),
      Response.json({ error: "invalid_grant", error_description: "Token revoked" }, { status: 400 }),
    ];
    const { mgr, clock, id } = await connected(replies);
    clock.now += 3600_000 - 60_000;
    await mgr.refreshDue();
    expect(mgr.get(id)).toMatchObject({ status: "needs_auth" });
    expect(mgr.optionsFor({ id: "c", kind: "chat" }, null)).toBeNull();
  });

  test("delete revokes the tokens when the server has a revocation endpoint", async () => {
    const { mgr, seen, id } = await connected();
    await mgr.remove(id);
    const revokes = seen.filter((s) => s.url === `${AS}/revoke`);
    expect(revokes.length).toBe(2);
    const tokens = revokes.map((r) => new URLSearchParams(r.body).get("token")).sort();
    expect(tokens).toEqual(["at-1", "rt-1"]);
    expect(revokes[0]!.method).toBe("POST");
  });

  test("changing the URL drops the saved sign-in", async () => {
    const { mgr, id } = await connected();
    expectedAuth = null;
    const next = await mgr.update(id, { url: `${httpUrl}2` });
    expect(next.status).toBe("needs_auth");
    expect(mgr.optionsFor({ id: "c", kind: "chat" }, null)).toBeNull();
  });
});
