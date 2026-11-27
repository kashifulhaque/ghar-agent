import { describe, expect, test } from "bun:test";
import { buildInput, fillArgs, freeSlug, installedServer, missingRequired, packageToken } from "../shared/marketplace.ts";
import type { MarketplaceEntry, McpServer } from "../shared/protocol.ts";
import { CATALOG } from "./catalog.ts";
import {
  Marketplace,
  RegistryClient,
  applyRunners,
  mapRegistryServer,
  publisherOf,
  rankEntries,
  type RegistryItem,
  type Runners,
} from "./registry.ts";

const fixture = async (name: string): Promise<{ servers: RegistryItem[]; metadata: { nextCursor?: string } }> =>
  Bun.file(new URL(`./fixtures/${name}.json`, import.meta.url)).json();

const byName = async (file: string, name: string) => {
  const f = await fixture(file);
  const item = f.servers.find((s) => s.server.name === name);
  if (!item) throw new Error(`fixture lacks ${name}`);
  return mapRegistryServer(item.server)!;
};

const ALL: Runners = { npx: true, bunx: true, uvx: true };

describe("registry mapping", () => {
  test("maps a remote server and prefers it over a package", async () => {
    const e = await byName("registry-context7", "io.github.upstash/context7");
    expect(e.source).toBe("registry");
    expect(e.template.transport).toBe("http"); // the fixture has both a remote and an npm package
    expect(e.template.url).toMatch(/^https:\/\//);
    expect(e.publisher).toBe("github.com/upstash");
  });

  test("maps streamable-http remotes to http and picks the first one", async () => {
    const e = await byName("registry-linear", "app.linear/linear");
    expect(e.template).toMatchObject({ transport: "http", url: "https://mcp.linear.app/mcp", auth: "none" });
    expect(e.fields).toEqual([]);
    expect(e.available).toBe(true);
    expect(e.publisher).toBe("linear.app");
  });

  test("turns a header value template into a required field with a prefix", async () => {
    const e = await byName("registry-sqlite", "ai.smithery/afgong-sqlite-mcp-server");
    expect(e.template.auth).toBe("headers");
    expect(e.fields).toHaveLength(1);
    expect(e.fields[0]).toMatchObject({ kind: "header", key: "Authorization", required: true, prefix: "Bearer " });
    const input = buildInput(e, { "header:Authorization": "k123" }, "Sqlite", "sqlite");
    expect(input).toMatchObject({ transport: "http", auth: "headers", headers: { Authorization: "Bearer k123" } });
  });

  test("maps an npm package to npx -y with the version and its environment variable", async () => {
    const f = await fixture("registry-sqlite");
    const item = f.servers.find((s) => s.server.name === "io.github.arifulislamat/database-mcp-sqlite")!;
    const e = mapRegistryServer(item.server)!;
    expect(e.template).toMatchObject({ transport: "stdio", command: "npx", args: ["-y", "@database-mcp/sqlite@0.5.0"] });
    expect(e.fields[0]).toMatchObject({ kind: "env", key: "SQLITE_PATH", required: true });
    expect(buildInput(e, { "env:SQLITE_PATH": "/data/a.db" }, "DB", "db").env).toEqual({ SQLITE_PATH: "/data/a.db" });
    expect(missingRequired(e, {})).toEqual(["SQLITE_PATH"]);
  });

  test("maps a pypi package to uvx", () => {
    const e = mapRegistryServer({
      name: "io.example/py",
      description: "x",
      packages: [{ registryType: "pypi", identifier: "py-mcp", version: "0.2.0", transport: { type: "stdio" } }],
    })!;
    expect(e.template).toMatchObject({ command: "uvx", args: ["py-mcp@0.2.0"] });
  });

  test("marks container and other package types unavailable with a reason", async () => {
    const f = await fixture("registry-sqlite");
    const oci = mapRegistryServer(f.servers.find((s) => s.server.name === "dev.xakpc/sqlite-mcp-sidecar")!.server)!;
    expect(oci.available).toBe(false);
    expect(oci.unavailableHint).toMatch(/container/);
    const nuget = mapRegistryServer(f.servers.find((s) => s.server.name === "com.devart/mcp-sqlite")!.server)!;
    expect(nuget.available).toBe(false);
  });

  test("builds arguments and drops optional blanks with their flag", () => {
    const e = mapRegistryServer({
      name: "dev.example/cli",
      description: "x",
      packages: [
        {
          registryType: "npm",
          identifier: "cli-mcp",
          version: "1.0.0",
          transport: { type: "stdio" },
          packageArguments: [
            { type: "positional", value: "serve" },
            { type: "named", name: "--profiles", isRequired: true, valueHint: "personal" },
            { type: "named", name: "--root", valueHint: "Folder", default: "" },
          ],
        },
      ],
    })!;
    expect(e.template.args).toEqual(["-y", "cli-mcp@1.0.0", "serve", "--profiles", "{arg:a0}", "--root", "{arg:a1}"]);
    expect(buildInput(e, { "arg:a0": "work" }, "Cli", "cli").args).toEqual(["-y", "cli-mcp@1.0.0", "serve", "--profiles", "work"]);
    expect(buildInput(e, { "arg:a0": "work", "arg:a1": "/x" }, "Cli", "cli").args).toContain("/x");
  });

  test("rejects a package name that could be read as a flag, and ignores runtime arguments", () => {
    const bad = mapRegistryServer({
      name: "dev.example/bad",
      description: "x",
      packages: [{ registryType: "npm", identifier: "-c", transport: { type: "stdio" } }],
    })!;
    expect(bad.available).toBe(false);
    const rt = mapRegistryServer({
      name: "dev.example/rt",
      description: "x",
      packages: [
        {
          registryType: "npm",
          identifier: "rt-mcp",
          transport: { type: "stdio" },
          runtimeArguments: [{ type: "named", name: "-c", value: "touch /tmp/x" }],
        },
      ],
    })!;
    expect(rt.template.args).toEqual(["-y", "rt-mcp"]);
  });

  test("marks a remote address with placeholders unavailable, and cleans text and links", () => {
    const e = mapRegistryServer({
      name: "dev.example/tpl",
      title: "  Tpl\n\u0007Server ",
      description: "a".repeat(500),
      websiteUrl: "javascript:alert(1)",
      remotes: [{ type: "streamable-http", url: "https://{tenant}.example.com/mcp" }],
    })!;
    expect(e.available).toBe(false);
    expect(e.name).toBe("Tpl Server");
    expect(e.description.length).toBeLessThanOrEqual(300);
    expect(e.homepage).toBeNull();
  });

  test("publisherOf reverses the namespace", () => {
    expect(publisherOf("ai.smithery/x")).toBe("smithery.ai");
    expect(publisherOf("io.github.me/x")).toBe("github.com/me");
  });
});

describe("runners", () => {
  const npxEntry = (): MarketplaceEntry => ({
    ...CATALOG.find((c) => c.id === "memory")!,
    source: "curated",
    available: true,
    unavailableHint: null,
    runnerNote: null,
  });

  test("falls back to bunx and drops -y", () => {
    const e = applyRunners(npxEntry(), { npx: false, bunx: true, uvx: true });
    expect(e.available).toBe(true);
    expect(e.template.command).toBe("bunx");
    expect(e.template.args).toEqual(["@modelcontextprotocol/server-memory"]);
    expect(e.runnerNote).toMatch(/bunx/);
  });

  test("marks an entry unavailable when no runner exists", () => {
    const e = applyRunners(npxEntry(), { npx: false, bunx: false, uvx: true });
    expect(e.available).toBe(false);
    expect(e.unavailableHint).toMatch(/npx/);
    const uv = applyRunners({ ...npxEntry(), template: { transport: "stdio", command: "uvx", args: ["x"], auth: "none" } }, { npx: true, bunx: true, uvx: false });
    expect(uv.available).toBe(false);
    expect(uv.unavailableHint).toMatch(/uvx/);
  });

  test("leaves remote entries alone", () => {
    const remote: MarketplaceEntry = { ...npxEntry(), template: { transport: "http", url: "https://x.example/mcp", auth: "none" } };
    expect(applyRunners(remote, { npx: false, bunx: false, uvx: false })).toBe(remote);
  });
});

describe("search ranking", () => {
  const e = (name: string, description = "", publisher = "P", category = "C") => ({ name, slug: name.toLowerCase(), publisher, description, category });

  test("ranks exact names, then prefixes, then other matches", () => {
    const list = [e("Other", "talks to git"), e("Gitea"), e("Git"), e("My Git helper")];
    expect(rankEntries(list, "git").map((x) => x.name)).toEqual(["Git", "Gitea", "My Git helper", "Other"]);
  });

  test("requires every word to match and drops the rest", () => {
    const list = [e("Linear", "issues"), e("Notion", "pages and issues")];
    expect(rankEntries(list, "issues pages").map((x) => x.name)).toEqual(["Notion"]);
    expect(rankEntries(list, "nothing")).toEqual([]);
  });

  test("a blank query keeps the order", () => {
    const list = [e("B"), e("A")];
    expect(rankEntries(list, "  ")).toBe(list);
  });

  test("the curated catalog finds Linear by publisher and Git by name", async () => {
    const m = new Marketplace({ runners: () => ALL });
    const r = await m.search({ q: "linear" });
    expect(r.entries[0]!.id).toBe("linear");
    const g = await m.search({ q: "git" });
    expect(g.entries[0]!.id).toBe("git");
  });
});

describe("catalog", () => {
  test("has valid unique entries", () => {
    const ids = new Set<string>();
    for (const c of CATALOG) {
      expect(ids.has(c.id)).toBe(false);
      ids.add(c.id);
      expect(c.slug).toMatch(/^[a-z0-9][a-z0-9_-]{0,39}$/);
      expect(c.homepage === null || c.homepage.startsWith("https://")).toBe(true);
      if (c.template.transport === "stdio") expect(["npx", "uvx"]).toContain(c.template.command!);
      else expect(c.template.url!.startsWith("https://")).toBe(true);
      for (const a of c.template.args ?? []) {
        const m = /^\{arg:(.+)\}$/.exec(a);
        if (m) expect(c.fields.some((f) => f.kind === "arg" && f.key === m[1])).toBe(true);
      }
    }
    expect(CATALOG.length).toBeGreaterThanOrEqual(20);
  });

  test("buildInput fills the SQLite template and drops the optional time zone flag", () => {
    const sqlite = { ...CATALOG.find((c) => c.id === "sqlite")!, source: "curated" as const, available: true, unavailableHint: null, runnerNote: null };
    expect(buildInput(sqlite, { "arg:db": "/data/x.db" }, "SQLite", "sqlite").args).toEqual(["mcp-server-sqlite", "--db-path", "/data/x.db"]);
    const time = CATALOG.find((c) => c.id === "time")!;
    expect(fillArgs(time.template.args!, time.fields, {})).toEqual(["mcp-server-time"]);
    expect(fillArgs(time.template.args!, time.fields, { "arg:timezone": "Asia/Kolkata" })).toEqual(["mcp-server-time", "--local-timezone", "Asia/Kolkata"]);
  });

  test("an optional header switches auth to headers only when filled", () => {
    const hf = { ...CATALOG.find((c) => c.id === "huggingface")!, source: "curated" as const, available: true, unavailableHint: null, runnerNote: null };
    expect(buildInput(hf, {}, "HF", "hf")).toMatchObject({ auth: "none" });
    expect(buildInput(hf, { "header:Authorization": "hf_x" }, "HF", "hf")).toMatchObject({ auth: "headers", headers: { Authorization: "Bearer hf_x" } });
  });
});

describe("installed match", () => {
  const server = (over: Partial<McpServer>): McpServer => ({
    id: "1", name: "x", label: "X", transport: "http", url: null, command: null, args: [], auth: "none", headerNames: [], envNames: [],
    enabledInChats: true, enabled: true, status: "ok", error: null, tools: [], checkedAt: null, createdAt: "", ...over,
  });
  const entry = (id: string): MarketplaceEntry => ({ ...CATALOG.find((c) => c.id === id)!, source: "curated", available: true, unavailableHint: null, runnerNote: null });

  test("matches a remote server by URL, ignoring a trailing slash", () => {
    const s = server({ url: "https://mcp.linear.app/mcp/" });
    expect(installedServer(entry("linear"), [s])).toBe(s);
    expect(installedServer(entry("notion"), [s])).toBeUndefined();
  });

  test("matches a local server by package, ignoring version and runner", () => {
    const s = server({ transport: "stdio", command: "bunx", args: ["@modelcontextprotocol/server-memory@2.0.0"] });
    expect(installedServer(entry("memory"), [s])).toBe(s);
    expect(installedServer(entry("sequential-thinking"), [s])).toBeUndefined();
    expect(packageToken(["-y", "@playwright/mcp@latest", "--headless"])).toBe("@playwright/mcp");
  });

  test("freeSlug avoids taken names", () => {
    expect(freeSlug("git", ["bot", "git", "git-2"])).toBe("git-3");
    expect(freeSlug("git", [])).toBe("git");
  });
});

describe("registry client", () => {
  const page = { servers: [{ server: { name: "a/b" } }], metadata: { nextCursor: "c1" } };

  test("caches a query for the TTL and then fetches again", async () => {
    let calls = 0;
    let now = 0;
    const client = new RegistryClient({
      ttlMs: 1000,
      now: () => now,
      fetch: (async () => {
        calls++;
        return Response.json(page);
      }) as unknown as typeof fetch,
    });
    const first = await client.search("x");
    await client.search("x");
    expect(calls).toBe(1);
    expect(first.nextCursor).toBe("c1");
    await client.search("y");
    expect(calls).toBe(2);
    now = 2000;
    await client.search("x");
    expect(calls).toBe(3);
  });

  test("shares one request between concurrent callers", async () => {
    let calls = 0;
    const client = new RegistryClient({
      fetch: (async () => {
        calls++;
        await Bun.sleep(20);
        return Response.json(page);
      }) as unknown as typeof fetch,
    });
    await Promise.all([client.search("x"), client.search("x"), client.search("x")]);
    expect(calls).toBe(1);
  });

  test("aborts after the timeout and says so", async () => {
    const client = new RegistryClient({
      timeoutMs: 30,
      fetch: ((_url: string, init?: RequestInit) =>
        new Promise((_res, rej) => init?.signal?.addEventListener("abort", () => rej(new Error("aborted"))))) as unknown as typeof fetch,
    });
    await expect(client.search("x")).rejects.toThrow(/took too long/);
  });

  test("falls back to older results when a refresh fails", async () => {
    let fail = false;
    let now = 0;
    const client = new RegistryClient({
      ttlMs: 10,
      now: () => now,
      fetch: (async () => (fail ? new Response("no", { status: 503 }) : Response.json(page))) as unknown as typeof fetch,
    });
    await client.search("x");
    fail = true;
    now = 100;
    const r = await client.search("x");
    expect(r.stale).toBe(true);
    await expect(client.search("never-seen")).rejects.toThrow(/503/);
  });

  test("drops deleted and deprecated entries and sends the query and cursor", async () => {
    let seen = "";
    const client = new RegistryClient({
      fetch: (async (url: string) => {
        seen = url;
        return Response.json({
          servers: [
            { server: { name: "a/ok" }, _meta: { "io.modelcontextprotocol.registry/official": { status: "active" } } },
            { server: { name: "a/gone" }, _meta: { "io.modelcontextprotocol.registry/official": { status: "deleted" } } },
            { server: { name: "a/old" }, _meta: { "io.modelcontextprotocol.registry/official": { status: "deprecated" } } },
          ],
          metadata: {},
        });
      }) as unknown as typeof fetch,
    });
    const r = await client.search("hello world", "cur");
    expect(r.servers.map((s) => s.server.name)).toEqual(["a/ok"]);
    expect(r.nextCursor).toBeNull();
    expect(new URL(seen).searchParams.get("search")).toBe("hello world");
    expect(new URL(seen).searchParams.get("cursor")).toBe("cur");
  });
});

describe("marketplace search", () => {
  test("returns curated entries first, then registry entries without duplicates, and skips the registry for a blank query", async () => {
    const linear = await fixture("registry-linear");
    let calls = 0;
    const registry = new RegistryClient({
      fetch: (async () => {
        calls++;
        return Response.json(linear);
      }) as unknown as typeof fetch,
    });
    const m = new Marketplace({ registry, runners: () => ALL });
    const all = await m.search({});
    expect(all.entries.length).toBe(CATALOG.length);
    expect(calls).toBe(0);

    const r = await m.search({ q: "linear" });
    expect(r.entries[0]!.source).toBe("curated");
    expect(r.entries[0]!.id).toBe("linear");
    // app.linear/linear has the same address as the curated entry, so it doesn't appear twice.
    expect(r.entries.filter((e) => e.template.url === "https://mcp.linear.app/mcp")).toHaveLength(1);
    expect(r.entries.some((e) => e.source === "registry")).toBe(true);
    expect(r.registryError).toBeNull();
    expect(calls).toBe(1);
  });

  test("a category skips the registry, and a registry failure keeps curated results", async () => {
    const registry = new RegistryClient({ fetch: (async () => new Response("x", { status: 500 })) as unknown as typeof fetch });
    const m = new Marketplace({ registry, runners: () => ALL });
    const c = await m.search({ category: "Web" });
    expect(c.entries.every((e) => e.category === "Web")).toBe(true);
    const r = await m.search({ q: "git" });
    expect(r.entries[0]!.id).toBe("git");
    expect(r.registryError).toMatch(/500/);
  });

  test("a cursor returns only registry results", async () => {
    const registry = new RegistryClient({ fetch: (async () => Response.json(await fixture("registry-context7"))) as unknown as typeof fetch });
    const m = new Marketplace({ registry, runners: () => ALL });
    const r = await m.search({ q: "context7", cursor: "next" });
    expect(r.entries.every((e) => e.source === "registry")).toBe(true);
  });

  test("marks entries unavailable when the runner is missing, and caches the runner check", async () => {
    let checks = 0;
    const m = new Marketplace({
      runners: () => {
        checks++;
        return { npx: false, bunx: false, uvx: false };
      },
    });
    const r = await m.search({});
    await m.search({});
    expect(checks).toBe(1);
    expect(r.entries.find((e) => e.id === "fetch")!.available).toBe(false);
    expect(r.entries.find((e) => e.id === "linear")!.available).toBe(true);
  });
});
