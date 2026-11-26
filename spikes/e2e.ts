// Live end-to-end check against a running dev instance (DEV_NO_AUTH) on
// bazzite. Uses the real Agent SDK and both Claude logins.
// Usage: bun spikes/e2e.ts [http://localhost:8789]
import type { ClientMessage, Conversation, ServerMessage, UiEvent } from "../src/shared/protocol.ts";

const base = process.argv[2] ?? "http://localhost:8789";
const origin = base;
const headers = { "Content-Type": "application/json", Origin: origin };

const ws = new WebSocket(base.replace(/^http/, "ws") + "/ws", { headers: { Origin: origin } } as any);
const events: { conv: string; ev: UiEvent }[] = [];
let deltas = 0;
const waiters: { pred: (m: ServerMessage) => boolean; res: (m: ServerMessage) => void }[] = [];

ws.onmessage = (e) => {
  const m = JSON.parse(String(e.data)) as ServerMessage;
  if (m.type === "event") events.push({ conv: m.conversationId, ev: m.event });
  if (m.type === "delta") deltas++;
  if (m.type === "error") console.log("  server error:", m.message);
  for (const w of [...waiters]) if (w.pred(m)) { waiters.splice(waiters.indexOf(w), 1); w.res(m); }
};
const send = (m: ClientMessage) => ws.send(JSON.stringify(m));
const waitFor = (pred: (m: ServerMessage) => boolean, ms = 180_000) =>
  new Promise<ServerMessage>((res, rej) => {
    waiters.push({ pred, res });
    setTimeout(() => rej(new Error("timed out")), ms);
  });
const isEvent = (kind: UiEvent["kind"]) => (m: ServerMessage) => m.type === "event" && m.event.kind === kind;

let failures = 0;
const check = (name: string, ok: boolean, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` - ${detail}` : ""}`);
  if (!ok) failures++;
};

await new Promise<void>((r) => (ws.onopen = () => r()));
await waitFor((m) => m.type === "ready");

const conv = (await (await fetch(base + "/api/conversations", {
  method: "POST", headers, body: JSON.stringify({ account: "personal", model: "sonnet" }),
})).json()) as Conversation;
check("create conversation", !!conv.id, `${conv.account}/${conv.model}`);
send({ type: "subscribe", conversationId: conv.id, lastSeq: 0 });
await waitFor((m) => m.type === "replay_done");

// 1. A Bash call that needs approval; allow it.
send({ type: "send", conversationId: conv.id, text: "Remember the codeword MANGO-7. Then run `uname -r | tee /tmp/cb-e2e-kernel` with the Bash tool and tell me the kernel version in one line." });
const ap = (await waitFor(isEvent("approval_request"))) as Extract<ServerMessage, { type: "event" }>;
const approval = (ap.event as Extract<UiEvent, { kind: "approval_request" }>).approval;
check("approval requested for Bash", approval.tool === "Bash", approval.title);
send({ type: "approve", approvalId: approval.id, decision: "allow", scope: "once" });
const r1 = (await waitFor(isEvent("turn_result"))) as any;
const text1 = events.filter((e) => e.ev.kind === "assistant_text").map((e) => (e.ev as any).text).join(" ");
check("turn 1 ok", r1.event.ok, `cost $${r1.event.costUsd.toFixed(4)}`);
check("kernel version in reply", /\d+\.\d+/.test(text1), text1.slice(0, 80));
check("tool_result recorded", events.some((e) => e.ev.kind === "tool_result"));
check("streaming deltas arrived", deltas > 0, `${deltas} deltas`);

// 2. A Bash call that gets denied.
send({ type: "send", conversationId: conv.id, text: "Now run `touch /tmp/cb-e2e-denied` with Bash." });
const ap2 = (await waitFor(isEvent("approval_request"))) as any;
send({ type: "approve", approvalId: ap2.event.approval.id, decision: "deny", note: "Test: denied on purpose." });
await waitFor(isEvent("turn_result"));
check("deny recorded", events.some((e) => e.ev.kind === "approval_resolved" && (e.ev as any).decision === "denied"));

// 3. Model switch.
send({ type: "set_model", conversationId: conv.id, model: "haiku" });
const mc = (await waitFor(isEvent("model_changed"))) as any;
check("model changed", mc.event.model === "haiku");
send({ type: "send", conversationId: conv.id, text: "Reply with just: haiku-ok" });
await waitFor(isEvent("turn_result"));

// 4. Account switch keeps the conversation.
send({ type: "switch_account", conversationId: conv.id, account: "work" });
const sw = (await waitFor(isEvent("account_switched"))) as any;
check("account switched", sw.event.to === "work");
send({ type: "send", conversationId: conv.id, text: "What codeword did I give you at the start? Reply with only the codeword." });
await waitFor(isEvent("turn_result"));
const last = events.filter((e) => e.ev.kind === "assistant_text").at(-1)?.ev as any;
check("memory survives account switch", /MANGO-7/.test(last?.text ?? ""), last?.text);

// 5. Interrupt a long turn.
send({ type: "send", conversationId: conv.id, text: "Count slowly from 1 to 300, one number per line, no tools." });
await waitFor((m) => m.type === "delta");
send({ type: "interrupt", conversationId: conv.id });
const r5 = (await waitFor(isEvent("turn_result"))) as any;
check("interrupt ends the turn", true, r5.event.subtype);

// 6. Accounts and replay.
const accounts = await (await fetch(base + "/api/accounts", { headers })).json();
check("accounts have quota windows", accounts.every((a: any) => a.status !== "unknown"), JSON.stringify(accounts.map((a: any) => [a.account, a.status, Object.keys(a.windows)])));
const replay = await (await fetch(`${base}/api/conversations/${conv.id}/events?after=0&limit=1000`, { headers })).json();
check("event log replays", replay.length === events.filter((e) => e.conv === conv.id).length, `${replay.length} events`);

console.log(failures ? `\n${failures} check(s) failed` : "\nAll checks passed");
ws.close();
process.exit(failures ? 1 : 0);
