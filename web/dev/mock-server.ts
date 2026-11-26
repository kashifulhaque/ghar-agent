// Mock server for developing and testing the web UI without the real agent.
//
//   bun web/dev/mock-server.ts        # http://localhost:8788
//
// In-memory data. Implements the HTTP API and WebSocket protocol in
// src/shared/protocol.ts. Send a message to run the scripted turn. Commands in
// the message text:
//   /quota   personal account is rejected (shows the quota banner)
//   /warn    personal account is running low
//   /reset   personal account is allowed again
//   /error   the turn ends with an error notice
// After POST /api/auth/logout the session reports signed out until /mock/in.

import { join } from "node:path";
import type { ServerWebSocket } from "bun";
import type {
  Account,
  AccountState,
  Approval,
  Attachment,
  BotSummary,
  ContextUsage,
  ClientMessage,
  CommandOption,
  Conversation,
  EffortLevel,
  FileSuggestion,
  ModelOption,
  ServerMessage,
  StoredEvent,
  UiEvent,
} from "../../src/shared/protocol.ts";
import index from "../index.html";

const PORT = Number(process.env.PORT ?? 8788);
const PUBLIC = join(import.meta.dir, "..", "public");

// ------------------------------------------------------------------ state

const iso = (offsetMs = 0) => new Date(Date.now() + offsetMs).toISOString();
const uid = () => crypto.randomUUID();
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

let signedOut = false;
const convs = new Map<string, Conversation>();
const logs = new Map<string, StoredEvent[]>();
const approvals = new Map<string, Approval>();
const waiters = new Map<string, (d: { decision: "allow" | "deny"; scope?: "once" | "conversation"; note?: string }) => void>();
const allowedTools = new Map<string, Set<string>>();
const runs = new Map<string, { aborted: boolean }>();
const sockets = new Set<ServerWebSocket<unknown>>();
const subs = new Map<string, Set<ServerWebSocket<unknown>>>();

const inFiveHours = Math.floor(Date.now() / 1000) + 3 * 3600 + 17 * 60;
const inSevenDays = Math.floor(Date.now() / 1000) + 3 * 86400;

let accounts: AccountState[] = [
  {
    account: "personal",
    label: "Personal",
    plan: "Claude Pro",
    status: "allowed",
    rateLimitType: "five_hour",
    resetsAt: inFiveHours,
    windows: {
      five_hour: { utilization: 0.22, resetsAt: inFiveHours, status: "allowed" },
      seven_day: { utilization: 0.48, resetsAt: inSevenDays, status: "allowed" },
    },
    credentialExpiresAt: "2026-12-23T00:00:00Z",
    updatedAt: iso(),
  },
  {
    account: "work",
    label: "Work",
    plan: "Claude Team",
    status: "allowed",
    rateLimitType: "five_hour",
    resetsAt: inFiveHours,
    windows: {
      five_hour: { utilization: 0.05, resetsAt: inFiveHours, status: "allowed" },
      seven_day: { utilization: 0.12, resetsAt: inSevenDays, status: "allowed" },
    },
    credentialExpiresAt: "2026-12-25T00:00:00Z",
    updatedAt: iso(),
  },
];

const ALL_EFFORT: EffortLevel[] = ["low", "medium", "high", "xhigh", "max"];

function modelsFor(account: Account): ModelOption[] {
  const base: ModelOption[] = [
    { value: "sonnet", resolved: "claude-sonnet-5-5", label: "Sonnet 5.5", description: "Fast and capable. The default for most work.", featured: true, effortLevels: ["low", "medium", "high"] },
    { value: "opus", resolved: "claude-opus-5", label: "Opus 5", description: "Deepest reasoning, slower, uses more quota.", featured: true, effortLevels: ALL_EFFORT },
    { value: "haiku", resolved: "claude-haiku-5", label: "Haiku 5", description: "Quick answers and light tasks.", featured: true, effortLevels: [] },
    { value: "fable", resolved: "claude-fable-5", label: "Fable 5", description: "Long-form writing and careful editing.", featured: true, effortLevels: ["low", "medium", "high", "max"] },
    { value: "claude-opus-4-5", label: "Opus 4.5", featured: false, effortLevels: [] },
    { value: "claude-sonnet-4-5", label: "Sonnet 4.5", featured: false, effortLevels: [] },
    { value: "claude-haiku-4-5", label: "Haiku 4.5", featured: false, effortLevels: [] },
  ];
  if (account === "work") base.push({ value: "mythos", resolved: "claude-mythos-1", label: "Mythos 1", description: "Research preview.", featured: false, effortLevels: ["medium", "high"] });
  return base;
}

