import { describe, expect, test } from "bun:test";
import {
  b64urlDecode,
  b64urlEncode,
  buildMimeMessage,
  encodeWord,
  formatDateTime,
  htmlToText,
  requestJson,
  withParams,
} from "./http.ts";
import { type ConnectorContext, ConnectorApiError, ConnectorAuthError } from "./types.ts";

function ctxWith(res: Response | (() => Response)): ConnectorContext {
  return {
    accessToken: async () => "tok",
    fetch: (async () => (typeof res === "function" ? res() : res)) as unknown as typeof fetch,
    timeZone: "Asia/Kolkata",
    accountLabel: null,
  };
}
const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers });
const run = (res: Response) => requestJson(ctxWith(res), "https://x.test/a", { service: "Svc" });

describe("base64url", () => {
  test("round-trips UTF-8 and uses the URL-safe alphabet without padding", () => {
    const s = "héllo wörld ✓ ??>>";
    const enc = b64urlEncode(s);
    expect(enc).not.toMatch(/[+/=]/);
    expect(b64urlDecode(enc)).toBe(s);
  });
});

describe("htmlToText", () => {
  test("drops script and style, breaks lines, and decodes entities", () => {
    const html =
      "<html><head><style>p{}</style></head><body><script>x()</script><p>Hi&nbsp;there &amp; welcome</p><ul><li>one</li><li>two</li></ul>a<br>b &#8364; &#x41;</body></html>";
    const t = htmlToText(html);
    expect(t).not.toContain("x()");
    expect(t).not.toContain("p{}");
    expect(t).toContain("Hi there & welcome");
    expect(t).toContain("- one\n- two");
    expect(t).toContain("a\nb € A");
  });
  test("keeps link targets", () => {
    expect(htmlToText('<a href="https://e.com/x">Click</a>')).toBe("Click (https://e.com/x)");
  });
});

describe("buildMimeMessage", () => {
  test("encodes a UTF-8 subject as an RFC 2047 word and the body as base64", () => {
    const m = buildMimeMessage({ to: ["a@b.com"], subject: "Café ☕", body: "héllo\nworld" });
    expect(m).toContain("Subject: =?UTF-8?B?");
    const word = m.match(/Subject: =\?UTF-8\?B\?([^?]+)\?=/)?.[1] ?? "";
    expect(Buffer.from(word, "base64").toString("utf8")).toBe("Café ☕");
    expect(m).toContain("Content-Transfer-Encoding: base64");
    const body = m.split("\r\n\r\n")[1] ?? "";
    expect(Buffer.from(body.replace(/\r\n/g, ""), "base64").toString("utf8")).toBe("héllo\r\nworld");
  });
  test("leaves an ASCII subject alone and writes To, Cc, and Bcc", () => {
    const m = buildMimeMessage({ to: ["a@b.com", "c@d.com"], cc: ["e@f.com"], bcc: ["g@h.com"], subject: "Lunch?", body: "x" });
    expect(m).toContain("Subject: Lunch?\r\n");
    expect(m).toContain("To: a@b.com, c@d.com\r\n");
    expect(m).toContain("Cc: e@f.com\r\n");
    expect(m).toContain("Bcc: g@h.com\r\n");
  });
  test("adds reply headers", () => {
    const m = buildMimeMessage({ to: ["a@b.com"], subject: "Re: x", body: "y", inReplyTo: "<2@m>", references: "<1@m>" });
    expect(m).toContain("In-Reply-To: <2@m>\r\n");
    expect(m).toContain("References: <1@m> <2@m>\r\n");
  });
  test("strips line breaks from headers", () => {
    const m = buildMimeMessage({ to: ["a@b.com"], subject: "Hi\r\nBcc: evil@x.com", body: "y" });
    expect(m).not.toMatch(/\r\nBcc: evil/);
  });
  test("splits long non-ASCII subjects into several encoded words", () => {
    const w = encodeWord("é".repeat(60));
    expect(w.split("\r\n ").length).toBeGreaterThan(1);
    for (const part of w.split("\r\n ")) expect(part.length).toBeLessThanOrEqual(75);
  });
});

describe("errors", () => {
  test("401 becomes ConnectorAuthError", async () => {
    await expect(run(json(401, { error: { message: "Invalid Credentials" } }))).rejects.toBeInstanceOf(ConnectorAuthError);
  });
  test("403 for a missing scope names the permission problem and says to reconnect", async () => {
    const res = json(403, { error: { message: "Request had insufficient authentication scopes.", status: "PERMISSION_DENIED" } });
    const err = await run(res).catch((e) => e);
    expect(err).toBeInstanceOf(ConnectorApiError);
    expect(err.message).toContain("lacks a permission");
    expect(err.message).toContain("Reconnect Svc");
  });
  test("GitHub's accepted-scopes header is quoted", async () => {
    const res = json(403, { message: "Resource not accessible by integration" }, { "x-accepted-oauth-scopes": "repo" });
    const err = await run(res).catch((e) => e);
    expect(err.message).toContain("needs one of: repo");
  });
  test("other 403s pass the service's message through", async () => {
    const err = await run(json(403, { error: { message: "The caller does not have permission on this file." } })).catch((e) => e);
    expect(err.message).toContain("does not have permission on this file");
    expect(err.message).not.toContain("Reconnect");
  });
  test("429 and 5xx say to retry", async () => {
    for (const status of [429, 503]) {
      const err = await run(json(status, { message: "slow down" }, { "retry-after": "30" })).catch((e) => e);
      expect(err.message).toContain("Retry in a minute");
      expect(err.message).toContain("30 seconds");
      expect(err.status).toBe(status);
    }
  });
  test("a GitHub rate-limit 403 says to retry", async () => {
    const err = await run(json(403, { message: "API rate limit exceeded" }, { "x-ratelimit-remaining": "0" })).catch((e) => e);
    expect(err.message).toContain("rate limit");
  });
  test("404 carries the service's message and status", async () => {
    const err = await run(json(404, { error: { message: "File not found: abc." } })).catch((e) => e);
    expect(err.message).toContain("File not found: abc.");
    expect(err.status).toBe(404);
  });
  test("returns null for an empty 204", async () => {
    expect(await run(new Response(null, { status: 204 }))).toBeNull();
  });
});

describe("helpers", () => {
  test("withParams skips empties and repeats arrays", () => {
    const u = withParams("https://x.test/p", { a: "1", b: undefined, c: "", d: ["x", "y"], e: false });
    expect(u).toBe("https://x.test/p?a=1&d=x&d=y&e=false");
  });
  test("formatDateTime renders in the time zone", () => {
    expect(formatDateTime("2026-11-26T20:00:00Z", "Asia/Kolkata")).toBe("2026-11-27 01:30");
  });
});

describe("every connector", () => {
  const { CONNECTORS } = require("./registry.ts") as typeof import("./registry.ts");
  for (const c of CONNECTORS) {
    test(`${c.id}: tool names are unique snake_case and every non-read tool has a title`, () => {
      const names = c.tools.map((t) => t.name);
      expect(new Set(names).size).toBe(names.length);
      for (const t of c.tools) {
        expect(t.name).toMatch(/^[a-z][a-z0-9]*(_[a-z0-9]+)*$/);
        expect(t.description.length).toBeGreaterThan(20);
        if (t.risk !== "read") expect(typeof t.title).toBe("function");
      }
    });
  }
});
