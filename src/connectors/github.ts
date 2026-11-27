// GitHub connector: repositories, issues and pull requests, notifications, and code.
import { z } from "zod";
import { clip, fail, formatDateTime, lines, ok, oneLine, requestJson, requestText } from "./http.ts";
import { type ConnectorContext, type ConnectorDef, ConnectorApiError, defineTool } from "./types.ts";

const API = "https://api.github.com";
const SERVICE = "GitHub";
const DIFF_LIMIT = 30_000;
const FILE_LIMIT = 30_000;

const HEADERS = {
  Accept: "application/vnd.github+json",
  "X-GitHub-Api-Version": "2022-11-28",
  "User-Agent": "claude-bot-connector",
};

function gh<T = any>(
  ctx: ConnectorContext,
  path: string,
  opts: { method?: string; body?: unknown; params?: Record<string, any>; accept?: string } = {},
) {
  const { accept, ...rest } = opts;
  return requestJson<T>(ctx, `${API}${path}`, {
    service: SERVICE,
    ...rest,
    headers: accept ? { ...HEADERS, Accept: accept } : HEADERS,
  });
}

const repoSchema = z
  .string()
  .regex(/^(?!\.+\/)[\w.-]+\/(?!\.+$)[\w.-]+$/, "Use owner/name, for example octocat/hello-world.")
  .describe("Repository as owner/name.");
const num = z.number().int().positive();
const ref = (repo: string, n: number) => `${repo}#${n}`;

function issueLine(i: any): string {
  const repo = String(i.repository_url ?? "").replace(`${API}/repos/`, "");
  const kind = i.pull_request ? "PR" : "issue";
  return `${repo}#${i.number} | ${kind} ${i.state}${i.draft ? " (draft)" : ""} | ${oneLine(i.title)} | by ${i.user?.login} | updated ${String(i.updated_at).slice(0, 10)}${i.labels?.length ? ` | ${i.labels.map((l: any) => l.name).join(",")}` : ""}`;
}