// uploads, files, commands
const uploadsMem = new Map<string, { att: Attachment; bytes: Uint8Array }>();
const FILES = [
  "~/claude-bot/workspace/src/config.ts",
  "~/claude-bot/workspace/src/net.ts",
  "~/claude-bot/workspace/CLAUDE.md",
  "~/claude-bot/docs/PLAN.md",
  "~/claude-bot/web/app.tsx",
  "~/claude-bot/web/styles.css",
  "~/projects/glance/README.md",
  "~/projects/glance/src/main.ts",
];
const DIRS = ["~/claude-bot/", "~/claude-bot/workspace/", "~/claude-bot/web/", "~/projects/"];
const COMMANDS: CommandOption[] = [
  { name: "new", description: "Start a new conversation", source: "app" },
  { name: "clear", description: "Start a fresh conversation; this one stays in the list", source: "app" },
  { name: "model", description: "Change the model", argumentHint: "<name>", source: "app" },
  { name: "effort", description: "Set the effort level", argumentHint: "low | medium | high | xhigh | max | default", source: "app" },
  { name: "thinking", description: "Show or hide thinking summaries", argumentHint: "on | off", source: "app" },
  { name: "account", description: "Switch to the personal or work account", argumentHint: "personal | work", source: "app" },
  { name: "compact", description: "Summarize the conversation to free up context", argumentHint: "[focus]", source: "claude" },
  { name: "context", description: "Show how much context is in use", source: "claude" },
  { name: "cost", description: "Show token usage for this session", source: "claude" },
  { name: "review", description: "Review the pending changes", source: "claude" },
  { name: "init", description: "Create a CLAUDE.md for this workspace", source: "claude" },
];

// ----------------------------------------------------------------- helpers

function sendTo(ws: ServerWebSocket<unknown>, m: ServerMessage) {
  ws.send(JSON.stringify(m));
}
function broadcast(m: ServerMessage) {
  for (const ws of sockets) sendTo(ws, m);
}
function toSubs(id: string, m: ServerMessage) {
  for (const ws of subs.get(id) ?? []) sendTo(ws, m);
}

function newConv(opts: Partial<Conversation> = {}): Conversation {
  const c: Conversation = {
    id: uid(),
    title: "New conversation",
    account: "personal",
    model: "sonnet",
    effort: null,
    thinkingDisplay: "summarized",
    permissionMode: "default",
    kind: "chat",
    botId: null,
    context: null,
    state: "idle",
    live: false,
    pinned: false,
    archived: false,
    lastSeq: 0,
    costUsd: 0,
    createdAt: iso(),
    updatedAt: iso(),
    ...opts,
  };
  convs.set(c.id, c);
  logs.set(c.id, []);
  return c;
}

function touch(c: Conversation) {
  c.updatedAt = iso();
  broadcast({ type: "conversation", conversation: { ...c } });
}

function emit(id: string, event: UiEvent, at = iso()) {
  const log = logs.get(id)!;
  const seq = log.length + 1;
  log.push({ seq, at, event });
  const c = convs.get(id)!;
  c.lastSeq = seq;
  toSubs(id, { type: "event", conversationId: id, seq, at, event });
  touch(c);
}

function setState(id: string, state: Conversation["state"]) {
  const c = convs.get(id)!;
  c.state = state;
  c.live = state !== "idle";
  touch(c);
}

function setAccount(patch: Partial<AccountState> & { account: Account }) {
  accounts = accounts.map((a) => (a.account === patch.account ? { ...a, ...patch, updatedAt: iso() } : a));
  broadcast({ type: "accounts", accounts });
}

// ------------------------------------------------------------- bots (mock)

const mockContext = (pctUsed: number): ContextUsage => {
  const max = 200_000;
  const total = Math.round((max * pctUsed) / 100);
  const msgs = Math.max(0, total - 3100 - 14_800 - 2400 - 900);
  return {
    totalTokens: total,
    maxTokens: max,
    percentage: pctUsed,
    model: "claude-sonnet-5-5",
    categories: [
      { id: "system_prompt", name: "System prompt", tokens: 3100, kind: "used" },
      { id: "system_tools", name: "System tools", tokens: 14_800, kind: "used" },
      { id: "custom_agents", name: "Custom agents", tokens: 900, kind: "used" },
      { id: "memory_files", name: "Memory files", tokens: 2400, kind: "used" },
      { id: "messages", name: "Messages", tokens: msgs, kind: "used" },
      { id: "autocompact_buffer", name: "Autocompact buffer", tokens: 33_000, kind: "buffer" },
      { id: "free_space", name: "Free space", tokens: Math.max(0, max - total - 33_000), kind: "free" },
      { id: "system_tools_deferred", name: "System tools (deferred)", tokens: 6200, kind: "deferred" },
    ],
    memoryFiles: [{ path: "/var/home/ifkash/claude-bot/workspace/.claude/CLAUDE.md", tokens: 2400 }],
    detail: "summary",
    at: iso(-120_000),
  };
};

