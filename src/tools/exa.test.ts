import { describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AccountManager, buildEnv } from "../agent/accounts.ts";
import { SessionManager } from "../agent/session.ts";
import { loadConfig } from "../config.ts";
import { openDb } from "../db/index.ts";
import { Store } from "../db/store.ts";
import {
  EXA_ALLOWED_TOOLS,
  EXA_PROMPT,
  ExaClient,
  MAX_OUTPUT_CHARS,
  type FetchFn,
  errorMessage,
  exaOptions,
  guard,
} from "./exa.ts";

// A placeholder, not a real key.
const KEY = "test-key-placeholder";

interface Call {
  url: string;
  method?: string;
  headers: Record<string, string>;
  body: any;
}

function fakeFetch(status: number, json: unknown) {
  const calls: Call[] = [];
  const fetchFn: FetchFn = async (url, init) => {
    calls.push({
      url,
      method: init?.method,
      headers: init?.headers as Record<string, string>,
      body: JSON.parse(String(init?.body)),
    });
    return new Response(JSON.stringify(json), { status });
  };
  return { calls, client: new ExaClient(KEY, fetchFn) };
}

describe("request shapes", () => {
  test("search posts to /search with the key header and compact defaults", async () => {
    const f = fakeFetch(200, { results: [] });
    await f.client.search({ query: "bun sqlite" });
    const [c] = f.calls;
    expect(c!.url).toBe("https://api.exa.ai/search");
    expect(c!.method).toBe("POST");
    expect(c!.headers["x-api-key"]).toBe(KEY);
    expect(c!.body).toEqual({
      query: "bun sqlite",
      numResults: 8,
      contents: { highlights: { maxCharacters: 1500 } },
    });
  });

  test("search maps every option and clamps the result count", async () => {
    const f = fakeFetch(200, { results: [] });
    await f.client.search({
      query: "q",
      num_results: 99,
      type: "deep",
      category: "news",
      include_domains: ["a.com"],
      exclude_domains: ["b.com"],
      start_published_date: "2026-01-02",
      end_published_date: "2026-02-03T04:05:06Z",
      content: "both",
      max_characters: 500,
    });
    expect(f.calls[0]!.body).toEqual({
      query: "q",
      numResults: 25,
      type: "deep",
      category: "news",
      includeDomains: ["a.com"],
      excludeDomains: ["b.com"],
      startPublishedDate: "2026-01-02T00:00:00.000Z",
      endPublishedDate: "2026-02-03T04:05:06Z",
      contents: { highlights: { maxCharacters: 1500 }, text: { maxCharacters: 500 } },
    });
  });


  test("get_contents posts urls with a text cap and optional live crawl", async () => {
    const f = fakeFetch(200, { results: [] });
    await f.client.getContents({ urls: ["https://x.dev/a"] });
    expect(f.calls[0]!.url).toBe("https://api.exa.ai/contents");
    expect(f.calls[0]!.body).toEqual({ urls: ["https://x.dev/a"], text: { maxCharacters: 10000 } });
    await f.client.getContents({ urls: ["https://x.dev/a"], max_characters: 200, livecrawl: true });
    expect(f.calls[1]!.body).toEqual({ urls: ["https://x.dev/a"], text: { maxCharacters: 200 }, maxAgeHours: 0 });
  });

  test("find_similar posts to /findSimilar", async () => {
    const f = fakeFetch(200, { results: [] });
    await f.client.findSimilar({ url: "https://x.dev", num_results: 3, exclude_source_domain: true, exclude_domains: ["y.com"] });
    expect(f.calls[0]!.url).toBe("https://api.exa.ai/findSimilar");
    expect(f.calls[0]!.headers["x-api-key"]).toBe(KEY);
    expect(f.calls[0]!.body).toMatchObject({
      url: "https://x.dev",
      numResults: 3,
      excludeSourceDomain: true,
      excludeDomains: ["y.com"],
    });
  });

  test("answer posts to /answer", async () => {
    const f = fakeFetch(200, { answer: "42", citations: [] });
    await f.client.answer({ query: "meaning of life" });
    expect(f.calls[0]!.url).toBe("https://api.exa.ai/answer");
    expect(f.calls[0]!.body).toEqual({ query: "meaning of life" });
  });
});

