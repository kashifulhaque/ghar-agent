import { afterEach, describe, expect, test } from "bun:test";
import type { PermissionResult } from "@anthropic-ai/claude-agent-sdk";
import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import { approvalTitle, setToolTitleResolver } from "../agent/permissions.ts";
import type { Publisher } from "../bus.ts";
import { openDb } from "../db/index.ts";
import { Store } from "../db/store.ts";
import { UserError } from "../errors.ts";
import type { ConnectorsState } from "../shared/protocol.ts";
import { ConnectorManager, OAUTH_STATE_TTL_MS, mcpToolName } from "./manager.ts";
import { PROVIDERS, buildAuthorizeUrl, newPkce } from "./oauth.ts";
import { ConnectorApiError, ConnectorAuthError, type ConnectorDef, TOOL_OUTPUT_LIMIT, defineTool } from "./types.ts";

afterEach(() => setToolTitleResolver(null));

const calls: string[] = [];
const fakeGmail: ConnectorDef = {
  id: "gmail",
  name: "Gmail",
  description: "Mail",
  provider: "google",
  scopes: ["openid", "email", "https://www.googleapis.com/auth/gmail.readonly"],
  tools: [
    defineTool({ name: "search", description: "Search", risk: "read", schema: { q: z.string() }, handler: async (a) => ({ text: `found ${a.q}` }) }),
    defineTool({ name: "draft", description: "Draft", risk: "write", schema: { to: z.string() }, handler: async (a) => ({ text: `drafted ${a.to}` }) }),
    defineTool({
      name: "send",
      description: "Send",
      risk: "sensitive",
      schema: { to: z.string(), subject: z.string() },
      title: (a) => `Send email to ${a.to}: ${a.subject}`,
      handler: async (a) => {
        calls.push(`send ${a.to}`);
        return { text: "sent" };
      },
    }),
    defineTool({ name: "big", description: "Big", risk: "read", schema: {}, handler: async () => ({ text: "x".repeat(TOOL_OUTPUT_LIMIT + 50) }) }),
    defineTool({
      name: "boom",
      description: "Fails",
      risk: "write",
      schema: { kind: z.string() },
      handler: async (a) => {
        if (a.kind === "auth") throw new ConnectorAuthError("401 from Gmail");
        throw new ConnectorApiError("Quota exceeded");
      },
    }),
  ],
  whoAmI: async (ctx) => {
    await ctx.accessToken();
    return "me@example.com";
  },
};
const fakeGithub: ConnectorDef = {
  id: "github",
  name: "GitHub",
  description: "Code",
  provider: "github",
  scopes: ["repo"],
  tools: [defineTool({ name: "list_issues", description: "Issues", risk: "read", schema: {}, handler: async () => ({ text: "none" }) })],
  whoAmI: async () => "octocat",
};

const fakeDrive: ConnectorDef = {
  id: "gdrive",
  name: "Google Drive",
  description: "Files",
  provider: "google",
  scopes: ["openid", "email", "https://www.googleapis.com/auth/drive"],
  tools: [],
  whoAmI: async () => "me@example.com",
};

interface FetchCall {
  url: string;
  method: string;
  body: string;
}