const bots: BotSummary[] = [];
function seedBot() {
  const thread = newConv({ title: "Homelab watcher", kind: "bot", permissionMode: "auto", context: mockContext(31) });
  const id = uid();
  thread.botId = id;
  const run = newConv({ title: "Morning check · 26 Nov, 08:00", kind: "run", botId: id, permissionMode: "auto", createdAt: iso(-5 * 3600_000), context: mockContext(12) });
  emit(run.id, { kind: "user_message", text: 'Routine "Morning check" (scheduled run, 26 Nov, 08:00).\n\nCheck disk space and failed units.', account: "personal", model: "sonnet" });
  emit(run.id, { kind: "tool_use", toolUseId: "t1", name: "Bash", input: { command: "df -h /var" } });
  emit(run.id, { kind: "tool_result", toolUseId: "t1", isError: false, content: "/dev/nvme0n1p3  931G  848G   83G  92% /var", truncated: false });
  const report = {
    id: uid(),
    botId: id,
    conversationId: run.id,
    title: "/var on bazzite is 92% full",
    body: "Podman images take **212 GB**. `podman image prune -a` would free about 140 GB. Want me to run it?",
    level: "action" as const,
    createdAt: iso(-5 * 3600_000 + 60_000),
  };
  emit(thread.id, { kind: "routine_started", routineId: "r1", name: "Morning check", runConversationId: run.id });
  emit(thread.id, { kind: "bot_report", report });
  bots.push({
    id,
    name: "Homelab watcher",
    instructions: "You look after bazzite. Watch disk space, containers, and failed services. Fix small things; ask before anything risky.",
    account: "personal",
    model: "sonnet",
    effort: null,
    permissionMode: "auto",
    shareMemory: true,
    paused: false,
    threadId: thread.id,
    folder: "/var/home/ifkash/claude-bot/workspace/bots/homelab-watcher-3f9a1c",
    createdAt: iso(-86400_000),
    updatedAt: iso(-3600_000),
    routines: [
      {
        id: "r1",
        botId: id,
        name: "Morning check",
        prompt: "Check disk space and failed systemd units on bazzite. Notify me only if something needs attention.",
        schedule: { kind: "daily", time: "08:00" },
        enabled: true,
        createdBy: "user",
        nextRunAt: iso(19 * 3600_000),
        lastRunAt: iso(-5 * 3600_000),
        lastRunConversationId: run.id,
        lastStatus: "ok",
        createdAt: iso(-86400_000),
      },
      {
        id: "r2",
        botId: id,
        name: "Container updates",
        prompt: "List containers with newer images available.",
        schedule: { kind: "daily", time: "21:00", days: [0] },
        enabled: false,
        createdBy: "bot",
        nextRunAt: null,
        lastRunAt: null,
        lastRunConversationId: null,
        lastStatus: null,
        createdAt: iso(-86400_000),
      },
    ],
    reports: [report],
    activeRuns: 0,
    state: "idle",
  });
}

// -------------------------------------------------------------------- seed

seedBot();

{
  const a = newConv({ title: "Disk usage on bazzite", updatedAt: iso(-3600_000), pinned: true, context: mockContext(47) });
  const t0 = Date.now() - 3600_000 * 1.2;
  const seed: UiEvent[] = [
    { kind: "user_message", text: "How full is /var/home?", account: "personal", model: "sonnet" },
    { kind: "thinking", messageId: "m0", text: "The user wants disk usage for the home volume. `df -h` on that mount answers it directly, so I will run that and report the percentage." },
    { kind: "assistant_text", messageId: "m1", text: "I'll check with `df`." },
    { kind: "tool_use", toolUseId: "s1", name: "Bash", input: { command: "df -h /var/home", description: "Show disk usage" } },
    {
      kind: "tool_result",
      toolUseId: "s1",
      isError: false,
      content: "Filesystem      Size  Used Avail Use% Mounted on\n/dev/nvme0n1p3  931G  412G  519G  45% /var/home",
      truncated: false,
    },
    { kind: "assistant_text", messageId: "m2", text: "`/var/home` is **45% full**: 412 GB used, 519 GB free. Nothing to worry about." },
    { kind: "turn_result", ok: true, subtype: "success", costUsd: 0.0123, durationMs: 6400, numTurns: 2 },
  ];
  seed.forEach((e, i) => {
    const log = logs.get(a.id)!;
    log.push({ seq: i + 1, at: new Date(t0 + i * 1500).toISOString(), event: e });
  });
  a.lastSeq = seed.length;
  newConv({ title: "VPN rollout notes", updatedAt: iso(-86400_000 * 2), account: "work", model: "opus" });
  newConv({ title: "Old experiment", archived: true, updatedAt: iso(-86400_000 * 9) });
}

