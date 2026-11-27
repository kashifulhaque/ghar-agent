// Gmail connector: search and read mail, draft, send, label, and trash.
import { z } from "zod";
import {
  b64urlDecode,
  b64urlEncode,
  buildMimeMessage,
  clip,
  fail,
  formatDateTime,
  formatSize,
  googleWhoAmI,
  htmlToText,
  lines,
  ok,
  oneLine,
  requestJson,
} from "./http.ts";
import { type ConnectorContext, type ConnectorDef, defineTool } from "./types.ts";

const API = "https://gmail.googleapis.com/gmail/v1/users/me";
const SERVICE = "Gmail";
const BODY_LIMIT = 20_000;

interface Header {
  name: string;
  value: string;
}
interface Part {
  partId?: string;
  mimeType?: string;
  filename?: string;
  headers?: Header[];
  body?: { size?: number; data?: string; attachmentId?: string };
  parts?: Part[];
}
interface Message {
  id: string;
  threadId?: string;
  labelIds?: string[];
  snippet?: string;
  internalDate?: string;
  payload?: Part;
}

function getJson<T = any>(ctx: ConnectorContext, path: string, params?: Record<string, any>) {
  return requestJson<T>(ctx, `${API}${path}`, { service: SERVICE, params });
}
function postJson<T = any>(ctx: ConnectorContext, path: string, body: unknown, params?: Record<string, any>) {
  return requestJson<T>(ctx, `${API}${path}`, { service: SERVICE, method: "POST", body, params });
}

function header(m: Message, name: string): string {
  const h = m.payload?.headers?.find((x) => x.name.toLowerCase() === name.toLowerCase());
  return h?.value ?? "";
}

/** Walks the MIME tree and collects the text bodies and attachment descriptions. */
function walk(part: Part | undefined, out: { plain: string[]; html: string[]; attachments: string[] }) {
  if (!part) return;
  const type = (part.mimeType ?? "").toLowerCase();
  if (part.filename && part.body?.attachmentId) {
    out.attachments.push(`${part.filename} (${type || "unknown type"}, ${formatSize(part.body.size)})`);
  } else if (part.body?.data && type === "text/plain") {
    out.plain.push(b64urlDecode(part.body.data));
  } else if (part.body?.data && type === "text/html") {
    out.html.push(b64urlDecode(part.body.data));
  }
  for (const p of part.parts ?? []) walk(p, out);
}

/** The best plain-text rendering of a message body, plus its attachment list. */
export function extractBody(m: Message): { text: string; attachments: string[] } {
  const out = { plain: [] as string[], html: [] as string[], attachments: [] as string[] };
  walk(m.payload, out);
  const text = out.plain.join("\n").trim() || htmlToText(out.html.join("\n"));
  return { text, attachments: out.attachments };
}

function summaryLine(m: Message, tz: string): string {
  const when = m.internalDate ? formatDateTime(Number(m.internalDate), tz) : oneLine(header(m, "Date"));
  const labels = (m.labelIds ?? []).join(",");
  return `${m.id} | thread ${m.threadId ?? "?"} | ${when} | from ${oneLine(header(m, "From"))} | ${oneLine(header(m, "Subject")) || "(no subject)"}${labels ? ` | [${labels}]` : ""}\n  ${oneLine(m.snippet)}`;
}

function fullMessage(m: Message, tz: string, limit: number): string {
  const { text, attachments } = extractBody(m);
  const when = m.internalDate ? formatDateTime(Number(m.internalDate), tz) : header(m, "Date");
  return lines(
    `Message ${m.id} (thread ${m.threadId ?? "?"}) [${(m.labelIds ?? []).join(",")}]`,
    `Date: ${when}`,
    `From: ${oneLine(header(m, "From"))}`,
    `To: ${oneLine(header(m, "To"))}`,
    header(m, "Cc") && `Cc: ${oneLine(header(m, "Cc"))}`,
    `Subject: ${oneLine(header(m, "Subject"))}`,
    attachments.length > 0 && `Attachments: ${attachments.join("; ")}`,
    "",
    clip(text || "(no text body)", limit),
  );
}

const MESSAGE_HEADERS = ["From", "To", "Cc", "Subject", "Date"];

const addressList = z.array(z.string()).describe("Email addresses, for example [\"a@b.com\"].");

interface Compose {
  to?: string[];
  cc?: string[];
  bcc?: string[];
  subject?: string;
  body: string;
  thread_id?: string;
  in_reply_to?: string;
}