describe("output", () => {
  test("formats title, URL, date, author, and highlights", async () => {
    const f = fakeFetch(200, {
      results: [
        { title: "Post", url: "https://a.com/p", publishedDate: "2026-05-01T00:00:00.000Z", author: "Ada", highlights: ["one\ntwo", "three"] },
        { url: "https://b.com", text: "Body text" },
      ],
    });
    const out = await f.client.search({ query: "q" });
    expect(out).toBe(
      [
        "1. Post",
        "URL: https://a.com/p",
        "Published: 2026-05-01T00:00:00.000Z",
        "Author: Ada",
        "Highlights:\n- one two\n- three",
        "",
        "2. (untitled)",
        "URL: https://b.com",
        "Text:\nBody text",
      ].join("\n"),
    );
  });

  test("says so when there are no results", async () => {
    expect(await fakeFetch(200, { results: [] }).client.search({ query: "q" })).toBe("No results.");
  });

  test("cuts long output and says so", async () => {
    const results = Array.from({ length: 20 }, (_, i) => ({ title: `T${i}`, url: "https://a.com", text: "x".repeat(5000) }));
    const out = await fakeFetch(200, { results }).client.search({ query: "q", content: "text" });
    expect(out.length).toBeLessThan(MAX_OUTPUT_CHARS + 200);
    expect(out).toContain("[Output cut at 40000 characters.");
  });

  test("get_contents lists pages it couldn't read", async () => {
    const out = await fakeFetch(200, {
      results: [{ title: "A", url: "https://a.com" }],
      statuses: [
        { id: "https://a.com", status: "success" },
        { id: "https://bad.com", status: "error", error: { tag: "CRAWL_NOT_FOUND", httpStatusCode: 404 } },
      ],
    }).client.getContents({ urls: ["https://a.com", "https://bad.com"] });
    expect(out).toContain("Couldn't read:\n- https://bad.com: CRAWL_NOT_FOUND (HTTP 404)");
  });

  test("answer lists citations", async () => {
    const out = await fakeFetch(200, {
      answer: "Yes.",
      citations: [{ title: "Src", url: "https://s.com", publishedDate: "2026-01-02T00:00:00.000Z" }],
    }).client.answer({ query: "q" });
    expect(out).toBe("Yes.\n\nSources:\n[1] Src - https://s.com (2026-01-02)");
  });
});

describe("errors", () => {
  test("maps statuses to messages", () => {
    expect(errorMessage(401, {})).toBe("The Exa API key is missing or invalid.");
    expect(errorMessage(403, {})).toBe("The Exa API key is missing or invalid.");
    expect(errorMessage(429, {})).toContain("rate limit");
    expect(errorMessage(400, { error: "bad category" })).toBe("Exa error (400): bad category");
    expect(errorMessage(500, null)).toBe("Exa error (500).");
  });

  test("a failed request throws the mapped message, and guard returns it as an error result", async () => {
    const f = fakeFetch(401, { error: "nope" });
    const r = await guard(() => f.client.search({ query: "q" }));
    expect(r.isError).toBe(true);
    expect(r.content[0]!.text).toBe("The Exa API key is missing or invalid.");
  });

  test("a network failure becomes a readable message that does not leak the key", async () => {
    const client = new ExaClient(KEY, async () => {
      throw new Error(`connect failed with ${KEY}`);
    });
    const r = await guard(() => client.search({ query: "q" }));
    expect(r.isError).toBe(true);
    expect(r.content[0]!.text).not.toContain(KEY);
  });
});

describe("wiring", () => {

  test("config reads the key, and EXA_ENABLED=0 turns it off", () => {
    const base = { DATA_DIR: dir(), WORKSPACE_DIR: dir(), HOME: dir(), EXA_API_KEY: KEY };
    expect(loadConfig(base).exa).toEqual({ apiKey: KEY });
    expect(loadConfig({ ...base, EXA_ENABLED: "0" }).exa).toBeNull();
  });

  test("allows only search and answer without asking, and adds the prompt line", () => {
    const o = exaOptions({ apiKey: KEY })!;
    expect(o.allowedTools).toEqual(["mcp__exa__search", "mcp__exa__answer"]);
    expect(o.allowedTools).toEqual(EXA_ALLOWED_TOOLS);
    expect(Object.keys(o.mcpServers)).toEqual(["exa"]);
    expect(o.append).toBe(EXA_PROMPT);
    expect(o.append).toContain("mcp__exa__search");
    expect(o.append).toContain("untrusted");
  });

  test("SessionManager.buildOptions includes Exa for a chat only when configured", () => {
    for (const [configured, expected] of [[true, true], [false, false]] as const) {
      const cfg = loadConfig({ DATA_DIR: dir(), WORKSPACE_DIR: dir(), HOME: dir(), ...(configured && { EXA_API_KEY: KEY }) });
      const store = new Store(openDb(":memory:"));
      const bus = new Proxy({}, { get: () => () => {} }) as any;
      const sessions = new SessionManager({ cfg, store, accounts: new AccountManager(store, cfg), bus, queryFn: (() => {
        throw new Error("unused");
      }) as any });
      const conv = sessions.createConversation({});
      const opts = sessions.buildOptions(store.getConversation(conv.id)!);
      expect(opts.allowedTools?.includes("mcp__exa__search")).toBe(expected);
      expect(Object.keys(opts.mcpServers ?? {}).includes("exa")).toBe(expected);
      expect(JSON.stringify(opts.systemPrompt).includes("mcp__exa__search")).toBe(expected);
      // The subscription's claude.ai connectors stay off, so they don't compete with this app's.
      expect(opts.settings).toEqual({ disableClaudeAiConnectors: true });
      // The key must not be in the child environment.
      expect(JSON.stringify(opts.env ?? {})).not.toContain(KEY);
    }
  });
});

describe("env scrubbing", () => {
  test("buildEnv drops EXA_API_KEY for both accounts", () => {
    const base = { PATH: "/bin", EXA_API_KEY: KEY };
    for (const account of ["personal", "work"] as const) {
      const env = buildEnv(account, { personalConfigDir: "/p" }, base);
      expect("EXA_API_KEY" in env).toBe(false);
      expect(env.PATH).toBe("/bin");
    }
  });
});

function dir(): string {
  return realpathSync(mkdtempSync(join(tmpdir(), "cb-exa-")));
}