// -------------------------------------------------------------- the script

class Aborted extends Error {}

async function wait(id: string, ms: number) {
  const run = runs.get(id);
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (run?.aborted) throw new Aborted();
    await sleep(Math.min(40, end - Date.now()));
  }
  if (run?.aborted) throw new Aborted();
}

async function streamThinking(id: string, text: string) {
  const c = convs.get(id)!;
  if (c.thinkingDisplay !== "summarized") return;
  const parts = text.match(/\S+\s*/g) ?? [text];
  for (let i = 0; i < parts.length; i += 3) {
    toSubs(id, { type: "delta", conversationId: id, text: parts.slice(i, i + 3).join(""), channel: "thinking" });
    await wait(id, 70);
  }
  emit(id, { kind: "thinking", messageId: uid(), text });
}

async function streamText(id: string, text: string) {
  const parts = text.match(/\S+\s*|\n+/g) ?? [text];
  for (let i = 0; i < parts.length; i += 2) {
    toSubs(id, { type: "delta", conversationId: id, text: parts.slice(i, i + 2).join(""), channel: "text" });
    await wait(id, 45);
  }
  emit(id, { kind: "assistant_text", messageId: uid(), text });
}

async function approve(id: string, toolUseId: string, tool: string, input: Record<string, unknown>, title: string) {
  if (allowedTools.get(id)?.has(tool)) return { ok: true as const };
  const approval: Approval = {
    id: uid(),
    conversationId: id,
    toolUseId,
    tool,
    input,
    title,
    status: "pending",
    createdAt: iso(),
  };
  approvals.set(approval.id, approval);
  emit(id, { kind: "approval_request", approval });
  setState(id, "waiting_approval");
  const d = await new Promise<{ decision: "allow" | "deny"; scope?: "once" | "conversation"; note?: string }>((resolve) =>
    waiters.set(approval.id, resolve),
  );
  waiters.delete(approval.id);
  approval.status = d.decision === "allow" ? "allowed" : "denied";
  emit(id, {
    kind: "approval_resolved",
    approvalId: approval.id,
    decision: d.decision === "allow" ? "allowed" : "denied",
    scope: d.scope,
    note: d.note,
  });
  setState(id, "running");
  if (d.decision === "allow" && d.scope === "conversation") {
    if (!allowedTools.has(id)) allowedTools.set(id, new Set());
    allowedTools.get(id)!.add(tool);
  }
  if (runs.get(id)?.aborted) throw new Aborted();
  return d.decision === "allow" ? { ok: true as const } : { ok: false as const, note: d.note };
}

const FINAL = `The timeout is now **30 seconds**, and I added a back-off constant for retries. With a 250 ms base, the wait before attempt $n$ is $t_n = 250 \\cdot 2^{n}$ ms.

$$
\\sum_{n=0}^{2} 250 \\cdot 2^{n} = 250 + 500 + 1000 = 1750\\ \\text{ms}
$$

> A worst-case run now spends 30 s per attempt plus the back-off, so budget about 91.75 s.

### Checklist

- [x] Raise \`TIMEOUT_MS\`
- [x] Add \`BACKOFF_MS\`
- [ ] Update the runbook
- [ ] Watch the next deploy

\`\`\`mermaid
flowchart LR
  A[Request] --> B{Timeout?}
  B -- no --> C[Response]
  B -- yes --> D[Back off]
  D --> E{Retries left?}
  E -- yes --> A
  E -- no --> F[Fail]
\`\`\`

## What changed

- \`TIMEOUT_MS\` went from \`5000\` to \`30_000\`.
- New \`BACKOFF_MS\` of 250 ms, used between retries.
- Nothing else reads the old value. The explorer checked.

\`\`\`ts
import { TIMEOUT_MS, RETRIES, BACKOFF_MS } from "./config";

export async function fetchWithRetry(url: string): Promise<Response> {
  for (let attempt = 0; attempt < RETRIES; attempt++) {
    try {
      return await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch (err) {
      await Bun.sleep(BACKOFF_MS * 2 ** attempt);
    }
  }
  throw new Error("out of retries");
}
\`\`\`

A longer one, to try line numbers and wrapping:

\`\`\`python
import asyncio
import random

async def fetch_with_retry(session, url, retries=3, base=0.25, timeout=30):
    """Fetch url, backing off exponentially with a little jitter."""
    last = None
    for attempt in range(retries):
        try:
            async with session.get(url, timeout=timeout) as resp:
                resp.raise_for_status()
                return await resp.text()
        except (asyncio.TimeoutError, OSError) as err:
            last = err
            delay = base * 2**attempt + random.uniform(0, 0.1)
            await asyncio.sleep(delay)
    raise RuntimeError(f"out of retries for {url}") from last
\`\`\`

To check it, run this:

\`\`\`bash
bun test src/config.test.ts && echo "ok"
\`\`\`

| Setting | Before | After |
|---|---|---|
| Timeout | 5 s | 30 s |
| Retries | 3 | 3 |
| Back-off | none | 250 ms, doubling |

Raw HTML is escaped, never rendered: <script>alert("x")</script> and <img src=x onerror=alert(1)>. See [the docs](https://bun.sh/docs) for more.`;