/** Builds the raw message and thread for a send or draft. Looks up the original when replying. */
async function compose(args: Compose, ctx: ConnectorContext): Promise<{ raw: string; threadId?: string; to: string[]; subject: string }> {
  let to = args.to ?? [];
  let subject = args.subject ?? "";
  let threadId = args.thread_id;
  let inReplyTo: string | undefined;
  let references: string | undefined;
  if (args.in_reply_to) {
    const orig = await getJson<Message>(ctx, `/messages/${encodeURIComponent(args.in_reply_to)}`, {
      format: "metadata",
      metadataHeaders: ["Message-ID", "References", "Subject", "From", "Reply-To"],
    });
    inReplyTo = header(orig, "Message-ID") || header(orig, "Message-Id");
    references = header(orig, "References");
    threadId ??= orig.threadId;
    if (to.length === 0) to = [header(orig, "Reply-To") || header(orig, "From")].filter(Boolean);
    if (!subject) {
      const s = header(orig, "Subject");
      subject = /^re:/i.test(s) ? s : `Re: ${s}`;
    }
  }
  if (to.length === 0) throw new Error("Give at least one recipient in to, or reply with in_reply_to.");
  if (!subject) subject = "(no subject)";
  const raw = b64urlEncode(
    buildMimeMessage({ to, cc: args.cc, bcc: args.bcc, subject, body: args.body, inReplyTo, references }),
  );
  return { raw, threadId, to, subject };
}

const composeShape = {
  to: addressList.optional().describe("Recipients. Optional when replying: defaults to the original sender."),
  cc: addressList.optional(),
  bcc: addressList.optional(),
  subject: z.string().optional().describe("Subject. Optional when replying: defaults to \"Re: <original subject>\"."),
  body: z.string().describe("Plain-text body."),
  thread_id: z.string().optional().describe("Thread to add this message to."),
  in_reply_to: z
    .string()
    .optional()
    .describe("Gmail message ID (not the Message-ID header) being answered. Sets the reply headers and the thread."),
};

const composeTitle = (verb: string) => (a: Compose) => {
  // Cc and Bcc recipients also receive the message, so the approval shows them.
  const who = [
    a.to?.length ? `to ${a.to.join(", ")}` : a.in_reply_to ? `(reply to message ${a.in_reply_to})` : "",
    a.cc?.length ? `cc ${a.cc.join(", ")}` : "",
    a.bcc?.length ? `bcc ${a.bcc.join(", ")}` : "",
  ].filter(Boolean);
  return `${verb} ${who.join(", ")}: ${a.subject ?? "(reply)"}`.replace(/\s+:/, ":");
};

