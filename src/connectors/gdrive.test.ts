import { describe, expect, test } from "bun:test";
import { gdrive } from "./gdrive.ts";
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
    accountLabel: null,
    fetch: (async (input: any, init: any = {}) => {
      const req: Req = { method: init.method ?? "GET", url: new URL(String(input)), headers: init.headers ?? {}, body: init.body };
      calls.push(req);
      const out = handler(req);
      if (typeof out === "string") return new Response(out, { status: 200 });
      return new Response(JSON.stringify(out), { status: 200 });
    }) as unknown as typeof fetch,
  };
  return { ctx, calls };
}
const tool = (name: string) => {
  const t = gdrive.tools.find((x) => x.name === name);
  if (!t) throw new Error(name);
  return t;
};
const DOC = "application/vnd.google-apps.document";

describe("gdrive", () => {
  test("search_files turns plain words into a name and full-text query and excludes the trash", async () => {
    const { ctx, calls } = fake(() => ({
      files: [{ id: "f1", name: "Budget", mimeType: DOC, modifiedTime: "2026-11-20T10:00:00Z", owners: [{ emailAddress: "me@x.com" }] }],
    }));
    const res = await tool("search_files").handler({ query: "Bob's budget", max_results: 5 }, ctx);
    const q = calls[0]?.url.searchParams.get("q");
    expect(q).toBe("(name contains 'Bob\\'s budget' or fullText contains 'Bob\\'s budget') and trashed = false");
    expect(calls[0]?.url.searchParams.get("supportsAllDrives")).toBe("true");
    expect(res.text).toContain("f1 | Budget | Doc | modified 2026-11-20 10:00 | owner me@x.com");
  });

  test("search_files passes Drive query syntax through", async () => {
    const { ctx, calls } = fake(() => ({ files: [] }));
    const res = await tool("search_files").handler({ query: "mimeType = 'application/pdf'", max_results: 5 }, ctx);
    expect(calls[0]?.url.searchParams.get("q")).toBe("(mimeType = 'application/pdf') and trashed = false");
    expect(res.text).toBe("No files matched.");
  });

  test("read_file exports a Google Doc as Markdown", async () => {
    const { ctx, calls } = fake((r) => (r.url.pathname.endsWith("/export") ? "# Title\n\nBody" : { id: "d1", name: "Notes", mimeType: DOC }));
    const res = await tool("read_file").handler({ file_id: "d1", max_chars: 30_000 }, ctx);
    expect(calls[1]?.url.pathname).toBe("/drive/v3/files/d1/export");
    expect(calls[1]?.url.searchParams.get("mimeType")).toBe("text/markdown");
    expect(res.text).toContain("# Title");
  });

  test("read_file exports a Sheet as CSV", async () => {
    const { ctx, calls } = fake((r) => (r.url.pathname.endsWith("/export") ? "a,b\n1,2" : { id: "s1", name: "Data", mimeType: "application/vnd.google-apps.spreadsheet" }));
    await tool("read_file").handler({ file_id: "s1", max_chars: 30_000 }, ctx);
    expect(calls[1]?.url.searchParams.get("mimeType")).toBe("text/csv");
  });

  test("read_file downloads a text file with alt=media", async () => {
    const { ctx, calls } = fake((r) => (r.url.searchParams.get("alt") === "media" ? "hello" : { id: "t1", name: "a.txt", mimeType: "text/plain", size: "5" }));
    const res = await tool("read_file").handler({ file_id: "t1", max_chars: 30_000 }, ctx);
    expect(calls[1]?.url.searchParams.get("alt")).toBe("media");
    expect(res.text).toContain("hello");
  });

  test("read_file refuses a binary file without downloading it", async () => {
    const { ctx, calls } = fake(() => ({ id: "p1", name: "scan.pdf", mimeType: "application/pdf", size: "1000" }));
    const res = await tool("read_file").handler({ file_id: "p1", max_chars: 30_000 }, ctx);
    expect(res.isError).toBe(true);
    expect(res.text).toContain("binary");
    expect(calls).toHaveLength(1);
  });

  test("read_file refuses a text file over the size cap", async () => {
    const { ctx, calls } = fake(() => ({ id: "b1", name: "big.csv", mimeType: "text/csv", size: String(50 * 1024 * 1024) }));
    const res = await tool("read_file").handler({ file_id: "b1", max_chars: 30_000 }, ctx);
    expect(res.isError).toBe(true);
    expect(calls).toHaveLength(1);
  });

  test("create_file converts Markdown to a Google Doc through a multipart upload", async () => {
    const { ctx, calls } = fake(() => ({ id: "n1", name: "Plan", mimeType: DOC, webViewLink: "https://docs.google.com/d/n1" }));
    const res = await tool("create_file").handler({ name: "Plan", content: "# Hi", as_google_doc: true, folder_id: "fold" }, ctx);
    const c = calls[0];
    expect(c?.url.pathname).toBe("/upload/drive/v3/files");
    expect(c?.url.searchParams.get("uploadType")).toBe("multipart");
    expect(c?.headers["Content-Type"]).toStartWith("multipart/related; boundary=");
    expect(c?.body).toContain(`"mimeType":"${DOC}"`);
    expect(c?.body).toContain('"parents":["fold"]');
    expect(c?.body).toContain("# Hi");
    expect(res.text).toContain("https://docs.google.com/d/n1");
  });

  test("share_file posts a user permission and respects notify", async () => {
    const { ctx, calls } = fake(() => ({ id: "perm" }));
    await tool("share_file").handler({ file_id: "f1", email: "a@b.com", role: "writer", notify: false }, ctx);
    expect(calls[0]?.url.pathname).toBe("/drive/v3/files/f1/permissions");
    expect(JSON.parse(calls[0]?.body)).toEqual({ type: "user", role: "writer", emailAddress: "a@b.com" });
    expect(calls[0]?.url.searchParams.get("sendNotificationEmail")).toBe("false");
  });

  test("trash_file patches trashed and titles show the file name", async () => {
    const { ctx, calls } = fake(() => ({ id: "f1", name: "Old" }));
    await tool("trash_file").handler({ file_id: "f1" }, ctx);
    expect(JSON.parse(calls[0]?.body)).toEqual({ trashed: true });
    expect(tool("share_file").title?.({ file_id: "f1", file_name: "Budget", email: "a@b.com", role: "reader", notify: true })).toBe('Share "Budget" with a@b.com as reader (emails them)');
    expect(tool("trash_file").title?.({ file_id: "f1", file_name: "Old" })).toBe('Trash "Old"');
  });

  test("risks", () => {
    const risk = Object.fromEntries(gdrive.tools.map((t) => [t.name, t.risk]));
    expect(risk).toMatchObject({ share_file: "sensitive", trash_file: "sensitive", create_file: "write", update_file_content: "write", read_file: "read" });
    expect(gdrive.scopes).toContain("https://www.googleapis.com/auth/drive");
  });
});