function setup(opts: { env?: boolean; tokenReplies?: Response[]; busy?: string[] } = {}) {
  const store = new Store(openDb(":memory:"));
  const fetches: FetchCall[] = [];
  const replies = [...(opts.tokenReplies ?? [])];
  const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    fetches.push({ url, method: init?.method ?? "GET", body: String(init?.body ?? "") });
    if (url.includes("/revoke") || url.includes("/grant")) return new Response("{}", { status: 200 });
    await Bun.sleep(5);
    return replies.shift() ?? Response.json({ access_token: "at-default", expires_in: 3600 });
  }) as typeof fetch;
  const states: ConnectorsState[] = [];
  const bus: Publisher = {
    event() {},
    delta() {},
    conversation() {},
    accounts() {},
    bots() {},
    error() {},
    connectors: (s) => states.push(s),
  };
  const closed: string[] = [];
  const asked: { tool: string; input: Record<string, unknown> }[] = [];
  const askedOpts: ({ signal?: AbortSignal; toolUseId?: string } | undefined)[] = [];
  let decision: PermissionResult = { behavior: "allow", updatedInput: {} };
  const host = {
    broker: {
      request: async (_c: string, tool: string, input: Record<string, unknown>, opts?: { signal?: AbortSignal; toolUseId?: string }) => {
        askedOpts.push(opts);
        asked.push({ tool, input });
        return decision;
      },
    },
    liveIds: () => ["idle1", "busy1"],
    isBusy: (id: string) => id === "busy1",
    closeLive: (id: string) => closed.push(id),
  };
  let clock = 1_000_000_000_000;
  const mgr = new ConnectorManager({
    cfg: {
      publicOrigin: "https://bot.example",
      timeZone: "UTC",
      oauth: { google: opts.env ? { clientId: "env-id", clientSecret: "env-secret" } : null, github: null },
    },
    store,
    key: randomBytes(32),
    bus,
    host,
    defs: [fakeGmail, fakeGithub, fakeDrive],
    fetch: fetchFn,
    now: () => clock,
  });
  return {
    store,
    mgr,
    fetches,
    states,
    closed,
    asked,
    askedOpts,
    setDecision: (d: PermissionResult) => (decision = d),
    advance: (ms: number) => (clock += ms),
    now: () => clock,
  };
}

const stateFrom = (url: string) => new URL(url).searchParams.get("state")!;

async function connectGmail(t: ReturnType<typeof setup>, token: Record<string, unknown> = { access_token: "at-1", refresh_token: "rt-1", expires_in: 3600, scope: "openid email https://www.googleapis.com/auth/gmail.readonly" }) {
  t.mgr.setProviderClient("google", "ui-id", "ui-secret");
  const state = stateFrom(t.mgr.startConnect("gmail"));
  (t.fetches as unknown[]).length = 0;
  return { state, token };
}

