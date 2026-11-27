import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import { AccountManager } from "./agent/accounts.ts";
import { UsageRefresher } from "./agent/usage.ts";
import { BotManager } from "./agent/bots.ts";
import { BrowseError, Browser, fileResponse } from "./browse.ts";
import { buildDeniedTest, FileIndex } from "./files.ts";
import { homeStats } from "./home.ts";
import { listFolders } from "./folders.ts";
import { MAX_UPLOAD_BYTES } from "./uploads.ts";
import { type QueryFn, SessionManager, UserError } from "./agent/session.ts";
import { Auth, AuthError, RateLimiter } from "./auth/passkey.ts";
import { Bus } from "./bus.ts";
import { loadConnectorKey } from "./connectors/crypto.ts";
import { PRIVACY_HTML, TERMS_HTML } from "./http/legal.ts";
import { ConnectorManager } from "./connectors/manager.ts";
import { CONNECTORS } from "./connectors/registry.ts";
import { McpManager } from "./mcp/manager.ts";
import { Marketplace } from "./mcp/registry.ts";
import { type Config, loadConfig } from "./config.ts";
import { openDb } from "./db/index.ts";
import { Store } from "./db/store.ts";
import { SECURITY_HEADERS, clientIp, isAllowedPushEndpoint, json, requestOriginOk } from "./http/security.ts";
import { log, logError } from "./log.ts";
import { PushService } from "./push.ts";
import type { Account, Health } from "./shared/protocol.ts";
import { Hub, type WsData } from "./ws/hub.ts";
import { TerminalManager } from "./terminal/manager.ts";
import { ComputerManager } from "./computer/manager.ts";
import { VNC_SOCKET_PATH, upgradeVnc, vncHandlers } from "./computer/socket.ts";
import { terminalHandlers, terminalSocketId, upgradeTerminal } from "./terminal/socket.ts";

const repoRoot = resolve(import.meta.dir, "..");

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

type RouteRequest = Request & { params?: Record<string, string> };

async function readJson<T extends z.ZodType>(req: Request, schema: T): Promise<z.infer<T>> {
  let raw: unknown;
  try {
    raw = await req.json();
  } catch {
    throw new HttpError(400, "The request body isn't valid JSON.");
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new HttpError(400, "The request body isn't valid.");
  return parsed.data;
}

const accountSchema = z.enum(["personal", "work"]);
const effortSchema = z.enum(["low", "medium", "high", "xhigh", "max"]);
const thinkingSchema = z.enum(["summarized", "omitted"]);
const modeSchema = z.enum(["default", "acceptEdits", "auto", "plan", "bypassPermissions"]);
const scheduleSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("interval"), minutes: z.number().int() }),
  z.object({
    kind: z.literal("daily"),
    time: z.string().max(5),
    days: z.array(z.number().int().min(0).max(6)).max(7).optional(),
  }),
  z.object({ kind: z.literal("once"), at: z.string().max(40) }),
]);
const connectorIdSchema = z.enum(["gmail", "gcalendar", "gdrive", "github"]);
const providerSchema = z.enum(["google", "github"]);
const mcpMap = z.record(z.string().min(1).max(100), z.string().max(4000).nullable());
const mcpFields = {
  label: z.string().trim().min(1).max(60),
  name: z.string().trim().max(40).optional(),
  transport: z.enum(["http", "sse", "stdio"]),
  url: z.string().trim().max(2000).optional(),
  command: z.string().trim().max(1000).optional(),
  args: z.array(z.string().max(2000)).max(50).optional(),
  auth: z.enum(["none", "headers", "oauth"]).optional(),
  headers: mcpMap.optional(),
  env: mcpMap.optional(),
  enabledInChats: z.boolean().optional(),
  enabled: z.boolean().optional(),
};
const botFields = {
  name: z.string().trim().min(1).max(60),
  avatar: z.string().trim().min(1).max(64).optional(),
  instructions: z.string().max(20_000),
  account: accountSchema.optional(),
  model: z.string().min(1).max(100).optional(),
  effort: effortSchema.nullable().optional(),
  permissionMode: modeSchema.optional(),
  cwd: z.string().min(1).max(4096).optional(),
  shareMemory: z.boolean().optional(),
  connectors: z.array(connectorIdSchema).max(10).optional(),
  mcpServers: z.array(z.string().min(1).max(100)).max(50).optional(),
};
const routineFields = {
  name: z.string().trim().min(1).max(80),
  prompt: z.string().trim().min(1).max(8000),
  schedule: scheduleSchema,
};