async function runTurn(id: string, text: string, attachmentIds: string[] = []) {
  const c = convs.get(id)!;
  const run = { aborted: false };
  runs.set(id, run);
  setState(id, "running");
  const attachments = attachmentIds.map((a) => uploadsMem.get(a)?.att).filter((a): a is Attachment => !!a);
  emit(id, { kind: "user_message", text, account: c.account, model: c.model, attachments: attachments.length ? attachments : undefined });
  if (c.title === "New conversation") {
    c.title = text.replace(/\s+/g, " ").slice(0, 48);
    touch(c);
  }
  const t0 = Date.now();
  try {
    if (text.includes("/reset")) setAccount({ account: "personal", status: "allowed", windows: { ...accounts[0]!.windows, five_hour: { utilization: 0.22, resetsAt: inFiveHours, status: "allowed" } } });
    if (text.includes("/warn"))
      setAccount({
        account: "personal",
        status: "allowed_warning",
        windows: { ...accounts[0]!.windows, five_hour: { utilization: 0.91, resetsAt: inFiveHours, status: "allowed_warning" } },
      });
    if (text.includes("/quota"))
      setAccount({
        account: "personal",
        status: "rejected",
        rateLimitType: "five_hour",
        resetsAt: inFiveHours,
        windows: { ...accounts[0]!.windows, five_hour: { utilization: 1, resetsAt: inFiveHours, status: "rejected" } },
      });
    const acct = accounts.find((a) => a.account === c.account)!;
    if (acct.status === "rejected") {
      await wait(id, 400);
      emit(id, { kind: "turn_result", ok: false, subtype: "error_rate_limit", costUsd: 0, durationMs: 400, numTurns: 0, errors: [`${acct.label} quota reached.`] });
      return;
    }
    if (text.includes("/error")) {
      await wait(id, 300);
      emit(id, { kind: "notice", level: "error", text: "The agent process exited unexpectedly. The next message starts it again." });
      emit(id, { kind: "turn_result", ok: false, subtype: "error_during_execution", costUsd: 0, durationMs: 300, numTurns: 0 });
      return;
    }

    emit(id, { kind: "notice", level: "info", text: "Started a new agent session on this account." });
    await streamThinking(id, "The user wants the timeout raised. Before editing I should look at how it is used, so a quick disk check and a search for TIMEOUT_MS come first. The Edit will need approval.");
    await streamText(id, "I'll check the disk usage on the server first, then see where the config is read.");

    const bash = { command: "df -h /var/home && du -sh ~/claude-bot/workspace/* | sort -h", description: "Check disk usage" };
    emit(id, { kind: "tool_use", toolUseId: "t1", name: "Bash", input: bash });
    const r1 = await approve(id, "t1", "Bash", bash, bash.command);
    if (r1.ok) {
      await wait(id, 900);
      emit(id, {
        kind: "tool_result",
        toolUseId: "t1",
        isError: false,
        content:
          "Filesystem      Size  Used Avail Use% Mounted on\n/dev/nvme0n1p3  931G  412G  519G  45% /var/home\n4.0K\t/var/home/ifkash/claude-bot/workspace/CLAUDE.md\n212M\t/var/home/ifkash/claude-bot/workspace/src",
        truncated: false,
      });
    } else {
      emit(id, {
        kind: "tool_result",
        toolUseId: "t1",
        isError: true,
        content: `The user denied this tool use.${r1.note ? ` Reason: ${r1.note}` : ""}`,
        truncated: false,
      });
    }

    await streamText(id, r1.ok ? "Disk is fine. Now I'll have the explorer find where the config is loaded." : "Understood, I'll skip the command. I'll have the explorer find where the config is loaded instead.");

    emit(id, {
      kind: "tool_use",
      toolUseId: "t2",
      name: "Task",
      input: { description: "Find where the config is loaded", subagent_type: "explorer", prompt: "Find where the timeout setting is read." },
    });
    await wait(id, 500);
    emit(id, { kind: "tool_use", toolUseId: "t2a", name: "Grep", input: { pattern: "TIMEOUT_MS", path: "src" }, parentToolUseId: "t2" });
    await wait(id, 500);
    emit(id, { kind: "tool_result", toolUseId: "t2a", isError: false, content: "src/config.ts:12:export const TIMEOUT_MS = 5000;\nsrc/net.ts:4:import { TIMEOUT_MS } from \"./config\";", truncated: false });
    emit(id, { kind: "tool_use", toolUseId: "t2b", name: "Read", input: { file_path: "src/config.ts" }, parentToolUseId: "t2" });
    await wait(id, 400);
    emit(id, { kind: "tool_result", toolUseId: "t2b", isError: false, content: "10\n11\n12  export const TIMEOUT_MS = 5000;\n13  export const RETRIES = 3;", truncated: false });
    emit(id, { kind: "assistant_text", messageId: uid(), text: "The timeout lives in `src/config.ts`, line 12. Only `src/net.ts` imports it.", parentToolUseId: "t2" });
    await wait(id, 300);
    emit(id, { kind: "tool_result", toolUseId: "t2", isError: false, content: "The timeout lives in src/config.ts, line 12. Only src/net.ts imports it.", truncated: false });

    await streamText(id, "Five seconds is too short for the slow link. I'll raise it to thirty.");

    const edit = {
      file_path: "/var/home/ifkash/claude-bot/workspace/src/config.ts",
      old_string: "export const TIMEOUT_MS = 5000;\nexport const RETRIES = 3;",
      new_string: "export const TIMEOUT_MS = 30_000;\nexport const RETRIES = 3;\nexport const BACKOFF_MS = 250;",
    };
    emit(id, { kind: "tool_use", toolUseId: "t3", name: "Edit", input: edit });
    const r3 = await approve(id, "t3", "Edit", edit, edit.file_path);
    if (r3.ok) {
      await wait(id, 600);
      await streamThinking(id, "The edit went through. A short summary with the numbers, a diagram of the retry flow, and a checklist of follow-ups will be clearest.");
      emit(id, { kind: "tool_result", toolUseId: "t3", isError: false, content: `The file ${edit.file_path} has been updated.`, truncated: false });
      await streamText(id, FINAL);
    } else {
      emit(id, { kind: "tool_result", toolUseId: "t3", isError: true, content: `The user denied this tool use.${r3.note ? ` Reason: ${r3.note}` : ""}`, truncated: false });
      await streamText(id, "No problem. I left the file as it was.");
    }
    const cost = 0.0412;
    c.costUsd += cost;
    emit(id, { kind: "turn_result", ok: true, subtype: "success", costUsd: cost, durationMs: Date.now() - t0, numTurns: 4 });
  } catch (e) {
    if (!(e instanceof Aborted)) throw e;
    emit(id, { kind: "notice", level: "info", text: "Stopped." });
    emit(id, { kind: "turn_result", ok: false, subtype: "interrupted", costUsd: 0.004, durationMs: Date.now() - t0, numTurns: 1 });
  } finally {
    toSubs(id, { type: "delta", conversationId: id, text: "" });
    runs.delete(id);
    setState(id, "idle");
  }
}

