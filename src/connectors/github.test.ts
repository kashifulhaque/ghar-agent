import { describe, expect, test } from "bun:test";
import { github } from "./github.ts";
import type { ConnectorContext } from "./types.ts";

interface Req {
  method: string;
  url: URL;
  headers: Record<string, string>;
  body: any;
}
function fake(handler: (r: Req) => unknown) {
  const calls: Req[] = [];
  const ctx: ConnectorContext = {
    accessToken: async () => "tok",
    timeZone: "UTC",
    accountLabel: "octocat",
    fetch: (async (input: any, init: any = {}) => {
      const req: Req = { method: init.method ?? "GET", url: new URL(String(input)), headers: init.headers ?? {}, body: init.body ? JSON.parse(init.body) : undefined };
      calls.push(req);
      const out = handler(req);
      return typeof out === "string" ? new Response(out) : new Response(JSON.stringify(out), { status: 200 });
    }) as unknown as typeof fetch,
  };
  return { ctx, calls };
}
const tool = (name: string) => {
  const t = github.tools.find((x) => x.name === name);
  if (!t) throw new Error(name);
  return t;
};

describe("github", () => {
  test("whoAmI returns the login and sends the GitHub headers", async () => {
    const { ctx, calls } = fake(() => ({ login: "octocat" }));
    expect(await github.whoAmI(ctx)).toBe("octocat");
    expect(calls[0]?.url.href).toBe("https://api.github.com/user");
    expect(calls[0]?.headers.Authorization).toBe("Bearer tok");
    expect(calls[0]?.headers.Accept).toBe("application/vnd.github+json");
    expect(calls[0]?.headers["X-GitHub-Api-Version"]).toBe("2022-11-28");
    expect(calls[0]?.headers["User-Agent"]).toBeTruthy();
  });

  test("search_issues lists repo#number lines", async () => {
    const { ctx, calls } = fake(() => ({
      total_count: 1,
      items: [{ number: 7, state: "open", title: "Fix bug", user: { login: "al" }, updated_at: "2026-11-20T00:00:00Z", repository_url: "https://api.github.com/repos/o/r", pull_request: {}, labels: [{ name: "bug" }] }],
    }));
    const res = await tool("search_issues").handler({ query: "is:open is:pr", max_results: 5 }, ctx);
    expect(calls[0]?.url.searchParams.get("q")).toBe("is:open is:pr");
    expect(res.text).toContain("o/r#7 | PR open | Fix bug | by al | updated 2026-11-20 | bug");
  });

  test("get_issue includes the latest comments", async () => {
    const { ctx, calls } = fake((r) => {
      if (r.url.pathname.endsWith("/comments"))
        return [
          { user: { login: "a" }, created_at: "2026-11-20T10:00:00Z", body: "first" },
          { user: { login: "b" }, created_at: "2026-11-21T10:00:00Z", body: "second" },
        ];
      return { title: "T", state: "open", user: { login: "al" }, created_at: "2026-11-19T00:00:00Z", comments: 2, body: "desc", labels: [] };
    });
    const res = await tool("get_issue").handler({ repo: "o/r", number: 3, max_comments: 1 }, ctx);
    expect(calls[0]?.url.pathname).toBe("/repos/o/r/issues/3");
    expect(res.text).toContain("o/r#3");
    expect(res.text).toContain("second");
    expect(res.text).not.toContain("first");
  });

  test("get_pull_request fetches the diff only when asked and caps it", async () => {
    const { ctx, calls } = fake((r) => {
      if (r.headers.Accept === "application/vnd.github.diff") return `diff --git a b\n${"+x\n".repeat(20_000)}`;
      if (r.url.pathname.endsWith("/files")) return [{ status: "modified", filename: "a.ts", additions: 3, deletions: 1 }];
      return { title: "PR", state: "open", user: { login: "al" }, head: { label: "o:f" }, base: { label: "o:main" }, mergeable: true, mergeable_state: "clean", changed_files: 1, additions: 3, deletions: 1, commits: 2, body: "b" };
    });
    const without = await tool("get_pull_request").handler({ repo: "o/r", number: 9, include_diff: false }, ctx);
    expect(calls.some((c) => c.headers.Accept === "application/vnd.github.diff")).toBe(false);
    expect(without.text).toContain("modified a.ts +3 -1");
    const withDiff = await tool("get_pull_request").handler({ repo: "o/r", number: 9, include_diff: true }, ctx);
    expect(withDiff.text).toContain("diff --git");
    expect(withDiff.text).toContain("[cut:");
  });

  test("get_file decodes base64 content and rejects binary", async () => {
    const enc = (s: Buffer | string) => Buffer.from(s).toString("base64");
    const { ctx, calls } = fake((r) =>
      r.url.pathname.endsWith("/bin.dat")
        ? { type: "file", path: "bin.dat", size: 3, sha: "abcdef0", content: enc(Buffer.from([1, 0, 2])) }
        : { type: "file", path: "src/a.ts", size: 9, sha: "abcdef0", content: enc("héllo ts") },
    );
    const res = await tool("get_file").handler({ repo: "o/r", path: "src/a.ts", ref: "dev" }, ctx);
    expect(calls[0]?.url.searchParams.get("ref")).toBe("dev");
    expect(res.text).toContain("héllo ts");
    const bin = await tool("get_file").handler({ repo: "o/r", path: "bin.dat" }, ctx);
    expect(bin.isError).toBe(true);
  });

  test("comment posts to the issue comments endpoint", async () => {
    const { ctx, calls } = fake(() => ({ html_url: "https://github.com/o/r/issues/3#c1" }));
    const res = await tool("comment").handler({ repo: "o/r", number: 3, body: "Thanks" }, ctx);
    expect(calls[0]?.method).toBe("POST");
    expect(calls[0]?.url.pathname).toBe("/repos/o/r/issues/3/comments");
    expect(calls[0]?.body).toEqual({ body: "Thanks" });
    expect(res.text).toContain("o/r#3");
  });

  test("merge_pull_request sends the method and reports a refusal as an error", async () => {
    let merged = true;
    const { ctx, calls } = fake(() => (merged ? { merged: true, sha: "1234567890", message: "ok" } : { merged: false, message: "Not mergeable" }));
    const ok = await tool("merge_pull_request").handler({ repo: "o/r", number: 9, method: "squash" }, ctx);
    expect(calls[0]?.method).toBe("PUT");
    expect(calls[0]?.body.merge_method).toBe("squash");
    expect(ok.text).toContain("1234567");
    merged = false;
    const bad = await tool("merge_pull_request").handler({ repo: "o/r", number: 9, method: "squash" }, ctx);
    expect(bad.isError).toBe(true);
  });

  test("close_issue posts the comment first, then closes", async () => {
    const { ctx, calls } = fake(() => ({ html_url: "u" }));
    await tool("close_issue").handler({ repo: "o/r", number: 4, reason: "not_planned", comment: "Dup" }, ctx);
    expect(calls.map((c) => c.method)).toEqual(["POST", "PATCH"]);
    expect(calls[1]?.body).toEqual({ state: "closed", state_reason: "not_planned" });
  });

  test("risks and titles", () => {
    const risk = Object.fromEntries(github.tools.map((t) => [t.name, t.risk]));
    expect(risk).toMatchObject({ merge_pull_request: "sensitive", close_issue: "sensitive", create_issue: "write", comment: "write", mark_notification_read: "write", get_issue: "read" });
    expect(tool("merge_pull_request").title?.({ repo: "o/r", number: 9, method: "squash" })).toBe("Merge o/r#9 (squash)");
    expect(tool("close_issue").title?.({ repo: "o/r", number: 4, reason: "completed" })).toContain("o/r#4");
    expect(github.scopes).toEqual(["repo", "read:org", "notifications", "read:user"]);
  });

  test("repo must be owner/name", () => {
    const schema = tool("get_issue").schema.repo;
    expect(schema.safeParse("octocat/hello-world").success).toBe(true);
    expect(schema.safeParse("../etc").success).toBe(false);
  });
});