export const github: ConnectorDef = {
  id: "github",
  name: "GitHub",
  description: "Read repositories, issues, pull requests, and notifications; comment and manage issues.",
  provider: "github",
  scopes: ["repo", "read:org", "notifications", "read:user"],
  async whoAmI(ctx) {
    const u = await gh<{ login?: string }>(ctx, "/user");
    if (!u?.login) throw new ConnectorApiError("GitHub didn't return a login for this account.");
    return u.login;
  },
  tools: [
    defineTool({
      name: "list_my_repos",
      description:
        "List repositories the owner can access, most recently pushed first. affiliation limits it to owned repos, collaborations, or organization repos.",
      risk: "read",
      schema: {
        affiliation: z.enum(["owner", "collaborator", "organization_member", "all"]).default("all"),
        max_results: z.number().int().min(1).max(50).default(20),
      },
      async handler(a, ctx) {
        const r = await gh<any[]>(ctx, "/user/repos", {
          params: {
            sort: "pushed",
            per_page: a.max_results,
            affiliation: a.affiliation === "all" ? "owner,collaborator,organization_member" : a.affiliation,
          },
        });
        return ok(
          r
            .map((x) => `${x.full_name} | ${x.private ? "private" : "public"} | ${oneLine(x.description) || "no description"} | pushed ${String(x.pushed_at).slice(0, 10)}`)
            .join("\n") || "No repositories.",
        );
      },
    }),
    defineTool({
      name: "search_issues",
      description:
        "Search issues and pull requests with GitHub search syntax, for example \"repo:octocat/hello-world is:open is:pr author:me\" or \"is:issue assignee:@me state:open\". Returns repo#number, state, title, author, and labels.",
      risk: "read",
      schema: {
        query: z.string().describe("GitHub issue search query."),
        max_results: z.number().int().min(1).max(50).default(15),
      },
      async handler(a, ctx) {
        const r = await gh<{ total_count: number; items: any[] }>(ctx, "/search/issues", {
          params: { q: a.query, per_page: a.max_results },
        });
        if (r.items.length === 0) return ok("No issues or pull requests matched.");
        return ok(`${r.total_count} match(es), showing ${r.items.length}:\n${r.items.map(issueLine).join("\n")}`);
      },
    }),
    defineTool({
      name: "get_issue",
      description:
        "Get an issue or pull request conversation: title, state, author, labels, body, and the most recent comments. Works for pull requests too (use get_pull_request for files and diff).",
      risk: "read",
      schema: {
        repo: repoSchema,
        number: num,
        max_comments: z.number().int().min(0).max(50).default(10).describe("How many of the latest comments to include."),
      },
      async handler(a, ctx) {
        const i = await gh<any>(ctx, `/repos/${a.repo}/issues/${a.number}`);
        let comments: any[] = [];
        if (a.max_comments > 0 && i.comments > 0) {
          // The comments endpoint pages oldest first, so jump to the last page.
          const perPage = Math.min(100, Math.max(a.max_comments, 1));
          const page = Math.max(1, Math.ceil(i.comments / perPage));
          comments = await gh<any[]>(ctx, `/repos/${a.repo}/issues/${a.number}/comments`, {
            params: { per_page: perPage, page },
          });
          comments = comments.slice(-a.max_comments);
        }
        return ok(
          lines(
            `${ref(a.repo, a.number)} ${i.pull_request ? "(pull request) " : ""}${oneLine(i.title)}`,
            `State: ${i.state}${i.state_reason ? ` (${i.state_reason})` : ""} | by ${i.user?.login} | created ${String(i.created_at).slice(0, 10)} | ${i.comments} comment(s)`,
            i.labels?.length && `Labels: ${i.labels.map((l: any) => l.name).join(", ")}`,
            i.assignees?.length && `Assignees: ${i.assignees.map((u: any) => u.login).join(", ")}`,
            "",
            clip(i.body ?? "(no description)", 8000),
            ...comments.map((c) => `\n--- ${c.user?.login} at ${String(c.created_at).slice(0, 16).replace("T", " ")}\n${clip(c.body ?? "", 3000)}`),
          ),
        );
      },
    }),
    defineTool({
      name: "get_pull_request",
      description:
        "Get a pull request: state, branches, mergeability, a list of changed files with line counts, and optionally the unified diff (cut at 30,000 characters).",
      risk: "read",
      schema: {
        repo: repoSchema,
        number: num,
        include_diff: z.boolean().default(false),
      },
      async handler(a, ctx) {
        const p = await gh<any>(ctx, `/repos/${a.repo}/pulls/${a.number}`);
        const files = await gh<any[]>(ctx, `/repos/${a.repo}/pulls/${a.number}/files`, { params: { per_page: 100 } });
        let diff = "";
        if (a.include_diff) {
          diff = await requestText(ctx, `${API}/repos/${a.repo}/pulls/${a.number}`, {
            service: SERVICE,
            headers: { ...HEADERS, Accept: "application/vnd.github.diff" },
          });
        }
        return ok(
          lines(
            `${ref(a.repo, a.number)} ${oneLine(p.title)}`,
            `State: ${p.merged ? "merged" : p.state}${p.draft ? " (draft)" : ""} | by ${p.user?.login} | ${p.head?.label} -> ${p.base?.label}`,
            !p.merged && p.state === "open" && `Mergeable: ${p.mergeable === null ? "unknown yet" : p.mergeable} (${p.mergeable_state})`,
            `Changes: ${p.changed_files} file(s), +${p.additions} -${p.deletions}, ${p.commits} commit(s)`,
            "",
            clip(p.body ?? "(no description)", 5000),
            "",
            "Files:",
            ...files.map((f) => `${f.status} ${f.filename} +${f.additions} -${f.deletions}`),
            files.length >= 100 && "(only the first 100 files are listed)",
            a.include_diff && `\nDiff:\n${clip(diff, DIFF_LIMIT)}`,
          ),
        );
      },
    }),
    defineTool({
      name: "list_notifications",
      description: "List the owner's unread GitHub notifications, newest first. Each has a thread ID for mark_notification_read.",
      risk: "read",
      schema: {
        all: z.boolean().default(false).describe("Include notifications already read."),
        participating: z.boolean().default(false).describe("Only where the owner is mentioned or involved."),
        max_results: z.number().int().min(1).max(50).default(20),
      },
      async handler(a, ctx) {
        const r = await gh<any[]>(ctx, "/notifications", {
          params: { all: a.all, participating: a.participating, per_page: a.max_results },
        });
        return ok(
          r
            .map((n) => {
              const num = String(n.subject?.url ?? "").match(/\/(?:issues|pulls)\/(\d+)$/)?.[1];
              return `${n.id} | ${n.repository?.full_name}${num ? `#${num}` : ""} | ${n.subject?.type} | ${oneLine(n.subject?.title)} | ${n.reason} | ${formatDateTime(n.updated_at, ctx.timeZone)}${n.unread ? "" : " | read"}`;
            })
            .join("\n") || "No notifications.",
        );
      },
    }),
    defineTool({
      name: "get_file",
      description:
        "Read a file from a repository, or list a directory. Defaults to the repository's default branch; pass ref for a branch, tag, or commit SHA.",
      risk: "read",
      schema: {
        repo: repoSchema,
        path: z.string().describe('Path in the repository. "" or "/" lists the root.'),
        ref: z.string().optional(),
      },
      async handler(a, ctx) {
        const path = a.path.replace(/^\/+|\/+$/g, "").split("/").map(encodeURIComponent).join("/");
        const r = await gh<any>(ctx, `/repos/${a.repo}/contents/${path}`, { params: { ref: a.ref } });
        if (Array.isArray(r)) {
          return ok(r.map((e) => `${e.type === "dir" ? "dir " : "file"} ${e.path}${e.type === "file" ? ` (${e.size} B)` : ""}`).join("\n") || "Empty directory.");
        }
        if (r.type !== "file") return fail(`${a.path} is a ${r.type}, which can't be read as text.`);
        if (!r.content) return fail(`${a.path} is ${r.size} bytes, too large to read through the contents API.`);
        const bytes = Buffer.from(String(r.content).replace(/\n/g, ""), "base64");
        if (bytes.includes(0)) return fail(`${a.path} looks like a binary file (${bytes.length} bytes).`);
        return ok(`${r.path} (${bytes.length} B, sha ${String(r.sha).slice(0, 7)})\n\n${clip(bytes.toString("utf8"), FILE_LIMIT)}`);
      },
    }),
    defineTool({
      name: "search_code",
      description:
        "Search code across repositories with GitHub code search syntax, for example \"useState repo:octocat/hello-world language:ts\". Returns file paths; use get_file to read them.",
      risk: "read",
      schema: {
        query: z.string().describe("GitHub code search query. Include repo:, org:, or user: to narrow it."),
        max_results: z.number().int().min(1).max(30).default(10),
      },
      async handler(a, ctx) {
        const r = await gh<{ total_count: number; items: any[] }>(ctx, "/search/code", {
          params: { q: a.query, per_page: a.max_results },
        });
        if (r.items.length === 0) return ok("No code matched.");
        return ok(`${r.total_count} match(es), showing ${r.items.length}:\n${r.items.map((i) => `${i.repository?.full_name}:${i.path}`).join("\n")}`);
      },
    }),
    defineTool({
      name: "create_issue",
      description: "Open a new issue in a repository.",
      risk: "write",
      schema: {
        repo: repoSchema,
        title: z.string(),
        body: z.string().optional().describe("Markdown description."),
        labels: z.array(z.string()).optional(),
        assignees: z.array(z.string()).optional().describe("GitHub logins."),
      },
      title: (a) => `Open issue in ${a.repo}: ${a.title}`,
      async handler(a, ctx) {
        const i = await gh<any>(ctx, `/repos/${a.repo}/issues`, {
          method: "POST",
          body: { title: a.title, body: a.body, labels: a.labels, assignees: a.assignees },
        });
        return ok(`Opened ${ref(a.repo, i.number)}: ${i.html_url}`);
      },
    }),
    defineTool({
      name: "comment",
      description: "Add a comment to an issue or pull request. Markdown is supported.",
      risk: "write",
      schema: { repo: repoSchema, number: num, body: z.string() },
      title: (a) => `Comment on ${ref(a.repo, a.number)}: ${oneLine(a.body).slice(0, 80)}`,
      async handler(a, ctx) {
        const c = await gh<any>(ctx, `/repos/${a.repo}/issues/${a.number}/comments`, {
          method: "POST",
          body: { body: a.body },
        });
        return ok(`Commented on ${ref(a.repo, a.number)}: ${c.html_url}`);
      },
    }),
    defineTool({
      name: "mark_notification_read",
      description: "Mark one notification thread as read. Get the thread ID from list_notifications.",
      risk: "write",
      schema: { thread_id: z.string() },
      title: (a) => `Mark notification ${a.thread_id} as read`,
      async handler(a, ctx) {
        await gh(ctx, `/notifications/threads/${encodeURIComponent(a.thread_id)}`, { method: "PATCH" });
        return ok(`Marked notification ${a.thread_id} as read.`);
      },
    }),
    defineTool({
      name: "close_issue",
      description:
        "Close an issue or pull request without merging. The owner approves each call. Optionally post a closing comment first.",
      risk: "sensitive",
      schema: {
        repo: repoSchema,
        number: num,
        reason: z.enum(["completed", "not_planned"]).default("completed"),
        comment: z.string().optional().describe("Comment to post before closing."),
      },
      title: (a) => `Close ${ref(a.repo, a.number)} as ${a.reason === "completed" ? "completed" : "not planned"}`,
      async handler(a, ctx) {
        if (a.comment) {
          await gh(ctx, `/repos/${a.repo}/issues/${a.number}/comments`, { method: "POST", body: { body: a.comment } });
        }
        const i = await gh<any>(ctx, `/repos/${a.repo}/issues/${a.number}`, {
          method: "PATCH",
          body: { state: "closed", state_reason: a.reason },
        });
        return ok(`Closed ${ref(a.repo, a.number)}: ${i.html_url}`);
      },
    }),
    defineTool({
      name: "merge_pull_request",
      description:
        "Merge a pull request with a merge commit, squash, or rebase. Irreversible; the owner approves each call. Fails if the PR isn't mergeable or required checks haven't passed.",
      risk: "sensitive",
      schema: {
        repo: repoSchema,
        number: num,
        method: z.enum(["merge", "squash", "rebase"]).default("squash"),
        commit_title: z.string().optional(),
        commit_message: z.string().optional(),
      },
      title: (a) => `Merge ${ref(a.repo, a.number)} (${a.method})`,
      async handler(a, ctx) {
        const r = await gh<{ merged: boolean; message: string; sha?: string }>(ctx, `/repos/${a.repo}/pulls/${a.number}/merge`, {
          method: "PUT",
          body: { merge_method: a.method, commit_title: a.commit_title, commit_message: a.commit_message },
        });
        return r.merged ? ok(`Merged ${ref(a.repo, a.number)} (${a.method}) as ${String(r.sha).slice(0, 7)}.`) : fail(`Not merged: ${r.message}`);
      },
    }),
  ],
};