function contentDisposition(kind: string, name: string): string {
  const ascii = name.replace(/[^\x20-\x7e]|["\\]/g, "_");
  return `${kind === "image" ? "inline" : "attachment"}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

function legalPage(html: string): Response {
  return new Response(html, {
    headers: { ...SECURITY_HEADERS, "Content-Type": "text/html; charset=utf-8", "Cache-Control": "public, max-age=3600" },
  });
}

export interface AppOptions {
  queryFn?: QueryFn;
  /** Overrides the UI entry for tests. Defaults to web/index.html when it exists. */
  ui?: unknown;
  /** Set to false to keep routines from running, for example in tests. */
  scheduler?: boolean;
  /** Replaces fetch for OAuth and service calls, for tests. */
  connectorFetch?: typeof fetch;
  /** Overrides the terminal's shell, for tests. Defaults to $SHELL. */
  terminalShell?: string;
  /** Replaces the computer manager, for tests with a fake QEMU. */
  computer?: ComputerManager;
  /** Replaces the MCP marketplace, for tests that must not reach the registry. */
  marketplace?: Marketplace;
}

export async function createApp(cfg: Config, options: AppOptions = {}) {
  const db = openDb(join(cfg.dataDir, "bot.sqlite"));
  const store = new Store(db);
  const bus = new Bus();
  const accounts = new AccountManager(store, cfg, (list) => bus.accounts(list));
  const sessions = new SessionManager({ cfg, store, accounts, bus, queryFn: options.queryFn });
  const usage = new UsageRefresher({
    cfg,
    accounts,
    idleQuery: (a) => sessions.idleQuery(a),
    queryFn: options.queryFn,
  });
  const auth = new Auth(cfg, store);
  const push = new PushService(cfg, store);
  const bots = new BotManager({ cfg, store, sessions, accounts, bus });
  const connectors = new ConnectorManager({
    cfg,
    store,
    key: loadConnectorKey(cfg.dataDir),
    bus,
    host: sessions,
    defs: CONNECTORS,
    fetch: options.connectorFetch,
  });
  sessions.connectorRuntime = connectors;
  const mcp = new McpManager({ cfg, store, key: loadConnectorKey(cfg.dataDir), bus, host: sessions, fetch: options.connectorFetch });
  sessions.mcpRuntime = mcp;
  const marketplace = options.marketplace ?? new Marketplace();
  const terminals = new TerminalManager({
    homeDir: cfg.homeDir,
    enabled: cfg.terminal.enabled,
    maxSessions: cfg.terminal.maxSessions,
    idleMs: cfg.terminal.idleMs,
    ...(options.terminalShell && { shell: options.terminalShell }),
    onChange: (list) => bus.terminals(list),
    audit: (decision, detail) => store.audit(null, "terminal", detail, decision),
  });
  terminals.start();
  const computer =
    options.computer ??
    new ComputerManager({ cfg: cfg.computer, audit: (decision, detail) => store.audit(null, "computer", detail, decision) });
  computer.subscribe((state) => bus.computer(state));
  sessions.computer = computer;
  const hub = new Hub({ cfg, auth, store, sessions, accounts, push, bots, connectors, terminals, mcp, computer });
  bus.attach(hub);
  sessions.recover();
  if (options.scheduler !== false) bots.start();
  if (options.scheduler !== false) mcp.start();
  // Restores host services that an earlier run stopped, or adopts a computer that's still on.
  void computer.start().catch((err) => logError("Computer start-up check failed", err));

  const files = new FileIndex({
    roots: [cfg.workspaceDir, cfg.homeDir],
    home: cfg.homeDir,
    denied: buildDeniedTest(cfg.homeDir, [cfg.dataDir]),
  });
  // ---- File browser setup (owner: files agent) ----
  const browser = new Browser(cfg);
  const asHttpError = (err: unknown) => (err instanceof BrowseError ? new HttpError(err.status, err.message) : err);
  /** Runs a browser call and maps its errors to HTTP statuses. */
  const browse = (run: () => Response): Response => {
    try {
      return run();
    } catch (err) {
      throw asHttpError(err);
    }
  };
  const authLimiter = new RateLimiter(20, 60_000);
  const termSockets = terminalHandlers<WsData>(terminals);
  const vncSockets = vncHandlers<WsData>(computer);
  // Assigned after Bun.serve starts. Handlers run only once the server is up.
  let server!: ReturnType<typeof Bun.serve<WsData>>;

  /** Wraps a handler with the origin check, authentication, and error mapping. */
  const api =
    (handler: (req: RouteRequest) => Response | Promise<Response>, opts: { public?: boolean; limited?: boolean } = {}) =>
    async (req: Request): Promise<Response> => {
      try {
        if (!requestOriginOk(req, cfg)) throw new HttpError(403, "The request origin isn't allowed.");
        if (opts.limited && !authLimiter.allow(clientIp(server.requestIP(req)?.address, req.headers.get("x-forwarded-for")))) throw new HttpError(429, "Too many attempts. Try again soon.");
        if (!opts.public && !auth.isAuthenticated(req)) throw new HttpError(401, "Sign in first.");
        return await handler(req as RouteRequest);
      } catch (err) {
        if (err instanceof HttpError || err instanceof AuthError || err instanceof UserError) {
          const status = err instanceof UserError ? 400 : err.status;
          return json({ error: err.message }, status);
        }
        logError(`${req.method} ${new URL(req.url).pathname} failed`, err);
        return json({ error: "The server hit an unexpected error." }, 500);
      }
    };

  const withCookie = (cookie: string) => ({ "Set-Cookie": cookie });
  const param = (req: RouteRequest, name: string) => req.params?.[name] ?? "";

  const health = (): Health => {
    let dbOk = true;
    try {
      db.query("SELECT 1").get();
    } catch {
      dbOk = false;
    }
    const entry = (a: Account) => ({
      loggedIn: accounts.loggedIn(a),
      credentialExpiresAt: accounts.state(a).credentialExpiresAt,
    });
    return {
      ok: dbOk,
      db: dbOk,
      liveQueries: sessions.liveCount(),
      maxLiveQueries: cfg.maxLiveQueries,
      accounts: { personal: entry("personal"), work: entry("work") },
      version: cfg.version,
    };
  };

  // The UI entry is imported at run time so the server still starts before web/ exists.
  let ui = options.ui;
  const uiEntry = join(repoRoot, "web", "index.html");
  if (ui === undefined && existsSync(uiEntry)) ui = (await import(uiEntry)).default;
  const uiRoute = ui ?? (() => new Response("The web UI isn't built yet.", { status: 503, headers: SECURITY_HEADERS }));

  // Files in web/public need fixed root URLs, which Bun's HTML bundle can't
  // give them: PWA files, and the prebuilt KaTeX, Mermaid, and Shiki bundles.
  const publicDir = resolve(repoRoot, "web", "public");
  const publicFile = async (req: Request): Promise<Response> => {
    let path: string;
    try {
      path = decodeURIComponent(new URL(req.url).pathname);
    } catch {
      return new Response("Not found.", { status: 404, headers: SECURITY_HEADERS });
    }
    const full = resolve(publicDir, `.${path}`);
    const file = Bun.file(full);
    if (!full.startsWith(`${publicDir}/`) || path.includes("\0") || !(await file.exists())) {
      return new Response("Not found.", { status: 404, headers: SECURITY_HEADERS });
    }
    const types: Record<string, string> = {
      ".webmanifest": "application/manifest+json",
      ".js": "text/javascript; charset=utf-8",
      ".css": "text/css; charset=utf-8",
      ".woff2": "font/woff2",
      ".svg": "image/svg+xml",
    };
    const ext = full.slice(full.lastIndexOf("."));
    // Chunks and fonts with a content hash in the name never change. Entry
    // files such as /vendor/mermaid.js keep their names, so they revalidate.
    const immutable = /-[a-z0-9]{8}\.[a-z0-9]+$/.test(path) || path.startsWith("/katex/fonts/") || path.startsWith("/fonts/");
    return new Response(file, {
      headers: {
        ...SECURITY_HEADERS,
        "Content-Type": types[ext] ?? (file.type || "application/octet-stream"),
        "Cache-Control": immutable ? "public, max-age=31536000, immutable" : "no-cache",
        ...(path === "/sw.js" ? { "Service-Worker-Allowed": "/" } : {}),
      },
    });
  };

  const routes = {
    "/": uiRoute,
    "/enroll": uiRoute,
    "/manifest.webmanifest": { GET: publicFile },
    "/sw.js": { GET: publicFile },
    "/icons/*": { GET: publicFile },
    "/katex/*": { GET: publicFile },
    "/fonts/*": { GET: publicFile },
    "/vendor/*": { GET: publicFile },
    "/healthz": { GET: () => json(health()) },
    // Public, for Google's OAuth consent screen.
    "/privacy": { GET: () => legalPage(PRIVACY_HTML) },
    "/terms": { GET: () => legalPage(TERMS_HTML) },
    "/api/session": { GET: api((req) => json(auth.sessionInfo(req)), { public: true }) },

    "/api/auth/login/options": { POST: api(async () => json(await auth.loginOptions()), { public: true, limited: true }) },
    "/api/auth/login/verify": {
      POST: api(
        async (req) => {
          const body = await readJson(req, z.looseObject({ id: z.string() }));
          const cookie = await auth.loginVerify(body as never);
          return json({ ok: true }, 200, withCookie(cookie));
        },
        { public: true, limited: true },
      ),
    },
    "/api/auth/register/options": {
      POST: api(
        async (req) => {
          const body = await readJson(req, z.object({ token: z.string().min(1).max(200) }));
          return json(await auth.registerOptions(body.token));
        },
        { public: true, limited: true },
      ),
    },
    "/api/auth/register/verify": {
      POST: api(
        async (req) => {
          const body = await readJson(
            req,
            z.object({
              token: z.string().min(1).max(200),
              label: z.string().max(80).optional(),
              response: z.looseObject({ id: z.string() }),
            }),
          );
          const cookie = await auth.registerVerify(body.token, body.label, body.response as never);
          return json({ ok: true }, 200, withCookie(cookie));
        },
        { public: true, limited: true },
      ),
    },
    "/api/auth/logout": {
      POST: api((req) => json({ ok: true }, 200, withCookie(auth.logout(req))), { public: true }),
    },

    "/api/conversations": {
      GET: api((req) => json(sessions.list(new URL(req.url).searchParams.get("archived") === "1"))),
      POST: api(async (req) => {
        const body = await readJson(
          req,
          z.object({
            model: z.string().min(1).max(100).optional(),
            account: accountSchema.optional(),
            effort: effortSchema.nullable().optional(),
            thinkingDisplay: thinkingSchema.optional(),
            permissionMode: modeSchema.optional(),
            cwd: z.string().min(1).max(4096).optional(),
          }),
        );
        return json(sessions.createConversation(body));
      }),
    },
    "/api/conversations/:id": {
      PATCH: api(async (req) => {
        const body = await readJson(
          req,
          z.object({
            title: z.string().min(1).max(200).optional(),
            pinned: z.boolean().optional(),
            archived: z.boolean().optional(),
            cwd: z.string().min(1).max(4096).optional(),
            mcpServers: z.array(z.string().min(1).max(100)).max(100).nullable().optional(),
            connectors: z.array(connectorIdSchema).max(20).nullable().optional(),
          }),
        );
        return json(sessions.patchConversation(param(req, "id"), body));
      }),
      DELETE: api((req) => {
        sessions.deleteConversation(param(req, "id"));
        return json({ ok: true });
      }),
    },
    "/api/conversations/:id/events": {
      GET: api((req) => {
        const id = param(req, "id");
        if (!sessions.snapshot(id)) throw new HttpError(404, "That conversation doesn't exist.");
        const q = new URL(req.url).searchParams;
        const after = Math.max(0, Number.parseInt(q.get("after") ?? "0", 10) || 0);
        const limit = Math.min(1000, Math.max(1, Number.parseInt(q.get("limit") ?? "500", 10) || 500));
        return json(store.listEvents(id, after, limit));
      }),
    },
    "/api/folders": {
      GET: api((req) => {
        const q = new URL(req.url).searchParams;
        const raw = q.get("path");
        const path = raw ? raw : q.get("start") === "workspace" ? cfg.workspaceDir : sessions.defaultChatCwd();
        return json(listFolders(cfg, path, sessions.recentFolders()));
      }),
    },
    "/api/bots": {
      GET: api(() => json(bots.list())),
      POST: api(async (req) => json(bots.create(await readJson(req, z.object(botFields))))),
    },
    "/api/bots/:id": {
      PATCH: api(async (req) => {
        const body = await readJson(req, z.object({ ...botFields, paused: z.boolean() }).partial());
        return json(await bots.update(param(req, "id"), body));
      }),
      DELETE: api((req) => {
        bots.remove(param(req, "id"));
        return json({ ok: true });
      }),
    },
    "/api/bots/:id/reset": { POST: api((req) => json(bots.resetThread(param(req, "id")))) },
    "/api/bots/:id/runs": { GET: api((req) => json(bots.runs(param(req, "id")))) },
    "/api/bots/:id/memory": { GET: api((req) => json(bots.memory(param(req, "id")))) },
    "/api/bots/:id/routines": {
      POST: api(async (req) => json(bots.addRoutine(param(req, "id"), await readJson(req, z.object(routineFields))))),
    },
    "/api/routines/:id": {
      PATCH: api(async (req) => {
        const body = await readJson(req, z.object({ ...routineFields, enabled: z.boolean() }).partial());
        return json(bots.updateRoutine(param(req, "id"), body));
      }),
      DELETE: api((req) => {
        bots.deleteRoutine(param(req, "id"));
        return json({ ok: true });
      }),
    },
    "/api/routines/:id/run": {
      POST: api((req) => {
        const conversationId = bots.runRoutine(param(req, "id"), "user");
        if (!conversationId) throw new HttpError(409, "The routine couldn't start. Try again.");
        return json({ conversationId });
      }),
    },
    "/api/connectors": { GET: api(() => json(connectors.state())) },
    "/api/connectors/providers/:provider": {
      PUT: api(async (req) => {
        const provider = providerSchema.safeParse(param(req, "provider"));
        if (!provider.success) throw new HttpError(404, "That provider doesn't exist.");
        const body = await readJson(req, z.object({ clientId: z.string().trim().min(1).max(500), clientSecret: z.string().trim().min(1).max(500) }));
        return json(connectors.setProviderClient(provider.data, body.clientId, body.clientSecret));
      }),
      DELETE: api((req) => {
        const provider = providerSchema.safeParse(param(req, "provider"));
        if (!provider.success) throw new HttpError(404, "That provider doesn't exist.");
        return json(connectors.clearProviderClient(provider.data));
      }),
    },
    // Public on purpose: the SameSite=Strict cookie isn't sent on the provider's redirect, so the
    // single-use state authorizes the call. It answers with a redirect, because the CSP blocks inline scripts.
    "/api/connectors/oauth/callback": {
      GET: api(
        async (req) => {
          const q = new URL(req.url).searchParams;
          const state = q.get("state") ?? "";
          // One redirect URI serves both: the state says whether it belongs to a connector or an MCP server.
          const kind = store.oauthStateKind(state);
          const isMcp = kind === "mcp";
          const to = (params: Record<string, string>) =>
            new Response(null, {
              status: 303,
              headers: { ...SECURITY_HEADERS, Location: `/?${new URLSearchParams({ view: isMcp ? "mcp" : "connectors", ...params })}` },
            });
          const denied = q.get("error");
          if (denied) {
            // The route is public, so only a state this server issued earns the provider's text. Otherwise
            // anyone could craft a link that shows arbitrary text in the signed-in UI.
            if (kind === null) return to({ connectError: "The sign-in response is invalid. Start again from the Connectors or MCP servers page." });
            connectors.discardState(state);
            return to({ connectError: `The provider returned "${denied.slice(0, 100)}".` });
          }
          const code = q.get("code");
          if (!code || !state) return to({ connectError: `The sign-in response is incomplete. Start again from ${isMcp ? "MCP servers" : "Connectors"}.` });
          try {
            return to({ connected: await (isMcp ? mcp : connectors).handleCallback(code, state) });
          } catch (err) {
            if (!(err instanceof UserError)) logError("The OAuth callback failed", err);
            return to({ connectError: err instanceof UserError ? err.message : "The sign-in failed. Try again." });
          }
        },
        { public: true, limited: true },
      ),
    },
    "/api/connectors/:id": {
      PATCH: api(async (req) => {
        const body = await readJson(req, z.object({ enabledInChats: z.boolean().optional(), confirmSensitive: z.boolean().optional() }));
        return json(connectors.update(param(req, "id"), body));
      }),
      DELETE: api(async (req) => json(await connectors.disconnect(param(req, "id")))),
    },
    "/api/connectors/:id/connect": { POST: api((req) => json({ url: connectors.startConnect(param(req, "id")) })) },
    "/api/connectors/:id/test": { POST: api(async (req) => json(await connectors.test(param(req, "id")))) },
    "/api/mcp-servers": {
      GET: api(() => json(mcp.list())),
      POST: api(async (req) => json(await mcp.create(await readJson(req, z.object(mcpFields))))),
    },
    "/api/mcp-servers/:id": {
      PATCH: api(async (req) => json(await mcp.update(param(req, "id"), await readJson(req, z.object(mcpFields).partial())))),
      DELETE: api(async (req) => {
        await mcp.remove(param(req, "id"));
        return json({ ok: true });
      }),
    },
    "/api/mcp-servers/:id/check": { POST: api(async (req) => json(await mcp.check(param(req, "id")))) },
    "/api/mcp-servers/:id/connect": { POST: api(async (req) => json({ url: await mcp.startConnect(param(req, "id")) })) },
    "/api/mcp-servers/:id/tools/:tool": {
      PUT: api(async (req) => {
        const body = await readJson(req, z.object({ autoApprove: z.boolean() }));
        return json(mcp.setToolAutoApprove(param(req, "id"), param(req, "tool"), body.autoApprove));
      }),
    },
    "/api/approvals": { GET: api(() => json(sessions.broker.pendingApprovals())) },
    "/api/accounts": { GET: api(() => json(accounts.list())) },
    "/api/accounts/refresh": { POST: api(async () => json(await usage.refreshAll())) },
    "/api/models": {
      GET: api((req) => {
        const requested = new URL(req.url).searchParams.get("account") ?? cfg.defaultAccount;
        const parsed = accountSchema.safeParse(requested);
        if (!parsed.success) throw new HttpError(400, "The account must be personal or work.");
        return json(sessions.models(parsed.data));
      }),
    },
    "/api/uploads": {
      POST: api(async (req) => {
        const conversationId = new URL(req.url).searchParams.get("conversationId") ?? "";
        if (!sessions.snapshot(conversationId)) throw new HttpError(404, "That conversation doesn't exist.");
        const length = Number(req.headers.get("content-length") ?? 0);
        if (length > MAX_UPLOAD_BYTES + 1024 * 1024) throw new HttpError(413, "The file is larger than 25 MB.");
        let form: FormData;
        try {
          form = await req.formData();
        } catch {
          throw new HttpError(400, "The upload isn't a valid multipart form.");
        }
        const file = form.get("file");
        if (!(file instanceof File)) throw new HttpError(400, 'The form needs a "file" field.');
        return json(await sessions.uploads.save(conversationId, file));
      }),
    },
    "/api/uploads/:id": {
      GET: api((req) => {
        const upload = sessions.uploads.find(param(req, "id"));
        if (!upload) throw new HttpError(404, "That upload doesn't exist.");
        return new Response(Bun.file(upload.path), {
          headers: {
            ...SECURITY_HEADERS,
            "Content-Type": upload.mime,
            "Content-Disposition": contentDisposition(upload.kind, upload.name),
            "Cache-Control": "private, max-age=3600",
          },
        });
      }),
    },
    "/api/files": {
      GET: api((req) => json(files.search(new URL(req.url).searchParams.get("q") ?? "", 50))),
    },
    "/api/commands": {
      GET: api((req) => json(sessions.commands(new URL(req.url).searchParams.get("conversationId") ?? undefined))),
    },
    "/api/terminals": {
      GET: api(() => {
        if (!terminals.enabled) throw new HttpError(404, "The terminal is turned off.");
        return json(terminals.list());
      }),
      POST: api(async (req) => {
        if (!terminals.enabled) throw new HttpError(404, "The terminal is turned off.");
        const body = await readJson(req, z.object({ cwd: z.string().max(1000).optional(), cols: z.number().int().min(1).max(1000), rows: z.number().int().min(1).max(1000) }));
        return json(terminals.create(body));
      }),
    },
    "/api/terminals/:id": {
      PATCH: api(async (req) => {
        if (!terminals.enabled) throw new HttpError(404, "The terminal is turned off.");
        const body = await readJson(req, z.object({ title: z.string().min(1).max(200) }));
        const updated = terminals.rename(param(req, "id"), body.title);
        if (!updated) throw new HttpError(404, "That terminal doesn't exist.");
        return json(updated);
      }),
      DELETE: api((req) => {
        if (!terminals.enabled) throw new HttpError(404, "The terminal is turned off.");
        if (!terminals.remove(param(req, "id"))) throw new HttpError(404, "That terminal doesn't exist.");
        return json({ ok: true });
      }),
    },
    "/api/computer": {
      GET: api(() => {
        if (!computer.enabled) throw new HttpError(404, "The computer is turned off.");
        return json(computer.state());
      }),
    },
    "/api/computer/power": {
      POST: api(async (req) => {
        if (!computer.enabled) throw new HttpError(404, "The computer is turned off.");
        const body = await readJson(req, z.object({ on: z.boolean() }));
        return json(computer.requestPower(body.on).state);
      }),
    },
    "/api/push/key": { GET: api(() => json({ publicKey: push.publicKey })) },
    "/api/push/subscribe": {
      POST: api(async (req) => {
        const body = await readJson(
          req,
          z.object({
            endpoint: z.url().max(2000).refine(isAllowedPushEndpoint, "The push service is not supported."),
            expirationTime: z.number().nullable().optional(),
            keys: z.object({ p256dh: z.string().max(500), auth: z.string().max(500) }),
          }),
        );
        store.savePushSubscription(body.endpoint, body);
        return json({ ok: true });
      }),
    },
    "/api/push/unsubscribe": {
      POST: api(async (req) => {
        const body = await readJson(req, z.object({ endpoint: z.string().max(2000) }));
        store.deletePushSubscription(body.endpoint);
        return json({ ok: true });
      }),
    },
    // ---- File browser routes (owner: files agent) ----
    "/api/browse": {
      GET: api((req) =>
        browse(() => {
          // Without a path, list the folder the last chat used, or the home folder when that isn't browsable.
          const path = new URL(req.url).searchParams.get("path");
          if (path) return json(browser.list(path));
          try {
            return json(browser.list(sessions.defaultChatCwd()));
          } catch (err) {
            if (!(err instanceof BrowseError)) throw err;
            return json(browser.list(cfg.homeDir));
          }
        }),
      ),
      DELETE: api((req) => {
        const q = new URL(req.url).searchParams;
        return browse(() => {
          browser.remove(q.get("path"), q.get("recursive") === "1");
          return json({ ok: true });
        });
      }),
    },
    "/api/browse/file": {
      GET: api((req) => {
        const q = new URL(req.url).searchParams;
        return browse(() => fileResponse(browser.file(q.get("path")), q.get("download") === "1"));
      }),
    },
    "/api/browse/upload": {
      POST: api(async (req) => {
        const q = new URL(req.url).searchParams;
        const length = Number(req.headers.get("content-length") ?? 0);
        if (length > MAX_UPLOAD_BYTES + 1024 * 1024) throw new HttpError(413, "The file is larger than 25 MB.");
        let form: FormData;
        try {
          form = await req.formData();
        } catch {
          throw new HttpError(400, "The upload isn't a valid multipart form.");
        }
        const file = form.get("file");
        if (!(file instanceof File)) throw new HttpError(400, 'The form needs a "file" field.');
        try {
          return json(await browser.upload(q.get("path"), file, q.get("overwrite") === "1"));
        } catch (err) {
          throw asHttpError(err);
        }
      }),
    },
    "/api/browse/mkdir": {
      POST: api(async (req) => {
        const body = await readJson(req, z.object({ path: z.string().max(4096) }));
        return browse(() => json(browser.mkdir(body.path), 201));
      }),
    },
    "/api/browse/rename": {
      POST: api(async (req) => {
        const body = await readJson(req, z.object({ path: z.string().max(4096), name: z.string().min(1).max(255) }));
        return browse(() => json(browser.rename(body.path, body.name)));
      }),
    },
    // ---- MCP marketplace routes (owner: marketplace agent) ----
    "/api/mcp-marketplace": {
      GET: api(async (req) => {
        const q = new URL(req.url).searchParams;
        return json(await marketplace.search({ q: q.get("q") ?? "", category: q.get("category") ?? undefined, cursor: q.get("cursor") }));
      }),
    },
    // ---- Homepage and usage routes (owner: homepage agent) ----
    "/api/home": {
      GET: api(() =>
        json(
          homeStats({
            store,
            accounts,
            version: cfg.version,
            workspaceDir: cfg.workspaceDir,
            timeZone: cfg.timeZone,
            liveQueries: () => sessions.liveCount(),
            maxLiveQueries: cfg.maxLiveQueries,
          }),
        ),
      ),
    },
  };

  server = Bun.serve<WsData>({
    hostname: cfg.host,
    port: cfg.port,
    maxRequestBodySize: MAX_UPLOAD_BYTES + 5 * 1024 * 1024,
    routes: routes as never,
    fetch(req, srv) {
      const { pathname } = new URL(req.url);
      if (pathname === "/ws") return hub.upgrade(req, srv) ?? undefined;
      const terminalId = terminalSocketId(pathname);
      if (terminalId !== null) {
        return upgradeTerminal(req, srv, terminalId, { subs: new Set<string>(), replays: new Map<string, number>() }, { cfg, auth, terminals }) ?? undefined;
      }
      if (pathname === VNC_SOCKET_PATH) {
        return upgradeVnc(req, srv, { subs: new Set<string>(), replays: new Map<string, number>() }, { cfg, auth, computer }) ?? undefined;
      }
      return new Response("Not found", { status: 404, headers: SECURITY_HEADERS });
    },
    websocket: {
      ...hub.websocket,
      // Terminal sockets carry `data.term` and display sockets `data.vnc`. Both skip the hub's handlers.
      open: (ws) => (ws.data.term ? termSockets.open(ws) : ws.data.vnc ? vncSockets.open(ws) : hub.websocket.open?.(ws)),
      message: (ws, raw) => (ws.data.term ? termSockets.message(ws, raw) : ws.data.vnc ? vncSockets.message(ws, raw) : hub.websocket.message?.(ws, raw)),
      close: (ws, code, reason) => (ws.data.term ? termSockets.close(ws) : ws.data.vnc ? vncSockets.close(ws) : hub.websocket.close?.(ws, code, reason)),
      drain: (ws) => (ws.data.term ? undefined : ws.data.vnc ? vncSockets.drain(ws) : hub.websocket.drain?.(ws)),
    },
    error(err) {
      logError("Unhandled server error", err);
      return json({ error: "The server hit an unexpected error." }, 500);
    },
  });

  log(`Claude bot ${cfg.version} listening on http://${cfg.host}:${server.port}`, {
    origin: cfg.publicOrigin,
    auth: cfg.devNoAuth ? "DISABLED (dev)" : "passkey",
  });

  return {
    server,
    store,
    sessions,
    hub,
    auth,
    accounts,
    bots,
    connectors,
    mcp,
    terminals,
    computer,
    async stop() {
      bots.stop();
      mcp.stop();
      sessions.shutdown();
      await terminals.shutdown();
      await computer.shutdown();
      await server.stop(true);
      db.close();
    },
  };
}

if (import.meta.main) {
  const cfg = loadConfig();
  const app = await createApp(cfg);
  let stopping = false;
  const shutdown = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    log(`Received ${signal}. Shutting down.`);
    await app.stop();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

