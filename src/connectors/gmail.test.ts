import { describe, expect, test } from "bun:test";
import { gmail } from "./gmail.ts";
import { b64urlDecode, b64urlEncode } from "./http.ts";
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
    accountLabel: "me@example.com",
    fetch: (async (input: any, init: any = {}) => {
      const req: Req = {
        method: init.method ?? "GET",
        url: new URL(String(input)),
        headers: init.headers ?? {},
        body: typeof init.body === "string" && init.body.startsWith("{") ? JSON.parse(init.body) : init.body,
      };
      calls.push(req);
      const out = handler(req);
      return out instanceof Response ? out : new Response(JSON.stringify(out), { status: 200 });
    }) as unknown as typeof fetch,
  };
  return { ctx, calls };
}
const tool = (name: string) => {
  const t = gmail.tools.find((x) => x.name === name);
  if (!t) throw new Error(name);
  return t;
};
const hdr = (name: string, value: string) => ({ name, value });

describe("gmail", () => {
  test("search_messages lists IDs and sends the bearer token", async () => {
    const { ctx, calls } = fake((r) => {
      if (r.url.pathname.endsWith("/messages")) return { messages: [{ id: "m1" }] };
      return {
        id: "m1",
        threadId: "t1",
        labelIds: ["INBOX", "UNREAD"],
        snippet: "Want lunch?",
        internalDate: String(Date.UTC(2026, 10, 26, 9, 0)),
        payload: { headers: [hdr("From", "Al <al@x.com>"), hdr("Subject", "Lunch")] },
      };
    });
    const res = await tool("search_messages").handler({ query: "is:unread", max_results: 5 }, ctx);
    expect(calls[0]?.url.searchParams.get("q")).toBe("is:unread");
    expect(calls[0]?.url.searchParams.get("maxResults")).toBe("5");
    expect(calls[0]?.headers.Authorization).toBe("Bearer tok");
    expect(calls[1]?.url.searchParams.getAll("metadataHeaders")).toContain("Subject");
    expect(res.text).toContain("m1 | thread t1 | 2026-11-26 09:00 | from Al <al@x.com> | Lunch");
    expect(res.text).toContain("Want lunch?");
  });

  test("read_message prefers plain text, converts HTML otherwise, and lists attachments", async () => {
    const html = b64urlEncode("<p>Hello <b>there</b></p><script>bad()</script>");
    const { ctx } = fake(() => ({
      id: "m2",
      threadId: "t2",
      labelIds: ["INBOX"],
      payload: {
        mimeType: "multipart/mixed",
        headers: [hdr("From", "a@x.com"), hdr("To", "me@example.com"), hdr("Subject", "Hi")],
        parts: [
          { mimeType: "text/html", body: { data: html } },
          { mimeType: "application/pdf", filename: "plan.pdf", body: { attachmentId: "att", size: 2048 } },
        ],
      },
    }));
    const res = await tool("read_message").handler({ message_id: "m2" }, ctx);
    expect(res.text).toContain("Hello there");
    expect(res.text).not.toContain("bad()");
    expect(res.text).toContain("plan.pdf (application/pdf, 2.0 KB)");
  });

  test("send_message builds a reply from the original message", async () => {
    const { ctx, calls } = fake((r) => {
      if (r.method === "GET")
        return {
          id: "orig",
          threadId: "t9",
          payload: { headers: [hdr("Message-ID", "<abc@m>"), hdr("References", "<root@m>"), hdr("Subject", "Plans"), hdr("From", "Bo <bo@x.com>")] },
        };
      return { id: "sent1", threadId: "t9" };
    });
    const res = await tool("send_message").handler({ body: "Sounds good ✓", in_reply_to: "orig" }, ctx);
    const post = calls.find((c) => c.method === "POST");
    expect(post?.url.pathname).toEndWith("/messages/send");
    expect(post?.body.threadId).toBe("t9");
    const raw = b64urlDecode(post?.body.raw);
    expect(raw).toContain("To: Bo <bo@x.com>");
    expect(raw).toContain("Subject: Re: Plans");
    expect(raw).toContain("In-Reply-To: <abc@m>");
    expect(raw).toContain("References: <root@m> <abc@m>");
    expect(res.text).toContain("Sent message sent1");
  });

  test("send_message without a recipient is an error result, not a throw", async () => {
    const { ctx, calls } = fake(() => ({}));
    const res = await tool("send_message").handler({ body: "x" }, ctx);
    expect(res.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });

  test("modify_labels archives by removing INBOX", async () => {
    const { ctx, calls } = fake(() => ({ id: "m1", labelIds: ["STARRED"] }));
    await tool("modify_labels").handler({ message_id: "m1", remove_label_ids: ["INBOX"] }, ctx);
    expect(calls[0]?.url.pathname).toEndWith("/messages/m1/modify");
    expect(calls[0]?.body).toEqual({ addLabelIds: [], removeLabelIds: ["INBOX"] });
  });

  test("titles show recipient and subject", () => {
    expect(tool("send_message").title?.({ to: ["a@b.com"], subject: "Lunch?", body: "x" })).toBe("Send email to a@b.com: Lunch?");
    expect(tool("send_message").title?.({ to: ["a@b.com"], cc: ["c@d.com"], bcc: ["e@f.com", "g@h.com"], subject: "Lunch?", body: "x" })).toBe(
      "Send email to a@b.com, cc c@d.com, bcc e@f.com, g@h.com: Lunch?",
    );
    expect(tool("trash_message").title?.({ message_id: "m1", subject: "Old" })).toContain("Old");
  });

  test("scopes and risks", () => {
    expect(gmail.scopes).toContain("https://www.googleapis.com/auth/gmail.modify");
    const risk = Object.fromEntries(gmail.tools.map((t) => [t.name, t.risk]));
    expect(risk).toMatchObject({ send_message: "sensitive", send_draft: "sensitive", trash_message: "sensitive", create_draft: "write", modify_labels: "write", search_messages: "read" });
  });
});