// --------------------------------------------------------------- websocket

function onMessage(ws: ServerWebSocket<unknown>, raw: string) {
  let m: ClientMessage;
  try {
    m = JSON.parse(raw) as ClientMessage;
  } catch {
    return;
  }
  switch (m.type) {
    case "ping":
      sendTo(ws, { type: "pong", t: m.t });
      break;
    case "subscribe": {
      if (!convs.has(m.conversationId)) return sendTo(ws, { type: "error", message: "No such conversation", conversationId: m.conversationId });
      sendTo(ws, { type: "conversation", conversation: { ...convs.get(m.conversationId)! } });
      if (!subs.has(m.conversationId)) subs.set(m.conversationId, new Set());
      subs.get(m.conversationId)!.add(ws);
      const log = logs.get(m.conversationId)!;
      for (const e of log) if (e.seq > m.lastSeq) sendTo(ws, { type: "event", conversationId: m.conversationId, seq: e.seq, at: e.at, event: e.event });
      sendTo(ws, { type: "replay_done", conversationId: m.conversationId, lastSeq: log.length });
      break;
    }
    case "unsubscribe":
      subs.get(m.conversationId)?.delete(ws);
      break;
    case "send":
      if (!convs.has(m.conversationId)) return;
      if (convs.get(m.conversationId)!.state !== "idle") return sendTo(ws, { type: "error", message: "A turn is already running.", conversationId: m.conversationId });
      void runTurn(m.conversationId, m.text, m.attachments).catch((e) => console.error(e));
      break;
    case "interrupt": {
      const run = runs.get(m.conversationId);
      if (run) run.aborted = true;
      for (const a of approvals.values())
        if (a.conversationId === m.conversationId && a.status === "pending") waiters.get(a.id)?.({ decision: "deny", note: "Stopped" });
      break;
    }
    case "approve":
      waiters.get(m.approvalId)?.({ decision: m.decision, scope: m.scope, note: m.note });
      break;
    case "set_model": {
      const c = convs.get(m.conversationId);
      if (!c) return;
      c.model = m.model;
      emit(m.conversationId, { kind: "model_changed", model: m.model });
      break;
    }
    case "set_effort": {
      const c = convs.get(m.conversationId);
      if (!c) return;
      c.effort = m.effort;
      emit(m.conversationId, { kind: "effort_changed", effort: m.effort });
      break;
    }
    case "set_thinking_display": {
      const c = convs.get(m.conversationId);
      if (!c) return;
      c.thinkingDisplay = m.display;
      emit(m.conversationId, { kind: "thinking_display_changed", display: m.display });
      break;
    }
    case "set_permission_mode": {
      const c = convs.get(m.conversationId);
      if (!c) return;
      c.permissionMode = m.mode;
      emit(m.conversationId, { kind: "permission_mode_changed", mode: m.mode });
      break;
    }
    case "refresh_context": {
      const c = convs.get(m.conversationId);
      if (!c) return;
      c.context = { ...(c.context ?? mockContext(20)), detail: m.detail, at: iso() };
      touch(c);
      break;
    }
    case "switch_account": {
      const c = convs.get(m.conversationId);
      if (!c || c.account === m.account) return;
      const from = c.account;
      c.account = m.account;
      emit(m.conversationId, { kind: "account_switched", from, to: m.account });
      break;
    }
  }
}

