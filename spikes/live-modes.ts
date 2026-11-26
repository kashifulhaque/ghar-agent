// Live check of permission modes, context usage, and bots against a dev
// instance (DEV_NO_AUTH) on bazzite. Uses both Claude logins; costs a few cents.
// Usage: bun spikes/live-modes.ts [http://localhost:8789]
import type { BotSummary, ClientMessage, Conversation, ServerMessage, UiEvent } from "../src/shared/protocol.ts";

const base = process.argv[2] ?? "http://localhost:8789";
const headers = { "Content-Type": "application/json", Origin: base };
const ws = new WebSocket(base.replace(/^http/, "ws") + "/ws", { headers: { Origin: base } } as never);
const convs = new Map<string, Conversation>();
const events: { conv: string; ev: UiEvent }[] = [];
const waiters: { pred: (m: ServerMessage) => boolean; res: (m: ServerMessage) => void }[] = [];

ws.onmessage = (e) => {
  const m = JSON.parse(String(e.data)) as ServerMessage;
  if (m.type === "event") events.push({ conv: m.conversationId, ev: m.event });
  if (m.type === "conversation") convs.set(m.conversation.id, m.conversation);
  if (m.type === "error") console.log("  server error:", m.message);
  for (const w of [...waiters]) if (w.pred(m)) (waiters.splice(waiters.indexOf(w), 1), w.res(m));
};
const send = (m: ClientMessage) => ws.send(JSON.stringify(m));
const waitFor = (pred: (m: ServerMessage) => boolean, ms = 240_000) =>
  new Promise<ServerMessage>((res, rej) => {
    waiters.push({ pred, res });
    setTimeout(() => rej(new Error("timed out")), ms);
  });
const evIn = (conv: string, kind: UiEvent["kind"]) => (m: ServerMessage) =>
  m.type === "event" && m.conversationId === conv && m.event.kind === kind;
const api = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
  const r = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  if (!r.ok) throw new Error(`${method} ${path}: ${r.status} ${await r.text()}`);
  return (await r.json()) as T;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let failures = 0;