export const gmail: ConnectorDef = {
  id: "gmail",
  name: "Gmail",
  description: "Search, read, draft, send, and organize email.",
  provider: "google",
  scopes: ["openid", "email", "https://www.googleapis.com/auth/gmail.modify"],
  whoAmI: googleWhoAmI,
  tools: [
    defineTool({
      name: "search_messages",
      description:
        "Search Gmail with Gmail search syntax, for example \"from:alice newer_than:7d is:unread\" or \"in:inbox has:attachment\". Returns one entry per message with its ID, thread ID, date, sender, subject, labels, and snippet. Use read_message with the ID for the full text.",
      risk: "read",
      schema: {
        query: z.string().describe("Gmail search query. Empty lists the newest messages."),
        max_results: z.number().int().min(1).max(25).default(10),
      },
      async handler({ query, max_results }, ctx) {
        const list = await getJson<{ messages?: { id: string }[] }>(ctx, "/messages", {
          q: query,
          maxResults: max_results,
        });
        const ids = (list.messages ?? []).map((m) => m.id);
        if (ids.length === 0) return ok("No messages matched.");
        const msgs = await Promise.all(
          ids.map((id) =>
            getJson<Message>(ctx, `/messages/${id}`, { format: "metadata", metadataHeaders: MESSAGE_HEADERS }),
          ),
        );
        return ok(msgs.map((m) => summaryLine(m, ctx.timeZone)).join("\n"));
      },
    }),
    defineTool({
      name: "read_message",
      description:
        "Read one email: headers, the plain-text body (HTML is converted), and attachment names and sizes. Attachments aren't downloaded.",
      risk: "read",
      schema: { message_id: z.string().describe("Gmail message ID from search_messages.") },
      async handler({ message_id }, ctx) {
        const m = await getJson<Message>(ctx, `/messages/${encodeURIComponent(message_id)}`, { format: "full" });
        return ok(fullMessage(m, ctx.timeZone, BODY_LIMIT));
      },
    }),
    defineTool({
      name: "read_thread",
      description: "Read every message in a thread, oldest first, with plain-text bodies.",
      risk: "read",
      schema: { thread_id: z.string().describe("Gmail thread ID.") },
      async handler({ thread_id }, ctx) {
        const t = await getJson<{ messages?: Message[] }>(ctx, `/threads/${encodeURIComponent(thread_id)}`, {
          format: "full",
        });
        const msgs = t.messages ?? [];
        if (msgs.length === 0) return ok("The thread has no messages.");
        const each = Math.max(2_000, Math.floor(BODY_LIMIT / msgs.length));
        return ok(msgs.map((m) => fullMessage(m, ctx.timeZone, each)).join("\n\n---\n\n"));
      },
    }),
    defineTool({
      name: "list_labels",
      description:
        "List Gmail labels with their IDs. System labels include INBOX, UNREAD, STARRED, IMPORTANT, SPAM, TRASH. Use the IDs with modify_labels.",
      risk: "read",
      schema: {},
      async handler(_a, ctx) {
        const j = await getJson<{ labels?: { id: string; name: string; type?: string }[] }>(ctx, "/labels");
        const labels = (j.labels ?? []).sort((a, b) => a.name.localeCompare(b.name));
        return ok(labels.map((l) => `${l.id} | ${l.name}${l.type === "system" ? " (system)" : ""}`).join("\n") || "No labels.");
      },
    }),
    defineTool({
      name: "create_draft",
      description:
        "Save a draft email without sending it. Supports replies through in_reply_to. Returns the draft ID; send it later with send_draft.",
      risk: "write",
      schema: composeShape,
      title: composeTitle("Save draft"),
      async handler(args, ctx) {
        const c = await compose(args, ctx).catch((e: Error) => e);
        if (c instanceof Error) return fail(c.message);
        const d = await postJson<{ id: string }>(ctx, "/drafts", {
          message: { raw: c.raw, threadId: c.threadId },
        });
        return ok(`Saved draft ${d.id} to ${c.to.join(", ")}: ${c.subject}`);
      },
    }),
    defineTool({
      name: "send_message",
      description:
        "Send an email now. This is irreversible and the owner is asked to approve each call. To reply, pass in_reply_to (a Gmail message ID); the recipient, subject, and thread then default from the original. Plain-text body only.",
      risk: "sensitive",
      schema: composeShape,
      title: composeTitle("Send email"),
      async handler(args, ctx) {
        const c = await compose(args, ctx).catch((e: Error) => e);
        if (c instanceof Error) return fail(c.message);
        const sent = await postJson<{ id: string; threadId: string }>(ctx, "/messages/send", {
          raw: c.raw,
          threadId: c.threadId,
        });
        return ok(`Sent message ${sent.id} (thread ${sent.threadId}) to ${c.to.join(", ")}: ${c.subject}`);
      },
    }),
    defineTool({
      name: "send_draft",
      description: "Send an existing draft by its draft ID. Irreversible; the owner approves each call.",
      risk: "sensitive",
      schema: {
        draft_id: z.string(),
        subject: z.string().optional().describe("The draft's subject, shown on the approval card."),
        to: z.string().optional().describe("The draft's recipient, shown on the approval card."),
      },
      title: (a) => `Send draft ${a.draft_id}${a.to ? ` to ${a.to}` : ""}${a.subject ? `: ${a.subject}` : ""}`,
      async handler({ draft_id }, ctx) {
        const sent = await postJson<{ id: string; threadId: string }>(ctx, "/drafts/send", { id: draft_id });
        return ok(`Sent draft as message ${sent.id} (thread ${sent.threadId}).`);
      },
    }),
    defineTool({
      name: "modify_labels",
      description:
        "Add or remove labels on a message. Archive = remove INBOX. Mark read = remove UNREAD. Mark unread = add UNREAD. Star = add STARRED. Get label IDs from list_labels.",
      risk: "write",
      schema: {
        message_id: z.string(),
        add_label_ids: z.array(z.string()).optional(),
        remove_label_ids: z.array(z.string()).optional(),
      },
      title: (a) =>
        `Change labels on message ${a.message_id}${a.add_label_ids?.length ? `, add ${a.add_label_ids.join(",")}` : ""}${a.remove_label_ids?.length ? `, remove ${a.remove_label_ids.join(",")}` : ""}`,
      async handler({ message_id, add_label_ids, remove_label_ids }, ctx) {
        if (!add_label_ids?.length && !remove_label_ids?.length) return fail("Give add_label_ids or remove_label_ids.");
        const m = await postJson<Message>(ctx, `/messages/${encodeURIComponent(message_id)}/modify`, {
          addLabelIds: add_label_ids ?? [],
          removeLabelIds: remove_label_ids ?? [],
        });
        return ok(`Message ${m.id} now has labels: ${(m.labelIds ?? []).join(", ") || "(none)"}`);
      },
    }),
    defineTool({
      name: "trash_message",
      description: "Move a message to the trash. Gmail deletes trashed mail after 30 days. The owner approves each call.",
      risk: "sensitive",
      schema: {
        message_id: z.string(),
        subject: z.string().optional().describe("The message's subject, shown on the approval card."),
      },
      title: (a) => `Trash email ${a.message_id}${a.subject ? `: ${a.subject}` : ""}`,
      async handler({ message_id }, ctx) {
        const m = await postJson<Message>(ctx, `/messages/${encodeURIComponent(message_id)}/trash`, undefined);
        return ok(`Moved message ${m.id} to the trash.`);
      },
    }),
  ],
};