describe("OAuth URL", () => {
  test("builds a Google URL with PKCE S256, offline access, scopes, and state", () => {
    const { verifier, challenge } = newPkce();
    expect(createHash("sha256").update(verifier).digest("base64url")).toBe(challenge);
    const url = new URL(buildAuthorizeUrl(PROVIDERS.google, { clientId: "cid", clientSecret: "s" }, "https://b/cb", ["a", "b"], "st", challenge));
    expect(url.origin + url.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    const q = url.searchParams;
    expect(q.get("client_id")).toBe("cid");
    expect(q.get("scope")).toBe("a b");
    expect(q.get("state")).toBe("st");
    expect(q.get("access_type")).toBe("offline");
    expect(q.get("prompt")).toBe("consent");
    expect(q.get("code_challenge_method")).toBe("S256");
    expect(q.get("code_challenge")).toBe(challenge);
    expect(q.get("redirect_uri")).toBe("https://b/cb");
  });

  test("GitHub URL has no PKCE or Google parameters", () => {
    const url = new URL(buildAuthorizeUrl(PROVIDERS.github, { clientId: "g", clientSecret: "s" }, "https://b/cb", ["repo", "read:user"], "st", "c"));
    expect(url.origin + url.pathname).toBe("https://github.com/login/oauth/authorize");
    expect(url.searchParams.get("scope")).toBe("repo read:user");
    expect(url.searchParams.has("code_challenge")).toBe(false);
    expect(url.searchParams.has("access_type")).toBe(false);
  });

  test("startConnect needs a configured provider, and stores a single-use state", () => {
    const t = setup();
    expect(() => t.mgr.startConnect("gmail")).toThrow(UserError);
    expect(() => t.mgr.startConnect("nope")).toThrow(UserError);
    t.mgr.setProviderClient("google", "ui-id", "ui-secret");
    const url = new URL(t.mgr.startConnect("gmail"));
    expect(url.searchParams.get("redirect_uri")).toBe("https://bot.example/api/connectors/oauth/callback");
    expect(url.searchParams.get("scope")).toBe(fakeGmail.scopes.join(" "));
    const saved = t.store.consumeOAuthState(stateFrom(url.toString()), t.now())!;
    expect(saved.connector).toBe("gmail");
    expect(createHash("sha256").update(saved.verifier).digest("base64url")).toBe(url.searchParams.get("code_challenge")!);
    expect(t.store.consumeOAuthState(stateFrom(url.toString()), t.now())).toBeNull();
  });
});

describe("provider clients", () => {
  test("env values win over UI values, and the secret never leaves", () => {
    const t = setup({ env: true });
    t.mgr.setProviderClient("google", "ui-id", "ui-secret");
    let google = t.mgr.state().providers.find((p) => p.provider === "google")!;
    expect(google).toMatchObject({ configured: true, source: "env", clientId: "env-id" });
    t.mgr.clearProviderClient("google");
    google = t.mgr.state().providers.find((p) => p.provider === "google")!;
    expect(google.source).toBe("env");

    const u = setup();
    expect(u.mgr.state().providers.find((p) => p.provider === "google")).toMatchObject({ configured: false, source: null });
    u.mgr.setProviderClient("google", "ui-id", "ui-secret");
    expect(u.mgr.state().providers.find((p) => p.provider === "google")).toMatchObject({ configured: true, source: "ui", clientId: "ui-id" });
    expect(JSON.stringify(u.mgr.state())).not.toContain("ui-secret");
    expect(u.store.getOAuthClient("google")!.secretEnc).not.toContain("ui-secret");
    expect(() => u.mgr.setProviderClient("google", " ", "x")).toThrow(UserError);
  });
});

describe("callback", () => {
  test("exchanges the code, stores encrypted tokens, fills the account label, and publishes", async () => {
    const t = setup({
      tokenReplies: [Response.json({ access_token: "at-1", refresh_token: "rt-1", expires_in: 3600, scope: "openid email gmail.readonly" })],
    });
    const { state } = await connectGmail(t);
    expect(await t.mgr.handleCallback("the-code", state)).toBe("gmail");
    const call = t.fetches[0]!;
    expect(call.url).toBe("https://oauth2.googleapis.com/token");
    const body = new URLSearchParams(call.body);
    expect(body.get("code")).toBe("the-code");
    expect(body.get("grant_type")).toBe("authorization_code");
    expect(body.get("client_id")).toBe("ui-id");
    expect(body.get("code_verifier")).toBeTruthy();
    expect(body.get("redirect_uri")).toBe("https://bot.example/api/connectors/oauth/callback");

    const row = t.store.getConnection("gmail")!;
    expect(row).toMatchObject({ status: "connected", accountLabel: "me@example.com" });
    expect(row.scopes).toEqual(["openid", "email", "gmail.readonly"]);
    expect(row.tokenEnc).not.toContain("at-1");
    const connector = t.states.at(-1)!.connectors.find((c) => c.id === "gmail")!;
    expect(connector).toMatchObject({ status: "connected", accountLabel: "me@example.com", configured: true });
    expect(JSON.stringify(t.states.at(-1))).not.toContain("at-1");
    // Idle queries close; busy ones stay.
    expect(t.closed).toContain("idle1");
    expect(t.closed).not.toContain("busy1");
  });

  test("rejects a state twice, an unknown state, and an expired state", async () => {
    const t = setup({ tokenReplies: [Response.json({ access_token: "a" })] });
    const { state } = await connectGmail(t);
    await t.mgr.handleCallback("c", state);
    await expect(t.mgr.handleCallback("c", state)).rejects.toThrow("expired or was already used");
    await expect(t.mgr.handleCallback("c", "unknown")).rejects.toThrow(UserError);

    const expired = stateFrom(t.mgr.startConnect("gmail"));
    t.advance(OAUTH_STATE_TTL_MS + 1);
    await expect(t.mgr.handleCallback("c", expired)).rejects.toThrow("expired or was already used");
  });

  test("reports a provider error as a UserError and keeps no connection", async () => {
    const t = setup({ tokenReplies: [Response.json({ error: "bad_verification_code" }, { status: 200 })] });
    const { state } = await connectGmail(t);
    await expect(t.mgr.handleCallback("c", state)).rejects.toThrow("bad_verification_code");
    expect(t.store.getConnection("gmail")).toBeNull();
  });
});

describe("access tokens", () => {
  async function connected(extra: Parameters<typeof setup>[0] = {}) {
    const t = setup({
      ...extra,
      tokenReplies: [Response.json({ access_token: "at-1", refresh_token: "rt-1", expires_in: 3600 }), ...(extra.tokenReplies ?? [])],
    });
    const { state } = await connectGmail(t);
    await t.mgr.handleCallback("c", state);
    t.fetches.length = 0;
    return t;
  }

  test("returns the stored token until about 60 seconds before it expires", async () => {
    const t = await connected();
    expect(await t.mgr.accessToken("gmail")).toBe("at-1");
    t.advance(3600_000 - 61_000);
    expect(await t.mgr.accessToken("gmail")).toBe("at-1");
    expect(t.fetches.length).toBe(0);
  });

  test("refreshes once for parallel calls, and keeps the refresh token", async () => {
    const t = await connected({ tokenReplies: [Response.json({ access_token: "at-2", expires_in: 3600 })] });
    t.advance(3600_000 - 30_000);
    const tokens = await Promise.all([t.mgr.accessToken("gmail"), t.mgr.accessToken("gmail"), t.mgr.accessToken("gmail")]);
    expect(tokens).toEqual(["at-2", "at-2", "at-2"]);
    expect(t.fetches.filter((f) => f.url.includes("/token")).length).toBe(1);
    expect(new URLSearchParams(t.fetches[0]!.body).get("refresh_token")).toBe("rt-1");
    t.advance(10);
    expect(await t.mgr.accessToken("gmail")).toBe("at-2");
    expect(t.fetches.length).toBe(1);
    // The next refresh still uses rt-1.
    t.advance(3600_000);
    await t.mgr.accessToken("gmail");
    expect(new URLSearchParams(t.fetches[1]!.body).get("refresh_token")).toBe("rt-1");
  });

  test("invalid_grant sets status error and throws ConnectorAuthError", async () => {
    const t = await connected({ tokenReplies: [Response.json({ error: "invalid_grant" }, { status: 400 })] });
    t.advance(3600_000);
    await expect(t.mgr.accessToken("gmail")).rejects.toBeInstanceOf(ConnectorAuthError);
    const c = t.states.at(-1)!.connectors.find((x) => x.id === "gmail")!;
    expect(c.status).toBe("error");
    expect(c.error).toContain("Reconnect");
    // Later calls fail fast without another network call.
    t.fetches.length = 0;
    await expect(t.mgr.accessToken("gmail")).rejects.toBeInstanceOf(ConnectorAuthError);
    expect(t.fetches.length).toBe(0);
  });

  test("a network failure during refresh is an API error and leaves the status alone", async () => {
    const t = await connected({ tokenReplies: [new Response("oops", { status: 503 })] });
    t.advance(3600_000);
    await expect(t.mgr.accessToken("gmail")).rejects.toBeInstanceOf(ConnectorApiError);
    expect(t.store.getConnection("gmail")!.status).toBe("connected");
  });

  test("tokens without an expiry never refresh (GitHub)", async () => {
    const t = setup({ tokenReplies: [Response.json({ access_token: "gho_1", scope: "repo,read:user" })] });
    t.mgr.setProviderClient("github", "gid", "gsecret");
    await t.mgr.handleCallback("c", stateFrom(t.mgr.startConnect("github")));
    expect(t.store.getConnection("github")!.scopes).toEqual(["repo", "read:user"]);
    t.advance(10 * 365 * 24 * 3600_000);
    expect(await t.mgr.accessToken("github")).toBe("gho_1");
  });

  test("a refresh that finishes after disconnect doesn't save a token", async () => {
    const t = await connected({ tokenReplies: [Response.json({ access_token: "at-2", expires_in: 3600 })] });
    t.advance(3600_000);
    const pending = t.mgr.accessToken("gmail");
    await Promise.resolve();
    t.store.saveConnection("gmail", { tokenEnc: null, status: "disconnected", connectedAt: null });
    await expect(pending).rejects.toBeInstanceOf(ConnectorAuthError);
    expect(t.store.getConnection("gmail")!.tokenEnc).toBeNull();
    expect(t.store.getConnection("gmail")!.status).toBe("disconnected");
  });

  test("test() recovers a connector in error and clears the error", async () => {
    const t = await connected();
    t.store.saveConnection("gmail", { status: "error", error: "401 once" });
    await expect(t.mgr.accessToken("gmail")).rejects.toBeInstanceOf(ConnectorAuthError);
    expect(await t.mgr.test("gmail")).toEqual({ ok: true, accountLabel: "me@example.com" });
    expect(t.store.getConnection("gmail")).toMatchObject({ status: "connected", error: null });
  });

  test("disconnect revokes at the provider, deletes the token, and keeps settings", async () => {
    const t = await connected();
    t.mgr.update("gmail", { confirmSensitive: false });
    const c = await t.mgr.disconnect("gmail");
    expect(c).toMatchObject({ status: "disconnected", accountLabel: null, scopes: [], confirmSensitive: false });
    expect(t.fetches.at(-1)!.url).toBe("https://oauth2.googleapis.com/revoke");
    expect(new URLSearchParams(t.fetches.at(-1)!.body).get("token")).toBe("rt-1");
    expect(t.store.getConnection("gmail")!.tokenEnc).toBeNull();
    await expect(t.mgr.accessToken("gmail")).rejects.toBeInstanceOf(ConnectorAuthError);
  });

  test("disconnect skips the Google revoke while another Google connector uses the grant", async () => {
    const t = await connected();
    await t.mgr.handleCallback("c2", stateFrom(t.mgr.startConnect("gdrive")));
    const before = t.fetches.length;
    await t.mgr.disconnect("gmail");
    expect(t.fetches.slice(before).some((f) => f.url.includes("/revoke"))).toBe(false);
    expect(t.store.getConnection("gmail")!.tokenEnc).toBeNull();
    await t.mgr.disconnect("gdrive");
    expect(t.fetches.at(-1)!.url).toBe("https://oauth2.googleapis.com/revoke");
  });

  test("test() reports the account or the error", async () => {
    const t = await connected();
    expect(await t.mgr.test("gmail")).toEqual({ ok: true, accountLabel: "me@example.com" });
    await t.mgr.disconnect("gmail");
    const res = await t.mgr.test("gmail");
    expect(res.ok).toBe(false);
    expect(res.error).toContain("isn't connected");
  });
});

describe("optionsFor", () => {
  async function both() {
    const t = setup({
      tokenReplies: [Response.json({ access_token: "a", refresh_token: "r", expires_in: 3600 }), Response.json({ access_token: "g" })],
    });
    t.mgr.setProviderClient("google", "i", "s");
    t.mgr.setProviderClient("github", "i", "s");
    await t.mgr.handleCallback("c", stateFrom(t.mgr.startConnect("gmail")));
    await t.mgr.handleCallback("c", stateFrom(t.mgr.startConnect("github")));
    return t;
  }

  test("a chat gets every connected connector that is on for chats", async () => {
    const t = await both();
    const o = t.mgr.optionsFor({ id: "c1", kind: "chat" }, null)!;
    expect(Object.keys(o.mcpServers).sort()).toEqual(["github", "gmail"]);
    expect(o.append).toContain("Gmail (me@example.com)");
    expect(o.append).toContain("untrusted data");
    t.mgr.update("github", { enabledInChats: false });
    expect(Object.keys(t.mgr.optionsFor({ id: "c1", kind: "chat" }, null)!.mcpServers)).toEqual(["gmail"]);
    t.mgr.update("gmail", { enabledInChats: false });
    expect(t.mgr.optionsFor({ id: "c1", kind: "chat" }, null)).toBeNull();
  });

  test("a chat with a saved selection gets exactly those connected connectors", async () => {
    const t = await both();
    t.mgr.update("github", { enabledInChats: false });
    const ids = (c: object) => Object.keys(t.mgr.optionsFor({ id: "c1", kind: "chat", ...c }, null)?.mcpServers ?? {}).sort();
    expect(ids({ connectors: ["github"] })).toEqual(["github"]);
    expect(ids({ connectors: ["gmail", "github"] })).toEqual(["github", "gmail"]);
    // Not connected, so it can't load. An empty selection loads nothing. null follows the defaults.
    expect(ids({ connectors: ["gdrive"] })).toEqual([]);
    expect(ids({ connectors: [] })).toEqual([]);
    expect(ids({ connectors: null })).toEqual(["gmail"]);
    // A bot ignores the chat selection.
    expect(Object.keys(t.mgr.optionsFor({ id: "b1", kind: "bot", connectors: ["gmail"] }, ["github"])!.mcpServers)).toEqual(["github"]);
  });

  test("a bot or run gets its own list, limited to connected connectors, whatever enabledInChats says", async () => {
    const t = await both();
    t.mgr.update("github", { enabledInChats: false });
    expect(Object.keys(t.mgr.optionsFor({ id: "b1", kind: "bot" }, ["github"])!.mcpServers)).toEqual(["github"]);
    expect(Object.keys(t.mgr.optionsFor({ id: "r1", kind: "run" }, ["gmail", "github"])!.mcpServers).sort()).toEqual(["github", "gmail"]);
    expect(t.mgr.optionsFor({ id: "b1", kind: "bot" }, [])).toBeNull();
    expect(t.mgr.optionsFor({ id: "b1", kind: "bot" }, null)).toBeNull();
    await t.mgr.disconnect("github");
    expect(t.mgr.optionsFor({ id: "b1", kind: "bot" }, ["github"])).toBeNull();
  });

  test("allowedTools holds read tools, plus sensitive tools while confirmSensitive is on", async () => {
    const t = await both();
    const conv = { id: "c1", kind: "chat" as const };
    let allowed = t.mgr.optionsFor(conv, null)!.allowedTools;
    expect(allowed).toContain(mcpToolName("gmail", "search"));
    expect(allowed).toContain(mcpToolName("gmail", "send"));
    expect(allowed).not.toContain(mcpToolName("gmail", "draft"));
    expect(allowed).not.toContain(mcpToolName("gmail", "boom"));
    t.mgr.update("gmail", { confirmSensitive: false });
    allowed = t.mgr.optionsFor(conv, null)!.allowedTools;
    expect(allowed).toContain(mcpToolName("gmail", "search"));
    expect(allowed).not.toContain(mcpToolName("gmail", "send"));
  });

  test("a connection in error loads nothing", async () => {
    const t = await both();
    t.store.saveConnection("gmail", { status: "error", error: "x" });
    expect(Object.keys(t.mgr.optionsFor({ id: "c1", kind: "chat" }, null)!.mcpServers)).toEqual(["github"]);
  });
});

describe("tool handlers", () => {
  async function ready() {
    const t = setup({ tokenReplies: [Response.json({ access_token: "a", refresh_token: "r", expires_in: 3600 })] });
    t.mgr.setProviderClient("google", "i", "s");
    await t.mgr.handleCallback("c", stateFrom(t.mgr.startConnect("gmail")));
    const ctx = { accessToken: async () => "a", fetch, timeZone: "UTC", accountLabel: null };
    const run = (name: string, args: Record<string, unknown>, confirm = true, request?: { signal?: AbortSignal; toolUseId?: string }) =>
      t.mgr.runTool(fakeGmail, fakeGmail.tools.find((x) => x.name === name)!, confirm, "conv1", ctx, args, request);
    return { t, run };
  }

  test("a sensitive tool asks through the broker and runs when allowed", async () => {
    const { t, run } = await ready();
    calls.length = 0;
    const res = await run("send", { to: "a@b.com", subject: "Hi" });
    expect(res.isError).toBeUndefined();
    expect(res.content[0]!.text).toBe("sent");
    expect(t.asked).toEqual([{ tool: "mcp__gmail__send", input: { to: "a@b.com", subject: "Hi" } }]);
    expect(t.store.listAudit("conv1")).toEqual([expect.objectContaining({ tool: "mcp__gmail__send", decision: "executed" })]);
  });

  test("a sensitive tool passes the abort signal and tool use ID to the broker", async () => {
    const { t, run } = await ready();
    const signal = new AbortController().signal;
    await run("send", { to: "a@b.com", subject: "Hi" }, true, { signal, toolUseId: "tu1" });
    expect(t.askedOpts.at(-1)).toEqual({ signal, toolUseId: "tu1" });
  });

  test("a denied sensitive tool returns an error and never runs", async () => {
    const { t, run } = await ready();
    calls.length = 0;
    t.setDecision({ behavior: "deny", message: "The user denied this request." });
    const res = await run("send", { to: "a@b.com", subject: "Hi" });
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toContain("denied");
    expect(calls).toEqual([]);
  });

  test("with confirmSensitive off at query start, the handler doesn't ask", async () => {
    const { t, run } = await ready();
    const res = await run("send", { to: "a@b.com", subject: "Hi" }, false);
    expect(res.content[0]!.text).toBe("sent");
    expect(t.asked).toEqual([]);
  });

  test("read tools skip the audit table; write tools are audited", async () => {
    const { t, run } = await ready();
    await run("search", { q: "x" });
    await run("draft", { to: "a@b.com" });
    expect(t.store.listAudit("conv1").map((a) => a.tool)).toEqual(["mcp__gmail__draft"]);
  });

  test("cuts long output at the limit", async () => {
    const { run } = await ready();
    const res = await run("big", {});
    expect(res.content[0]!.text.length).toBeLessThan(TOOL_OUTPUT_LIMIT + 100);
    expect(res.content[0]!.text).toContain("Output cut");
  });

  test("an API error reaches the model as error text", async () => {
    const { t, run } = await ready();
    const res = await run("boom", { kind: "api" });
    expect(res).toMatchObject({ isError: true, content: [{ text: "Quota exceeded" }] });
    expect(t.store.getConnection("gmail")!.status).toBe("connected");
  });

  test("an auth error flips the connection to error and tells the model to reconnect", async () => {
    const { t, run } = await ready();
    const res = await run("boom", { kind: "auth" });
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toContain("reconnect it in Connectors");
    expect(t.store.getConnection("gmail")).toMatchObject({ status: "error" });
    expect(t.states.at(-1)!.connectors.find((c) => c.id === "gmail")!.status).toBe("error");
  });
});

describe("approval titles", () => {
  test("shows the connector name and the tool's title", () => {
    const t = setup();
    expect(t.mgr.titleFor("mcp__gmail__send", { to: "a@b.com", subject: "Lunch?" })).toBe("Gmail: Send email to a@b.com: Lunch?");
    expect(approvalTitle("mcp__gmail__send", { to: "a@b.com", subject: "Lunch?" })).toBe("Gmail: Send email to a@b.com: Lunch?");
  });

  test("falls back to the tool name when the title can't be built", () => {
    const t = setup();
    expect(approvalTitle("mcp__gmail__send", { to: 5 })).toBe("Gmail: send");
    expect(approvalTitle("mcp__gmail__draft", { to: "x" })).toBe("Gmail: draft");
  });

});

function t_title(tool: string, input: Record<string, unknown> = {}) {
  return approvalTitle(tool, input);
}