const check = (name: string, ok: boolean, detail = "") => {
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` - ${detail}` : ""}`);
  if (!ok) failures++;
};
const note = (s: string) => console.log(`NOTE ${s}`);

await new Promise<void>((r) => (ws.onopen = () => r()));
await waitFor((m) => m.type === "ready");

/** Sends a message, approves every approval that comes up, and waits for the turn result. */
async function turn(conv: string, text: string, approve = true): Promise<{ ok: boolean; approvals: string[] }> {
  const approvals: string[] = [];
  const start = events.length;
  send({ type: "send", conversationId: conv, text });
  for (;;) {
    const m = (await waitFor((x) => x.type === "event" && x.conversationId === conv && (x.event.kind === "approval_request" || x.event.kind === "turn_result"))) as Extract<ServerMessage, { type: "event" }>;
    if (m.event.kind === "approval_request") {
      approvals.push(`${m.event.approval.tool}: ${m.event.approval.title}`);
      send({ type: "approve", approvalId: m.event.approval.id, decision: approve ? "allow" : "deny" });
      continue;
    }
    void start;
    return { ok: (m.event as { ok: boolean }).ok, approvals };
  }
}

async function chat(account: "personal" | "work", mode: Conversation["permissionMode"]) {
  const c = await api<Conversation>("POST", "/api/conversations", { account, model: "sonnet", permissionMode: mode });
  send({ type: "subscribe", conversationId: c.id, lastSeq: 0 });
  await waitFor((m) => m.type === "replay_done" && m.conversationId === c.id);
  return c.id;
}

// 1. Auto mode on each account.
for (const account of ["personal", "work"] as const) {
  const id = await chat(account, "auto");
  const r = await turn(id, "Run `echo cb-auto-$(date +%s) > /tmp/cb-auto-test && cat /tmp/cb-auto-test` with the Bash tool and reply with the output only.");
  const mode = convs.get(id)?.permissionMode;
  check(`${account}: auto-mode turn ok`, r.ok);
  note(`${account}: mode after first turn = ${mode}; approvals asked = ${r.approvals.length ? r.approvals.join(" | ") : "none"}`);
  const changed = events.filter((e) => e.conv === id && e.ev.kind === "permission_mode_changed").map((e) => JSON.stringify(e.ev));
  if (changed.length) note(`${account}: ${changed.join(" ")}`);

  // 2. Context snapshot after the turn, then a full count.
  await sleep(3000);
  const ctx = convs.get(id)?.context;
  check(`${account}: context snapshot stored`, !!ctx && ctx.totalTokens > 0, ctx ? `${ctx.totalTokens}/${ctx.maxTokens} (${ctx.percentage}%), ${ctx.categories.length} categories, ${ctx.detail}` : "none");
  send({ type: "refresh_context", conversationId: id, detail: "full" });
  await waitFor((m) => m.type === "conversation" && m.conversation.id === id && m.conversation.context?.detail === "full", 60_000).then(
    (m) => {
      const c = (m as Extract<ServerMessage, { type: "conversation" }>).conversation.context!;
      check(`${account}: full context count`, true, `${c.totalTokens} tokens: ${c.categories.filter((x) => x.kind === "used").map((x) => `${x.name} ${x.tokens}`).join(", ")}`);
    },
    () => check(`${account}: full context count`, false, "timed out"),
  );

  // 3. Bypass on the live query.
  send({ type: "set_permission_mode", conversationId: id, mode: "bypassPermissions" });
  await sleep(2500);
  const after = convs.get(id)?.permissionMode;
  note(`${account}: after asking for bypass, mode = ${after}`);
  check(`${account}: bypass request answered`, after === "bypassPermissions" || events.some((e) => e.conv === id && e.ev.kind === "notice"));
}

// 4. Plan mode: the plan comes back as an ExitPlanMode approval; approving returns to Manual.
{
  const id = await chat("personal", "default");
  send({ type: "set_permission_mode", conversationId: id, mode: "plan" });
  await sleep(500);
  const r = await turn(id, "Plan how you would create the file /tmp/cb-plan-test.txt containing the word hello. Keep the plan to two steps, then present it for approval.");
  const sawPlan = r.approvals.some((a) => a.startsWith("ExitPlanMode"));
  check("plan: ExitPlanMode approval shown", sawPlan, r.approvals.join(" | ") || "no approvals");
  await sleep(2000);
  note(`plan: mode after approval = ${convs.get(id)?.permissionMode}`);
  check("plan: mode left plan after approval", !sawPlan || convs.get(id)?.permissionMode !== "plan");
}

// 5. A bot: run a routine now; it should edit its memory and notify.
{
  const bot = await api<BotSummary>("POST", "/api/bots", {
    name: "Live check bot",
    instructions: "You are a test bot. Do exactly what each routine says, briefly.",
    account: "personal",
    model: "sonnet",
    permissionMode: "auto",
  });
  check("bot created", !!bot.threadId, bot.folder);
  send({ type: "subscribe", conversationId: bot.threadId, lastSeq: 0 });
  await waitFor((m) => m.type === "replay_done" && m.conversationId === bot.threadId);
  const routine = await api<{ id: string }>("POST", `/api/bots/${bot.id}/routines`, {
    name: "Live check",
    prompt: "Add a line `- Live check ran.` to your MEMORY.md, then call notify with the title 'Live check done' and a one-line body.",
    schedule: { kind: "daily", time: "03:00" },
  });
  const { conversationId: run } = await api<{ conversationId: string }>("POST", `/api/routines/${routine.id}/run`);
  check("routine run started", !!run);
  send({ type: "subscribe", conversationId: run, lastSeq: 0 });
  // Approve anything the run asks for, until the report reaches the thread.
  const approveLoop = (async () => {
    for (;;) {
      const m = (await waitFor(evIn(run, "approval_request"), 300_000).catch(() => null)) as Extract<ServerMessage, { type: "event" }> | null;
      if (!m || m.event.kind !== "approval_request") return;
      note(`run asked: ${m.event.approval.tool}: ${m.event.approval.title}`);
      send({ type: "approve", approvalId: m.event.approval.id, decision: "allow" });
    }
  })();
  const rep = (await waitFor(evIn(bot.threadId, "bot_report"), 300_000).catch(() => null)) as Extract<ServerMessage, { type: "event" }> | null;
  check("report reached the thread", !!rep, rep && rep.event.kind === "bot_report" ? rep.event.report.title : "");
  await waitFor(evIn(run, "turn_result"), 120_000).catch(() => null);
  const mem = await api<{ bot: string }>("GET", `/api/bots/${bot.id}/memory`);
  check("memory updated by the bot", mem.bot.includes("Live check ran"), mem.bot.split("\n").slice(-2).join(" / "));
  const list = await api<BotSummary[]>("GET", "/api/bots");
  const r = list.find((b) => b.id === bot.id)?.routines[0];
  check("routine status recorded", r?.lastStatus === "ok", String(r?.lastStatus));
  void approveLoop;
}

console.log(failures === 0 ? "\nAll checks passed." : `\n${failures} check(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