// -------------------------------------------------------------------- http

const json = (data: unknown, status = 200) => Response.json(data, { status });
const unauth = () => json({ error: "Not signed in" }, 401);
const authed = () => !signedOut;

async function body<T>(req: Request): Promise<T> {
  try {
    return (await req.json()) as T;
  } catch {
    return {} as T;
  }
}

const CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data: blob:; connect-src 'self'; worker-src 'self'; manifest-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; object-src 'none'";

async function htmlWithCsp(): Promise<Response> {
  const r = await fetch(`http://127.0.0.1:${PORT}/__html`);
  const headers = new Headers(r.headers);
  headers.set("Content-Security-Policy", CSP);
  headers.delete("content-length");
  headers.delete("content-encoding");
  return new Response(await r.text(), { status: r.status, headers });
}

const server = Bun.serve({
  port: PORT,
  development: false, // dev mode injects an inline HMR script that the CSP blocks
  routes: {
    // The HTML bundle route can't carry headers, so serve it at /__html and
    // re-send it from / and /enroll with the production CSP.
    "/__html": index,
    "/": htmlWithCsp,
    "/enroll": htmlWithCsp,
    "/api/session": () => json({ authenticated: !signedOut, enrollmentOpen: false }),
    "/api/auth/login/options": { POST: () => json({ challenge: "bW9jaw", rpId: "localhost", timeout: 60000, userVerification: "preferred" }) },
    "/api/auth/login/verify": { POST: () => ((signedOut = false), json({ ok: true })) },
    "/api/auth/register/options": { POST: () => json({}, 400) },
    "/api/auth/register/verify": { POST: () => json({}, 400) },
    "/api/auth/logout": { POST: () => ((signedOut = true), json({ ok: true })) },
    "/mock/in": () => ((signedOut = false), json({ ok: true })),
    "/api/conversations": {
      GET: (req) => {
        if (!authed()) return unauth();
        const all = new URL(req.url).searchParams.get("archived") === "1";
        return json([...convs.values()].filter((c) => c.kind === "chat" && (all || !c.archived)).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)));
      },
      POST: async (req) => {
        if (!authed()) return unauth();
        const b = await body<{ model?: string; account?: Account; effort?: EffortLevel; thinkingDisplay?: "summarized" | "omitted" }>(req);
        const c = newConv({ model: b.model ?? "sonnet", account: b.account ?? "personal", effort: b.effort ?? null, thinkingDisplay: b.thinkingDisplay ?? "summarized" });
        return json(c);
      },
    },
    "/api/conversations/:id": {
      PATCH: async (req) => {
        if (!authed()) return unauth();
        const c = convs.get(req.params.id);
        if (!c) return json({ error: "Not found" }, 404);
        const b = await body<{ title?: string; pinned?: boolean; archived?: boolean }>(req);
        if (typeof b.title === "string") c.title = b.title;
        if (typeof b.pinned === "boolean") c.pinned = b.pinned;
        if (typeof b.archived === "boolean") c.archived = b.archived;
        touch(c);
        return json(c);
      },
    },
    "/api/conversations/:id/events": (req) => {
      if (!authed()) return unauth();
      const url = new URL(req.url);
      const after = Number(url.searchParams.get("after") ?? 0);
      const limit = Number(url.searchParams.get("limit") ?? 500);
      return json((logs.get(req.params.id) ?? []).filter((e) => e.seq > after).slice(0, limit));
    },
    "/api/uploads": {
      POST: async (req) => {
        if (!authed()) return unauth();
        const form = await req.formData();
        const f = form.get("file");
        if (!(f instanceof File)) return json({ error: "No file" }, 400);
        if (f.size > 25 * 1024 * 1024) return json({ error: "File is over 25 MB" }, 413);
        await sleep(Math.min(1500, 300 + f.size / 2000)); // let the progress bar show
        const att: Attachment = {
          id: uid(),
          name: f.name,
          mime: f.type || "application/octet-stream",
          size: f.size,
          kind: f.type.startsWith("image/") ? "image" : "file",
          path: `/var/home/ifkash/claude-bot/workspace/uploads/${f.name}`,
        };
        uploadsMem.set(att.id, { att, bytes: new Uint8Array(await f.arrayBuffer()) });
        return json(att);
      },
    },
    "/api/uploads/:id": (req) => {
      if (!authed()) return unauth();
      const u = uploadsMem.get(req.params.id);
      if (!u) return json({ error: "Not found" }, 404);
      return new Response(new Blob([u.bytes as BlobPart]), { headers: { "content-type": u.att.mime } });
    },
    "/api/files": (req) => {
      if (!authed()) return unauth();
      const q = (new URL(req.url).searchParams.get("q") ?? "").toLowerCase().replace(/^~?\/?/, "");
      const out: FileSuggestion[] = [
        ...DIRS.map((d) => ({ path: d.replace("~", "/var/home/ifkash"), display: d, isDir: true })),
        ...FILES.map((d) => ({ path: d.replace("~", "/var/home/ifkash"), display: d, isDir: false })),
      ].filter((f) => f.display.toLowerCase().includes(q));
      return json(out.slice(0, 50));
    },
    "/api/commands": () => (authed() ? json(COMMANDS) : unauth()),
    "/api/bots": () => (authed() ? json(bots) : unauth()),
    "/api/bots/:id/runs": (req) => json([...convs.values()].filter((c) => c.botId === req.params.id && c.kind === "run")),
    "/api/bots/:id/memory": () =>
      json({ bot: "# Homelab watcher: memory\n\n- bazzite /var fills up from Podman images; prune monthly.\n- The user prefers a report only when action is needed.", shared: "# Shared memory\n\n- The user is ifkash. Home server: bazzite." }),
    "/api/approvals": () => (authed() ? json([...approvals.values()].filter((a) => a.status === "pending")) : unauth()),
    "/api/accounts": () => (authed() ? json(accounts) : unauth()),
    "/api/models": (req) => (authed() ? json(modelsFor(new URL(req.url).searchParams.get("account") === "work" ? "work" : "personal")) : unauth()),
    "/api/push/key": () => (authed() ? json({ publicKey: process.env.MOCK_VAPID_PUBLIC_KEY ?? null }) : unauth()),
    "/api/push/subscribe": { POST: () => json({ ok: true }) },
    "/api/push/unsubscribe": { POST: () => json({ ok: true }) },
    "/healthz": () => json({ ok: true, db: true, liveQueries: 0, maxLiveQueries: 4, accounts: { personal: { loggedIn: true }, work: { loggedIn: true } }, version: "mock" }),
  },
  async fetch(req, srv) {
    const url = new URL(req.url);
    if (url.pathname === "/ws") {
      if (!authed()) return new Response("Unauthorized", { status: 401 });
      return srv.upgrade(req) ? undefined : new Response("Upgrade failed", { status: 400 });
    }
    // Fixed-URL static files: /manifest.webmanifest, /sw.js, /icons/*.
    const rel = decodeURIComponent(url.pathname).replace(/^\/+/, "");
    if (rel && !rel.includes("..")) {
      const f = Bun.file(join(PUBLIC, rel));
      if (await f.exists()) {
        const headers: Record<string, string> = {};
        if (rel === "sw.js") headers["Service-Worker-Allowed"] = "/";
        return new Response(f, { headers });
      }
    }
    return new Response("Not found", { status: 404 });
  },
  websocket: {
    open(ws) {
      sockets.add(ws);
      sendTo(ws, { type: "ready", serverTime: iso() });
      sendTo(ws, { type: "accounts", accounts });
      sendTo(ws, { type: "bots", bots });
    },
    message(ws, raw) {
      onMessage(ws, String(raw));
    },
    close(ws) {
      sockets.delete(ws);
      for (const s of subs.values()) s.delete(ws);
    },
  },
});

console.log(`Mock server on http://localhost:${server.port}`);
