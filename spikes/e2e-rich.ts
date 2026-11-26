// Live check of effort, thinking summaries, uploads, commands, and @ mentions
// against a dev instance (DEV_NO_AUTH) on bazzite.
// Usage: bun spikes/e2e-rich.ts [http://localhost:8789]
import type { Attachment, Conversation, ServerMessage, UiEvent } from "../src/shared/protocol.ts";

const base = process.argv[2] ?? "http://localhost:8789";
const headers = { Origin: base };
const ws = new WebSocket(base.replace(/^http/, "ws") + "/ws", { headers } as any);
const events: UiEvent[] = [];
const channels = new Set<string>();
let onTurn: (() => void) | undefined;
let failures = 0;
const check = (name: string, ok: boolean, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` - ${detail}` : ""}`);
  if (!ok) failures++;
};

ws.onmessage = (e) => {
  const m = JSON.parse(String(e.data)) as ServerMessage;
  if (m.type === "delta") channels.add(m.channel ?? "none");
  if (m.type === "error") console.log("  server error:", m.message);
  if (m.type !== "event") return;
  events.push(m.event);
  if (m.event.kind === "approval_request") {
    ws.send(JSON.stringify({ type: "approve", approvalId: m.event.approval.id, decision: "deny", note: "Test." }));
  }
  if (m.event.kind === "turn_result") onTurn?.();
};
await new Promise<void>((r) => (ws.onopen = () => r()));

async function turn(text: string, attachments?: string[]) {
  const from = events.length;
  const done = new Promise<void>((r) => (onTurn = r));
  ws.send(JSON.stringify({ type: "send", conversationId: conv.id, text, attachments }));
  await Promise.race([done, new Promise((_, rej) => setTimeout(() => rej(new Error("turn timed out")), 240_000))]);
  return events.slice(from);
}
const textOf = (evs: UiEvent[]) =>
  evs.filter((e) => e.kind === "assistant_text").map((e: any) => e.text).join(" ");

// Models carry versions and effort levels.
const models = await (await fetch(`${base}/api/models?account=personal`, { headers })).json();
const sonnet = models.find((m: any) => m.value === "sonnet");
check("model labels have versions", /Sonnet \d/.test(sonnet?.label ?? ""), models.slice(0, 4).map((m: any) => m.label).join(", "));
check("effort levels listed", (sonnet?.effortLevels ?? []).length > 0, (sonnet?.effortLevels ?? []).join("/"));

const conv = (await (await fetch(`${base}/api/conversations`, {
  method: "POST",
  headers: { ...headers, "Content-Type": "application/json" },
  body: JSON.stringify({ account: "personal", model: "sonnet", effort: "high", thinkingDisplay: "summarized" }),
})).json()) as Conversation;
check("conversation stores effort and thinking", conv.effort === "high" && conv.thinkingDisplay === "summarized");
ws.send(JSON.stringify({ type: "subscribe", conversationId: conv.id, lastSeq: 0 }));

// Thinking summaries stream on their own channel.
let evs = await turn("A bat and a ball cost $1.10 in total. The bat costs $1.00 more than the ball. Think it through carefully, then give only the ball's price.");
check("thinking event recorded", evs.some((e) => e.kind === "thinking"), `${evs.filter((e) => e.kind === "thinking").length} thinking events`);
check("delta channels", channels.has("text"), [...channels].join(","));
check("answer correct", /0?\.05|5 cents/.test(textOf(evs)), textOf(evs).slice(0, 60));

// Effort changes mid-session.
ws.send(JSON.stringify({ type: "set_effort", conversationId: conv.id, effort: "low" }));
await new Promise((r) => setTimeout(r, 1500));
check("effort_changed emitted", events.some((e) => e.kind === "effort_changed" && (e as any).effort === "low"));
evs = await turn("Reply with just: low-ok");
check("turn after effort change ok", evs.some((e) => e.kind === "turn_result" && (e as any).ok));

// Image upload goes to Claude as an image block.
const png = Bun.file(new URL("../web/public/icons/icon-192.png", import.meta.url));
const form = new FormData();
form.append("file", new File([await png.arrayBuffer()], "icon.png", { type: "image/png" }));
const up = await fetch(`${base}/api/uploads?conversationId=${conv.id}`, { method: "POST", headers, body: form });
const att = (await up.json()) as Attachment;
check("upload accepted as image", up.ok && att.kind === "image", `${att.name} ${att.size} B`);
const served = await fetch(`${base}/api/uploads/${att.id}`, { headers });
check("upload served back", served.ok && served.headers.get("content-type") === "image/png");
evs = await turn("Describe this image in one short sentence. Don't use tools.", [att.id]);
check("Claude saw the image", textOf(evs).length > 10 && !/no image|can't see|cannot see/i.test(textOf(evs)), textOf(evs).slice(0, 100));
check("user_message stores attachment", evs.some((e) => e.kind === "user_message" && (e as any).attachments?.length === 1));

// A fake image (text with a .png name) is treated as a plain file.
const fake = new FormData();
fake.append("file", new File(["not an image"], "fake.png", { type: "image/png" }));
const fakeAtt = await (await fetch(`${base}/api/uploads?conversationId=${conv.id}`, { method: "POST", headers, body: fake })).json();
check("magic bytes checked", fakeAtt.kind === "file");

// Commands and file mentions.
const cmds = await (await fetch(`${base}/api/commands?conversationId=${conv.id}`, { headers })).json();
check("app commands listed", ["new", "model", "effort"].every((n) => cmds.some((c: any) => c.name === n && c.source === "app")));
check("Claude Code commands listed", cmds.some((c: any) => c.source === "claude"), cmds.filter((c: any) => c.source === "claude").slice(0, 6).map((c: any) => c.name).join(", "));
const files = await (await fetch(`${base}/api/files?q=claude-bot/README`, { headers })).json();
check("file search finds README.md", files.some((f: any) => f.path.endsWith("claude-bot/README.md")), files[0]?.display);
const secret = await (await fetch(`${base}/api/files?q=id_ed25519`, { headers })).json();
check("file search hides ~/.ssh", !secret.some((f: any) => f.path.includes("/.ssh/")), `${secret.length} results`);
evs = await turn("In one sentence, what is the first heading in @~/claude-bot/workspace/.claude/CLAUDE.md ?");
check("@ mention resolves", /Claude bot instructions/i.test(textOf(evs)), textOf(evs).slice(0, 100));

console.log(failures ? `\n${failures} check(s) failed` : "\nAll rich-feature checks passed");
ws.close();
process.exit(failures ? 1 : 0);
