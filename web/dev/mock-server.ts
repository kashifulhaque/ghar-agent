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

import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ServerWebSocket } from "bun";
import type {
  Account,
  AccountState,
  Approval,
  Attachment,
  ComputerState,
  BotInput,
  BotSummary,
  Connector,
  ConnectorId,
  ConnectorsState,
  McpServer,
  McpServerInput,
  OAuthProvider,
  OAuthProviderInfo,
  ContextUsage,
  ClientMessage,
  CommandOption,
  Conversation,
  FolderListing,
  EffortLevel,
  FileSuggestion,
  ModelOption,
  ServerMessage,
  StoredEvent,
  UiEvent,
} from "../../src/shared/protocol.ts";
import { BrowseError, Browser, fileResponse } from "../../src/browse.ts";
import { Marketplace, RegistryClient } from "../../src/mcp/registry.ts";
import { TerminalManager } from "../../src/terminal/manager.ts";
import { terminalHandlers, terminalSocketId } from "../../src/terminal/socket.ts";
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

// A fake folder tree for the working-folder picker. Keys are folders; values are their subfolders.
const HOME = "/var/home/ifkash";
const WORKSPACE = `${HOME}/claude-bot/workspace`;
const TREE: Record<string, string[]> = {
  [HOME]: ["Documents", "Downloads", "projects", ".cache", ".config", ".local"],
  [`${HOME}/Documents`]: ["manuals", "taxes"],
  [`${HOME}/Downloads`]: [],
  [`${HOME}/projects`]: ["app", "blog", "homelab", "notes", "scratch", "a-folder-with-a-rather-long-name-for-wrapping"],
  [`${HOME}/projects/app`]: ["public", "src", "tests"],
  [`${HOME}/projects/app/src`]: ["components", "lib"],
  [`${HOME}/projects/homelab`]: ["compose", "scripts"],
  [`${HOME}/.config`]: ["fish", "git"],
  [WORKSPACE]: ["bots", "notes", "uploads"],
};
const recentFolders: string[] = [`${HOME}/projects/app`, `${HOME}/projects/homelab`];

function folderError(path: string): string | null {
  if (!path.startsWith("/")) return "Choose an absolute folder path.";
  if (path.startsWith(`${HOME}/claude-bot/data`)) return "That folder holds the server's data. Choose another folder.";
  if (path.startsWith(`${HOME}/claude-bot`) && !path.startsWith(WORKSPACE)) return "That folder holds the server's code. Choose another folder.";
  if (!path.startsWith(`${HOME}/`) && path !== HOME) return "Choose a folder in your home folder or the workspace.";
  const parentPath = path.slice(0, path.lastIndexOf("/"));
  if (!(path in TREE) && !TREE[parentPath]?.includes(path.slice(path.lastIndexOf("/") + 1))) return `The folder ${path} doesn't exist.`;
  return null;
}

function listFolders(path: string): FolderListing {
  const kids = (TREE[path] ?? []).map((name) => ({ name, path: `${path}/${name}`, hidden: name.startsWith(".") }));
  const parent = path.slice(0, path.lastIndexOf("/")) || "/";
  return {
    path,
    name: path.slice(path.lastIndexOf("/") + 1),
    parent: parent === HOME || parent.startsWith(`${HOME}/`) ? (parent === `${HOME}/claude-bot` ? null : parent) : null,
    entries: [...kids.filter((k) => !k.hidden), ...kids.filter((k) => k.hidden)],
    truncated: false,
    shortcuts: [
      { label: "Home", path: HOME },
      { label: "Workspace", path: WORKSPACE },
    ],
    recents: recentFolders.filter((r) => !folderError(r)),
  };
}

function rememberFolder(path: string) {
  const i = recentFolders.indexOf(path);
  if (i >= 0) recentFolders.splice(i, 1);
  recentFolders.unshift(path);
  recentFolders.splice(8);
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
    cwd: WORKSPACE,
    mcpServers: null,
    connectors: null,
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
  emit(run.id, { kind: "tool_use", toolUseId: "g1", name: "mcp__gmail__send_message", input: { to: "me@example.com", subject: "Disk report", body: "/var is 92% full." } });
  emit(run.id, { kind: "tool_result", toolUseId: "g1", isError: false, content: "Sent message 18c2.", truncated: false });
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
    avatar: "homelab-3",
    instructions: "You look after bazzite. Watch disk space, containers, and failed services. Fix small things; ask before anything risky.",
    account: "personal",
    model: "sonnet",
    effort: null,
    permissionMode: "auto",
    cwd: WORKSPACE,
    shareMemory: true,
    connectors: ["github"],
    mcpServers: [],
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

function seedExtraBot(name: string, avatar: string, instructions: string, account: "personal" | "work") {
  const thread = newConv({ title: name, kind: "bot", permissionMode: "auto", ...(name === "Plant minder" && { cwd: `${HOME}/projects/homelab` }) });
  const id = uid();
  thread.botId = id;
  bots.push({
    id, name, avatar, instructions, account, model: "sonnet", effort: null, permissionMode: "auto", cwd: thread.cwd, shareMemory: false, connectors: [], mcpServers: [],
    paused: false, threadId: thread.id, folder: `/var/home/ifkash/claude-bot/workspace/bots/${id.slice(0, 6)}`, createdAt: iso(-3 * 86400_000), updatedAt: iso(-86400_000),
    routines: [], reports: [], activeRuns: 0, state: "idle",
  });
}

// -------------------------------------------------------------------- seed

seedBot();
seedExtraBot("Inbox sorter", "inbox-7", "Triage my inbox each morning and draft replies.", "work");
seedExtraBot("Reading list", "reading-12", "Keep my reading list tidy and summarize new saves.", "personal");
seedExtraBot("Plant minder", "plant-5", "Remind me to water the plants.", "personal");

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
  {
    const c = newConv({ title: "Check the router page", updatedAt: iso(-1800_000), context: mockContext(31) });
    const t1 = Date.now() - 1800_000;
    // A 1x1 PNG stands in for a screenshot. The shape (an `images` array on the result) is what the UI assumes.
    const shot = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAHnOcQAAAAABJRU5ErkJggg==";
    const ev: UiEvent[] = [
      { kind: "user_message", text: "Open the router admin page in the computer and tell me the uptime.", account: "personal", model: "sonnet" },
      { kind: "tool_use", toolUseId: "c1", name: "mcp__computer__power", input: { on: true } },
      { kind: "tool_result", toolUseId: "c1", isError: false, content: "The computer is on.", truncated: false },
      { kind: "tool_use", toolUseId: "c2", name: "mcp__computer__computer", input: { action: "screenshot" } },
      { kind: "tool_result", toolUseId: "c2", isError: false, content: "Screenshot taken.", truncated: false, images: [{ mediaType: "image/png", data: shot }] } as never,
      { kind: "tool_use", toolUseId: "c3", name: "mcp__computer__computer", input: { action: "left_click", coordinate: [640, 52] } },
      { kind: "tool_result", toolUseId: "c3", isError: false, content: "Clicked.", truncated: false },
      { kind: "tool_use", toolUseId: "c4", name: "mcp__computer__computer", input: { action: "type", text: "192.168.1.1\n" } },
      { kind: "tool_result", toolUseId: "c4", isError: false, content: "Typed.", truncated: false },
      { kind: "tool_use", toolUseId: "c5", name: "mcp__computer__shell", input: { command: "uptime -p" } },
      { kind: "tool_result", toolUseId: "c5", isError: false, content: "exit 0\nup 3 days, 4 hours", truncated: false },
      { kind: "assistant_text", messageId: "mc1", text: "The router has been up for **3 days, 4 hours**." },
      { kind: "turn_result", ok: true, subtype: "success", costUsd: 0.031, durationMs: 21000, numTurns: 4 },
    ];
    ev.forEach((e, i) => logs.get(c.id)!.push({ seq: i + 1, at: new Date(t1 + i * 2000).toISOString(), event: e }));
    c.lastSeq = ev.length;
  }
  newConv({ title: "VPN rollout notes", updatedAt: iso(-86400_000 * 2), account: "work", model: "opus", cwd: `${HOME}/projects/homelab` });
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


// ------------------------------------------------------- connectors (mock)

type ToolDef = [string, string, "read" | "write" | "sensitive"];
const T = (list: ToolDef[]) => list.map(([name, description, risk]) => ({ name, description, risk }));
const connectors: Connector[] = [
  {
    id: "gmail", name: "Gmail", description: "Read, search, and draft email. Sending asks first.", provider: "google", configured: true,
    status: "connected", accountLabel: "ifkash@example.com", scopes: ["gmail.modify"], enabledInChats: true, confirmSensitive: true, error: null, connectedAt: iso(-3 * 86400_000),
    tools: T([
      ["search_messages", "Search messages with Gmail query syntax.", "read"],
      ["read_message", "Read one message.", "read"],
      ["create_draft", "Save a draft.", "write"],
      ["label_message", "Add or remove labels.", "write"],
      ["send_message", "Send an email.", "sensitive"],
      ["trash_message", "Move a message to Trash.", "sensitive"],
    ]),
  },
  {
    id: "gcalendar", name: "Google Calendar", description: "See your schedule and create events.", provider: "google", configured: true,
    status: "error", accountLabel: "ifkash@example.com", scopes: ["calendar"], enabledInChats: true, confirmSensitive: true, error: "Google rejected the refresh token. Reconnect to continue.", connectedAt: iso(-9 * 86400_000),
    tools: T([
      ["list_events", "List events in a date range.", "read"],
      ["create_event", "Create an event.", "write"],
      ["delete_event", "Delete an event.", "sensitive"],
    ]),
  },
  {
    id: "gdrive", name: "Google Drive", description: "Find and read files in Drive.", provider: "google", configured: true,
    status: "disconnected", accountLabel: null, scopes: [], enabledInChats: false, confirmSensitive: true, error: null, connectedAt: null,
    tools: T([
      ["search_files", "Search files by name or content.", "read"],
      ["read_file", "Read a file's text.", "read"],
      ["share_file", "Share a file with someone.", "sensitive"],
    ]),
  },
  {
    id: "github", name: "GitHub", description: "Browse repositories, issues, and pull requests.", provider: "github", configured: false,
    status: "disconnected", accountLabel: null, scopes: [], enabledInChats: false, confirmSensitive: true, error: null, connectedAt: null,
    tools: T([
      ["search_issues", "Search issues and pull requests.", "read"],
      ["get_file", "Read a file from a repository.", "read"],
      ["create_issue", "Open an issue.", "write"],
      ["comment", "Comment on an issue or pull request.", "write"],
      ["merge_pull_request", "Merge a pull request.", "sensitive"],
    ]),
  },
];
const providerSaved: Record<OAuthProvider, { source: "env" | "ui" | null; clientId: string | null }> = {
  google: { source: "env", clientId: "1234-mock.apps.googleusercontent.com" },
  github: { source: null, clientId: null },
};
const PROVIDER_LABEL: Record<OAuthProvider, string> = { google: "Google", github: "GitHub" };
function providers(): OAuthProviderInfo[] {
  return (["google", "github"] as OAuthProvider[]).map((p) => ({
    provider: p,
    label: PROVIDER_LABEL[p],
    configured: providerSaved[p].source !== null,
    source: providerSaved[p].source,
    clientId: providerSaved[p].clientId,
    redirectUri: `http://localhost:${PORT}/api/connectors/oauth/callback`,
    setupUrl: p === "google" ? "https://console.cloud.google.com/apis/credentials" : "https://github.com/settings/developers",
  }));
}
function connectorsState(): ConnectorsState {
  for (const c of connectors) c.configured = providerSaved[c.provider].source !== null;
  return { connectors, providers: providers() };
}
function pushConnectors() {
  broadcast({ type: "connectors", state: connectorsState() });
}
const pendingOAuth = new Map<string, ConnectorId>();

// ------------------------------------------------------- MCP servers (mock)

const mcpList: McpServer[] = [
  {
    id: "mcp-notes", name: "notes", label: "Notes", transport: "http", url: "https://notes.example.com/mcp", command: null, args: [],
    auth: "headers", headerNames: ["Authorization"], envNames: [], enabledInChats: true, enabled: true, status: "ok", error: null,
    tools: [
      { name: "search_notes", description: "Search notes by text.", autoApprove: true },
      { name: "create_note", description: "Create a note with a title and a body.", autoApprove: false },
      { name: "delete_note", description: "Delete a note by ID.", autoApprove: false },
    ],
    checkedAt: iso(), createdAt: iso(),
  },
  {
    id: "mcp-linear", name: "linear", label: "Issue tracker", transport: "http", url: "https://mcp.tracker.example.com/mcp", command: null, args: [],
    auth: "oauth", headerNames: [], envNames: [], enabledInChats: true, enabled: true, status: "needs_auth", error: "Sign in is needed. Select Connect.",
    tools: [], checkedAt: iso(), createdAt: iso(),
  },
  {
    id: "mcp-fs", name: "files", label: "Local files", transport: "stdio", url: null, command: "npx", args: ["-y", "@example/files-mcp", "/home/kashif/notes"],
    auth: "none", headerNames: [], envNames: ["API_KEY"], enabledInChats: false, enabled: true, status: "error", error: "spawn npx ENOENT",
    tools: [], checkedAt: iso(), createdAt: iso(),
  },
];
// The marketplace mock serves the curated catalog only. The registry client answers with nothing and never touches the network.
const mockMarketplace = new Marketplace({
  registry: new RegistryClient({ fetch: (async () => Response.json({ servers: [], metadata: {} })) as unknown as typeof fetch }),
  runners: () => ({ npx: true, bunx: true, uvx: true }),
});
const mcpPending = new Map<string, string>();
function pushMcp() {
  broadcast({ type: "mcp_servers", servers: mcpList });
}
function mcpSlug(label: string) {
  return label.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "") || "server";
}
function applyMcp(s: McpServer, b: Partial<McpServerInput>) {
  if (b.label !== undefined) s.label = b.label;
  if (b.name) s.name = b.name;
  if (b.transport) s.transport = b.transport;
  if (b.url !== undefined) s.url = b.url || null;
  if (b.command !== undefined) s.command = b.command || null;
  if (b.args) s.args = b.args;
  if (b.auth) s.auth = b.auth;
  if (s.transport === "stdio") Object.assign(s, { url: null, auth: "none", headerNames: [] });
  else Object.assign(s, { command: null, args: [], envNames: [] });
  for (const [key, names] of [["headers", "headerNames"], ["env", "envNames"]] as const) {
    for (const [k, v] of Object.entries(b[key] ?? {})) {
      const list = s[names].filter((n) => n !== k);
      s[names] = v === null ? list : [...list, k];
    }
  }
  if (b.enabledInChats !== undefined) s.enabledInChats = b.enabledInChats;
  if (b.enabled !== undefined) s.enabled = b.enabled;
}
function mcpCheck(s: McpServer) {
  s.checkedAt = iso();
  if (s.auth === "oauth" && !s.tools.length && s.status !== "ok") {
    Object.assign(s, { status: "needs_auth", error: "Sign in is needed. Select Connect." });
  } else if (s.transport === "stdio" && s.command === "npx") {
    Object.assign(s, { status: "error", error: "spawn npx ENOENT" });
  } else {
    s.status = "ok";
    s.error = null;
    if (!s.tools.length) s.tools = [{ name: "echo", description: "Echo the text back.", autoApprove: false }];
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

// Terminal (mock): real shells on this machine, through the same manager the server uses.
// A bare bash keeps it quick and free of your shell setup. Set MOCK_TERMINAL=0 to turn it off.
const terminals = new TerminalManager({
  homeDir: process.env.HOME ?? "/",
  enabled: process.env.MOCK_TERMINAL !== "0",
  shell: "/bin/bash",
  shellArgs: ["--noprofile", "--norc", "-i"],
  env: { ...process.env, PS1: "\\w $ " },
  onChange: (list) => broadcast({ type: "terminals", terminals: list }),
});
terminals.start();
const termSockets = terminalHandlers<{ term?: { id: string } }>(terminals);
const termOff = () => json({ error: "The terminal is turned off." }, 404);

// Computer (mock): power states move on timers, and the VNC socket is a tiny RFB server that
// paints a fake desktop, so the noVNC view works with no VM. MOCK_COMPUTER=0 turns it off.
const computer: ComputerState = {
  enabled: process.env.MOCK_COMPUTER !== "0",
  power: "off",
  hasSavedState: true,
  memoryMiB: 5120,
  cpus: 4,
  width: 1280,
  height: 800,
  suspendedServices: [],
  suspendUnits: ["llama-router.service", "d1.service"],
  viewers: 0,
  startedAt: null,
  lastActiveAt: null,
  autoOffAt: null,
  error: null,
};
const setComputer = (patch: Partial<ComputerState>) => {
  Object.assign(computer, patch);
  broadcast({ type: "computer", state: { ...computer } });
};
function computerPower(on: boolean): ComputerState {
  if (on && computer.power === "off") {
    setComputer({ power: "starting", suspendedServices: ["llama-router.service", "d1.service"], error: null });
    setTimeout(() => setComputer({ power: "on", startedAt: iso(), lastActiveAt: iso(), autoOffAt: iso(60 * 60_000) }), 2000);
  } else if (!on && computer.power === "on") {
    setComputer({ power: "saving", autoOffAt: null });
    setTimeout(() => setComputer({ power: "off", hasSavedState: true, suspendedServices: [], startedAt: null, viewers: 0 }), 2000);
  }
  return { ...computer };
}

interface Vnc {
  stage: number;
  buf: Buffer;
  wantUpdate: boolean;
  timer?: ReturnType<typeof setInterval>;
}
const vncSockets = new Set<ServerWebSocket<unknown>>();
function paintDesktop(w: number, h: number): Buffer {
  const px = Buffer.alloc(w * h * 4);
  const put = (x: number, y: number, r: number, g: number, b: number) => {
    const o = (y * w + x) * 4;
    px[o] = r; // noVNC asks for R, G, B, X byte order in its own SetPixelFormat
    px[o + 1] = g;
    px[o + 2] = b;
  };
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) put(x, y, 28 + (x * 30) / w, 52 + (y * 40) / h, 92 + (x * 50) / w);
  const rect = (x0: number, y0: number, x1: number, y1: number, r: number, g: number, b: number) => {
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) put(x, y, r, g, b);
  };
  rect(0, h - 40, w, h, 36, 38, 44); // panel
  rect(8, h - 34, 120, h - 6, 70, 96, 160);
  rect(220, 120, 900, 620, 236, 236, 232); // window
  rect(220, 120, 900, 156, 60, 64, 72); // title bar
  rect(240, 180, 880, 200, 200, 204, 210);
  rect(240, 220, 700, 236, 214, 216, 220);
  rect(240, 250, 780, 266, 214, 216, 220);
  return px;
}
function vncRects(ws: ServerWebSocket<unknown>, rects: { x: number; y: number; w: number; h: number; px: Buffer }[]) {
  for (const r of rects) {
    const head = Buffer.alloc(16);
    head.writeUInt8(0, 0);
    head.writeUInt16BE(1, 2);
    head.writeUInt16BE(r.x, 4);
    head.writeUInt16BE(r.y, 6);
    head.writeUInt16BE(r.w, 8);
    head.writeUInt16BE(r.h, 10);
    head.writeInt32BE(0, 12); // raw
    ws.send(Buffer.concat([head, r.px]));
  }
}
function vncStep(ws: ServerWebSocket<unknown>, v: Vnc) {
  for (;;) {
    const b = v.buf;
    const eat = (n: number) => (v.buf = b.subarray(n));
    if (v.stage === 0) {
      if (b.length < 12) return;
      eat(12);
      ws.send(Buffer.from([1, 1])); // one security type: None
      v.stage = 1;
    } else if (v.stage === 1) {
      if (b.length < 1) return;
      eat(1);
      ws.send(Buffer.from([0, 0, 0, 0])); // SecurityResult OK
      v.stage = 2;
    } else if (v.stage === 2) {
      if (b.length < 1) return;
      eat(1);
      const name = Buffer.from("mock computer");
      const init = Buffer.alloc(24 + name.length);
      init.writeUInt16BE(computer.width, 0);
      init.writeUInt16BE(computer.height, 2);
      init.set([32, 24, 0, 1], 4); // bpp, depth, little-endian, true colour (noVNC overrides it)
      init.writeUInt16BE(255, 8);
      init.writeUInt16BE(255, 10);
      init.writeUInt16BE(255, 12);
      init.set([0, 8, 16], 14); // shifts
      init.writeUInt32BE(name.length, 20);
      init.set(name, 24);
      ws.send(init);
      v.stage = 3;
    } else {
      if (b.length < 1) return;
      const t = b[0]!;
      const need =
        t === 0 ? 20 : t === 2 ? (b.length < 4 ? 4 : 4 + 4 * b.readUInt16BE(2)) : t === 3 ? 10 : t === 4 ? 8 : t === 5 ? 6 : t === 6 ? (b.length < 8 ? 8 : 8 + b.readUInt32BE(4)) : 1;
      if (b.length < need) return;
      if (t === 3) {
        if (b[1] === 0) vncRects(ws, [{ x: 0, y: 0, w: computer.width, h: computer.height, px: desktop }]);
        else v.wantUpdate = true;
      }
      eat(need);
    }
  }
}
let desktop: Buffer = Buffer.alloc(0);
function vncOpen(ws: ServerWebSocket<unknown>) {
  desktop = desktop.length ? desktop : paintDesktop(computer.width, computer.height);
  const v: Vnc = { stage: 0, buf: Buffer.alloc(0), wantUpdate: false };
  (ws.data as { vnc: Vnc }).vnc = v;
  vncSockets.add(ws);
  setComputer({ viewers: vncSockets.size });
  ws.send(Buffer.from("RFB 003.008\n"));
  // A moving bar in the panel, so the view visibly lives.
  v.timer = setInterval(() => {
    if (!v.wantUpdate || v.stage < 3) return;
    v.wantUpdate = false;
    const w = 160;
    const h = 20;
    const px = Buffer.alloc(w * h * 4);
    const x = Math.floor((Date.now() / 40) % (w - 20));
    for (let i = 0; i < w * h; i++) {
      const on = i % w >= x && i % w < x + 20;
      px.set(on ? [210, 190, 120, 0] : [44, 46, 54, 0], i * 4);
    }
    vncRects(ws, [{ x: 1100, y: computer.height - 30, w, h, px }]);
  }, 100);
}
function vncMessage(ws: ServerWebSocket<unknown>, raw: string | Buffer) {
  const v = (ws.data as { vnc: Vnc }).vnc;
  v.buf = Buffer.concat([v.buf, Buffer.from(raw as Buffer)]);
  vncStep(ws, v);
}
function vncClose(ws: ServerWebSocket<unknown>) {
  clearInterval((ws.data as { vnc: Vnc }).vnc.timer);
  vncSockets.delete(ws);
  setComputer({ viewers: vncSockets.size });
}

// ---- files agent mock helpers ----
// The file browser runs the real Browser class over a temp folder that looks like a home folder,
// so path checks, uploads, and deletes behave as on the server.
const FILES_HOME = realpathSync(mkdtempSync(join(tmpdir(), "mock-files-")));
{
  const w = (rel: string, data: string | Uint8Array) => {
    mkdirSync(join(FILES_HOME, rel, ".."), { recursive: true });
    writeFileSync(join(FILES_HOME, rel), data);
  };
  const png = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAYAAADED76LAAAAFElEQVR4nGNgYGD4z0AEYBpVOHIUAgCm5QSBtu7mjgAAAABJRU5ErkJggg=="), (c) => c.charCodeAt(0));
  const pdf = "%PDF-1.1\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 120]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>endobj\n4 0 obj<</Length 44>>stream\nBT /F1 18 Tf 20 60 Td (Mock PDF) Tj ET\nendstream endobj\n5 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n";
  w("Documents/manuals/readme.md", "# Router manual\n\nReset the router by holding the **button** for ten seconds.\n\n```sh\nping 192.168.1.1\n```\n\n- Step one\n- Step two\n");
  w("Documents/manuals/diagram.png", png);
  w("Documents/manuals/guide.pdf", pdf);
  w("Documents/taxes/2025.txt", "Total: 1200\n");
  w("Downloads/archive.zip", Uint8Array.from([0x50, 0x4b, 3, 4, 0, 0, 0, 1, 2, 3]));
  w("Downloads/logo.svg", '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><circle cx="32" cy="32" r="28" fill="#a23b2a"/></svg>');
  w("projects/app/src/main.ts", 'import { serve } from "bun";\n\nexport const PORT = 8787;\n\nserve({ port: PORT, fetch: () => new Response("ok") });\n');
  w("projects/app/src/config.py", 'import os\n\nPORT = int(os.environ.get("PORT", "8787"))\n');
  w("projects/app/package.json", '{\n  "name": "app",\n  "scripts": { "dev": "bun run src/main.ts" }\n}\n');
  w("projects/app/big.log", "line of log output that repeats\n".repeat(45_000));
  w("projects/homelab/compose/stack.yml", "services:\n  web:\n    image: caddy:2\n    ports:\n      - 443:443\n");
  w("projects/a-folder-with-a-rather-long-name-for-wrapping/a-file-with-a-rather-long-name-that-should-be-cut-off.txt", "long\n");
  for (let i = 1; i <= 30; i++) w(`projects/scratch/note-${String(i).padStart(2, "0")}.txt`, `Note ${i}\n`);
  w(".config/fish/config.fish", "set -x EDITOR vim\n");
  w(".ssh/id_ed25519", "secret");
  w(".profile-hidden-note", "hidden file\n");
  w("claude-bot/workspace/notes/todo.md", "- [ ] Try the file browser\n");
  mkdirSync(join(FILES_HOME, "claude-bot", "data"), { recursive: true });
  mkdirSync(join(FILES_HOME, "claude-bot", "src"), { recursive: true });
}
const filesBrowser = new Browser({
  homeDir: FILES_HOME,
  repoDir: join(FILES_HOME, "claude-bot"),
  dataDir: join(FILES_HOME, "claude-bot", "data"),
  workspaceDir: join(FILES_HOME, "claude-bot", "workspace"),
});
/** Runs a Browser call and maps its errors to JSON responses. */
function filesCall(run: () => Response | Promise<Response>): Response | Promise<Response> {
  if (!authed()) return unauth();
  const fail = (err: unknown) => {
    if (err instanceof BrowseError) return json({ error: err.message }, err.status);
    throw err;
  };
  try {
    const out = run();
    return out instanceof Promise ? out.catch(fail) : out;
  } catch (err) {
    return fail(err);
  }
}

const server = Bun.serve({
  port: PORT,
  development: false, // dev mode injects an inline HMR script that the CSP blocks
  routes: {
    // ---- deletion/MCP agent mock routes ----
    "/api/conversations/:id": {
      PATCH: async (req) => {
        if (!authed()) return unauth();
        const c = convs.get(req.params.id);
        if (!c) return json({ error: "Not found" }, 404);
        const b = await body<{ title?: string; pinned?: boolean; archived?: boolean; cwd?: string; mcpServers?: string[] | null; connectors?: ConnectorId[] | null }>(req);
        if (b.mcpServers !== undefined || b.connectors !== undefined) {
          if (c.kind !== "chat") return json({ error: "A bot's tools come from the bot. Change them on the bot page." }, 400);
          if (c.state !== "idle") return json({ error: "Stop the current turn first." }, 400);
          if ((b.mcpServers ?? []).some((id) => !mcpList.some((m) => m.id === id))) return json({ error: "One of those MCP servers doesn't exist." }, 400);
          if (b.mcpServers !== undefined) c.mcpServers = b.mcpServers;
          if (b.connectors !== undefined) c.connectors = b.connectors;
          c.live = false;
        }
        if (typeof b.cwd === "string" && b.cwd !== c.cwd) {
          const err = folderError(b.cwd);
          if (err) return json({ error: err }, 400);
          if (c.state !== "idle") return json({ error: "Stop the running turn before you change the folder." }, 400);
          const from = c.cwd;
          c.cwd = b.cwd;
          rememberFolder(b.cwd);
          emit(c.id, { kind: "cwd_changed", from, to: b.cwd });
        }
        if (typeof b.title === "string") c.title = b.title;
        if (typeof b.pinned === "boolean") c.pinned = b.pinned;
        if (typeof b.archived === "boolean") c.archived = b.archived;
        touch(c);
        return json(c);
      },
      DELETE: (req) => {
        if (!authed()) return unauth();
        const c = convs.get(req.params.id);
        if (!c) return json({ error: "That conversation doesn't exist." }, 400);
        if (c.kind === "bot") return json({ error: "A bot's main thread can't be deleted. Reset the thread, or delete the bot." }, 400);
        convs.delete(c.id);
        logs.delete(c.id);
        broadcast({ type: "conversation_deleted", conversationId: c.id });
        return json({ ok: true });
      },
    },
    // ---- files agent mock routes ----
    "/api/browse": {
      GET: (req) => filesCall(() => json(filesBrowser.list(new URL(req.url).searchParams.get("path") || FILES_HOME))),
      DELETE: (req) =>
        filesCall(() => {
          const q = new URL(req.url).searchParams;
          filesBrowser.remove(q.get("path"), q.get("recursive") === "1");
          return json({ ok: true });
        }),
    },
    "/api/browse/file": (req) =>
      filesCall(() => {
        const q = new URL(req.url).searchParams;
        return fileResponse(filesBrowser.file(q.get("path")), q.get("download") === "1");
      }),
    "/api/browse/upload": {
      POST: (req) =>
        filesCall(async () => {
          const q = new URL(req.url).searchParams;
          const file = (await req.formData()).get("file");
          if (!(file instanceof File)) return json({ error: 'The form needs a "file" field.' }, 400);
          return json(await filesBrowser.upload(q.get("path"), file, q.get("overwrite") === "1"));
        }),
    },
    "/api/browse/mkdir": {
      POST: (req) => filesCall(async () => json(filesBrowser.mkdir((await body<{ path: string }>(req)).path), 201)),
    },
    "/api/browse/rename": {
      POST: (req) =>
        filesCall(async () => {
          const b = await body<{ path: string; name: string }>(req);
          return json(filesBrowser.rename(b.path, b.name));
        }),
    },
    // ---- marketplace agent mock routes ----
    "/api/mcp-marketplace": (req) => {
      const q = new URL(req.url).searchParams;
      return mockMarketplace.search({ q: q.get("q") ?? "", category: q.get("category") ?? undefined, cursor: q.get("cursor") }).then((r) => json(r));
    },
    // ---- homepage agent mock routes ----
    "/api/home": {
      GET: () => {
        if (!authed()) return unauth();
        type Home = import("../../src/shared/protocol.ts").HomeStats;
        // A believable two weeks: quiet weekends, one busy day, today partly done.
        const shape = [4, 9, 12, 7, 0, 2, 11, 15, 8, 6, 3, 0, 5, 7];
        const daily: Home["activity"]["daily"] = shape.map((turns, i) => {
          const d = new Date(Date.now() - (shape.length - 1 - i) * 86_400_000);
          return { date: d.toISOString().slice(0, 10), turns, costUsd: turns * 0.037 };
        });
        const sum = (list: typeof daily) => ({
          turns: list.reduce((n, d) => n + d.turns, 0),
          costUsd: list.reduce((n, d) => n + d.costUsd, 0),
          inputTokens: list.reduce((n, d) => n + d.turns * 41_000, 0),
          outputTokens: list.reduce((n, d) => n + d.turns * 3_200, 0),
        });
        const chats = [...convs.values()].filter((c) => c.kind === "chat");
        const botRoutines = bots.flatMap((b) => b.routines.map((r) => ({ b, r })));
        const stats: Home = {
          generatedAt: iso(),
          counts: {
            chats: { active: chats.filter((c) => !c.archived).length, archived: chats.filter((c) => c.archived).length },
            bots: { total: bots.length, paused: bots.filter((b) => b.paused).length },
            routines: { enabled: botRoutines.filter((x) => x.r.enabled).length, total: botRoutines.length },
            connectors: connectors.filter((c) => c.status === "connected").length,
            mcpServers: { total: mcpList.length, working: mcpList.filter((s) => s.enabled && s.status === "ok").length },
          },
          activity: { today: sum(daily.slice(-1)), last7Days: sum(daily.slice(-7)), last30Days: { ...sum(daily), turns: sum(daily).turns + 61, costUsd: sum(daily).costUsd + 2.4 }, daily },
          recentChats: chats
            .filter((c) => !c.archived)
            .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
            .slice(0, 5)
            .map((c) => ({ id: c.id, title: c.title, state: c.state, account: c.account, pinned: c.pinned, updatedAt: c.updatedAt })),
          recentReports: bots.flatMap((b) => b.reports.map((r) => ({ id: r.id, botId: b.id, botName: b.name, conversationId: r.conversationId, title: r.title, level: r.level, createdAt: r.createdAt }))).slice(0, 5),
          upcomingRoutines: botRoutines
            .filter((x) => x.r.enabled && x.r.nextRunAt && !x.b.paused)
            .sort((a, b) => a.r.nextRunAt!.localeCompare(b.r.nextRunAt!))
            .slice(0, 5)
            .map(({ b, r }) => ({ routineId: r.id, routineName: r.name, botId: b.id, botName: b.name, nextRunAt: r.nextRunAt! })),
          pendingApprovals: [...approvals.values()].filter((a) => a.status === "pending").length,
          runningTurns: chats.filter((c) => c.state === "running" || c.state === "waiting_approval").length,
          liveQueries: 1,
          maxLiveQueries: 4,
          accounts,
          server: {
            version: "0.1.0",
            uptimeSeconds: Math.round(process.uptime()) + 3 * 86_400 + 4 * 3600,
            workspaceDir: WORKSPACE,
            timeZone: "Asia/Kolkata",
            disk: { freeBytes: 412 * 1024 ** 3, totalBytes: 930 * 1024 ** 3 },
          },
        };
        return json(stats);
      },
    },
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
        const b = await body<{ model?: string; account?: Account; effort?: EffortLevel; thinkingDisplay?: "summarized" | "omitted"; cwd?: string }>(req);
        const last = [...convs.values()].filter((x) => x.kind === "chat").sort((x, y) => y.updatedAt.localeCompare(x.updatedAt))[0]?.cwd;
        const err = b.cwd ? folderError(b.cwd) : null;
        if (err) return json({ error: err }, 400);
        const c = newConv({ model: b.model ?? "sonnet", account: b.account ?? "personal", effort: b.effort ?? null, thinkingDisplay: b.thinkingDisplay ?? "summarized", cwd: b.cwd ?? last ?? WORKSPACE });
        rememberFolder(c.cwd);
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
    "/api/connectors": () => (authed() ? json(connectorsState()) : unauth()),
    "/api/connectors/providers/:provider": {
      PUT: async (req) => {
        if (!authed()) return unauth();
        const p = req.params.provider as OAuthProvider;
        if (!(p in providerSaved)) return json({ error: "Unknown provider" }, 404);
        if (providerSaved[p].source === "env") return json({ error: "Set on the server" }, 409);
        const b = await body<{ clientId?: string; clientSecret?: string }>(req);
        if (!b.clientId || !b.clientSecret) return json({ error: "Client ID and secret are required" }, 400);
        providerSaved[p] = { source: "ui", clientId: b.clientId };
        const st = connectorsState();
        pushConnectors();
        return json(st);
      },
      DELETE: (req) => {
        if (!authed()) return unauth();
        const p = req.params.provider as OAuthProvider;
        if (!(p in providerSaved)) return json({ error: "Unknown provider" }, 404);
        if (providerSaved[p].source === "ui") providerSaved[p] = { source: null, clientId: null };
        const st = connectorsState();
        pushConnectors();
        return json(st);
      },
    },
    "/api/connectors/oauth/callback": (req) => {
      const state = new URL(req.url).searchParams.get("state") ?? "";
      const mcpId = mcpPending.get(state);
      if (mcpId !== undefined || state === "mcp-bad") {
        mcpPending.delete(state);
        const s = mcpList.find((x) => x.id === mcpId);
        if (!s) return new Response(null, { status: 302, headers: { location: `/?view=mcp&connectError=${encodeURIComponent("The sign-in link expired. Try again.")}` } });
        Object.assign(s, { status: "ok", error: null, checkedAt: iso(), tools: [
          { name: "list_issues", description: "List issues in a project.", autoApprove: true },
          { name: "create_issue", description: "Create an issue.", autoApprove: false },
        ] });
        pushMcp();
        return new Response(null, { status: 302, headers: { location: `/?view=mcp&connected=${s.id}` } });
      }
      const id = pendingOAuth.get(state);
      pendingOAuth.delete(state);
      const dest = id ? `/?view=connectors&connected=${id}` : `/?view=connectors&connectError=${encodeURIComponent("The sign-in link expired. Try again.")}`;
      if (id) {
        const c = connectors.find((x) => x.id === id)!;
        c.status = "connected";
        c.error = null;
        c.accountLabel = c.provider === "github" ? "kashifulhaque" : "ifkash@example.com";
        c.connectedAt = iso();
        pushConnectors();
      }
      return new Response(null, { status: 302, headers: { location: dest } });
    },
    "/api/connectors/:id": {
      PATCH: async (req) => {
        if (!authed()) return unauth();
        const c = connectors.find((x) => x.id === req.params.id);
        if (!c) return json({ error: "Not found" }, 404);
        const b = await body<{ enabledInChats?: boolean; confirmSensitive?: boolean }>(req);
        if (typeof b.enabledInChats === "boolean") c.enabledInChats = b.enabledInChats;
        if (typeof b.confirmSensitive === "boolean") c.confirmSensitive = b.confirmSensitive;
        pushConnectors();
        return json(c);
      },
      DELETE: (req) => {
        if (!authed()) return unauth();
        const c = connectors.find((x) => x.id === req.params.id);
        if (!c) return json({ error: "Not found" }, 404);
        Object.assign(c, { status: "disconnected", accountLabel: null, scopes: [], error: null, connectedAt: null });
        pushConnectors();
        return json(c);
      },
    },
    "/api/connectors/:id/connect": {
      POST: (req) => {
        if (!authed()) return unauth();
        const c = connectors.find((x) => x.id === req.params.id);
        if (!c) return json({ error: "Not found" }, 404);
        if (providerSaved[c.provider].source === null) return json({ error: `Set up ${PROVIDER_LABEL[c.provider]} first` }, 409);
        const state = uid();
        pendingOAuth.set(state, c.id);
        return json({ url: `/api/connectors/oauth/callback?code=x&state=${state}` });
      },
    },
    "/api/connectors/:id/test": {
      POST: async (req) => {
        if (!authed()) return unauth();
        const c = connectors.find((x) => x.id === req.params.id);
        if (!c) return json({ error: "Not found" }, 404);
        await sleep(400);
        return json(c.status === "connected" ? { ok: true, accountLabel: c.accountLabel } : { ok: false, error: c.error ?? "Not connected." });
      },
    },
    "/api/mcp-servers": {
      GET: () => (authed() ? json(mcpList) : unauth()),
      POST: async (req) => {
        if (!authed()) return unauth();
        const b = await body<McpServerInput>(req);
        let name = b.name || mcpSlug(b.label);
        if (mcpList.some((x) => x.name === name)) name = `${name}-2`;
        const s: McpServer = {
          id: uid(), name, label: b.label, transport: b.transport, url: null, command: null, args: [], auth: "none", headerNames: [], envNames: [],
          enabledInChats: true, enabled: true, status: "unknown", error: null, tools: [], checkedAt: null, createdAt: iso(),
        };
        applyMcp(s, b);
        await sleep(700);
        mcpCheck(s);
        mcpList.push(s);
        pushMcp();
        return json(s);
      },
    },
    "/api/mcp-servers/:id": {
      PATCH: async (req) => {
        if (!authed()) return unauth();
        const s = mcpList.find((x) => x.id === req.params.id);
        if (!s) return json({ error: "Not found" }, 404);
        const b = await body<Partial<McpServerInput>>(req);
        applyMcp(s, b);
        if (b.transport || b.url !== undefined || b.command !== undefined || b.args || b.auth || b.headers || b.env) {
          await sleep(500);
          mcpCheck(s);
        }
        pushMcp();
        return json(s);
      },
      DELETE: (req) => {
        if (!authed()) return unauth();
        const i = mcpList.findIndex((x) => x.id === req.params.id);
        if (i < 0) return json({ error: "Not found" }, 404);
        mcpList.splice(i, 1);
        pushMcp();
        return json({ ok: true });
      },
    },
    "/api/mcp-servers/:id/check": {
      POST: async (req) => {
        if (!authed()) return unauth();
        const s = mcpList.find((x) => x.id === req.params.id);
        if (!s) return json({ error: "Not found" }, 404);
        await sleep(600);
        mcpCheck(s);
        pushMcp();
        return json(s);
      },
    },
    "/api/mcp-servers/:id/connect": {
      POST: (req) => {
        if (!authed()) return unauth();
        const s = mcpList.find((x) => x.id === req.params.id);
        if (!s) return json({ error: "Not found" }, 404);
        if (s.auth !== "oauth") return json({ error: "This server doesn't use OAuth." }, 400);
        const state = uid();
        mcpPending.set(state, s.id);
        return json({ url: `/api/connectors/oauth/callback?code=x&state=${state}` });
      },
    },
    "/api/mcp-servers/:id/tools/:tool": {
      PUT: async (req) => {
        if (!authed()) return unauth();
        const s = mcpList.find((x) => x.id === req.params.id);
        const t = s?.tools.find((x) => x.name === req.params.tool);
        if (!s || !t) return json({ error: "That tool isn't on this server. Check the server again." }, 400);
        t.autoApprove = (await body<{ autoApprove: boolean }>(req)).autoApprove === true;
        pushMcp();
        return json(s);
      },
    },
    "/api/folders": (req) => {
      if (!authed()) return unauth();
      const q = new URL(req.url).searchParams;
      const path = q.get("path") || (q.get("start") === "workspace" ? WORKSPACE : ([...convs.values()].filter((x) => x.kind === "chat").sort((x, y) => y.updatedAt.localeCompare(x.updatedAt))[0]?.cwd ?? WORKSPACE));
      const err = folderError(path);
      return err ? json({ error: err }, 400) : json(listFolders(path));
    },
    "/api/bots": {
      GET: () => (authed() ? json(bots) : unauth()),
      POST: async (req) => {
        if (!authed()) return unauth();
        const b = await body<BotInput>(req);
        const err = b.cwd ? folderError(b.cwd) : null;
        if (err) return json({ error: err }, 400);
        const thread = newConv({ title: b.name, kind: "bot", permissionMode: b.permissionMode ?? "auto", cwd: b.cwd ?? WORKSPACE });
        const id = uid();
        thread.botId = id;
        const bot: BotSummary = {
          id, name: b.name, avatar: b.avatar ?? uid().slice(0, 8), instructions: b.instructions, account: b.account ?? "personal", model: b.model ?? "sonnet", effort: b.effort ?? null,
          permissionMode: b.permissionMode ?? "auto", cwd: thread.cwd, shareMemory: b.shareMemory ?? false, connectors: b.connectors ?? [], mcpServers: b.mcpServers ?? [],
          paused: false, threadId: thread.id, folder: `/var/home/ifkash/claude-bot/workspace/bots/${id.slice(0, 6)}`, createdAt: iso(), updatedAt: iso(),
          routines: [], reports: [], activeRuns: 0, state: "idle",
        };
        bots.push(bot);
        broadcast({ type: "bots", bots });
        return json(bot);
      },
    },
    "/api/bots/:id": {
      PATCH: async (req) => {
        if (!authed()) return unauth();
        const bot = bots.find((x) => x.id === req.params.id);
        if (!bot) return json({ error: "Not found" }, 404);
        const patch = await body<Partial<BotInput> & { paused?: boolean }>(req);
        if (patch.cwd && patch.cwd !== bot.cwd) {
          const err = folderError(patch.cwd);
          if (err) return json({ error: err }, 400);
          const thread = convs.get(bot.threadId);
          if (thread) {
            const from = thread.cwd;
            thread.cwd = patch.cwd;
            emit(thread.id, { kind: "cwd_changed", from, to: patch.cwd });
          }
          rememberFolder(patch.cwd);
        }
        Object.assign(bot, patch, { updatedAt: iso() });
        broadcast({ type: "bots", bots });
        return json(bot);
      },
    },
    "/api/bots/:id/runs": (req) => json([...convs.values()].filter((c) => c.botId === req.params.id && c.kind === "run")),
    "/api/bots/:id/memory": () =>
      json({ bot: "# Homelab watcher: memory\n\n- bazzite /var fills up from Podman images; prune monthly.\n- The user prefers a report only when action is needed.", shared: "# Shared memory\n\n- The user is ifkash. Home server: bazzite." }),
    "/api/approvals": () => (authed() ? json([...approvals.values()].filter((a) => a.status === "pending")) : unauth()),
    "/api/accounts": () => (authed() ? json(accounts) : unauth()),
    "/api/models": (req) => (authed() ? json(modelsFor(new URL(req.url).searchParams.get("account") === "work" ? "work" : "personal")) : unauth()),
    "/api/terminals": {
      GET: () => (!authed() ? unauth() : !terminals.enabled ? termOff() : json(terminals.list())),
      POST: async (req) => {
        if (!authed()) return unauth();
        if (!terminals.enabled) return termOff();
        try {
          return json(terminals.create(await body<{ cwd?: string; cols: number; rows: number }>(req)));
        } catch (err) {
          return json({ error: err instanceof Error ? err.message : "Failed." }, 400);
        }
      },
    },
    "/api/terminals/:id": {
      PATCH: async (req) => {
        if (!authed()) return unauth();
        try {
          const t = terminals.rename(req.params.id, (await body<{ title: string }>(req)).title);
          return t ? json(t) : json({ error: "Not found" }, 404);
        } catch (err) {
          return json({ error: err instanceof Error ? err.message : "Failed." }, 400);
        }
      },
      DELETE: (req) => (!authed() ? unauth() : terminals.remove(req.params.id) ? json({ ok: true }) : json({ error: "Not found" }, 404)),
    },
    "/api/computer": () => (!authed() ? unauth() : !computer.enabled ? json({ error: "The computer is turned off." }, 404) : json(computer)),
    "/api/computer/power": {
      POST: async (req) => {
        if (!authed()) return unauth();
        if (!computer.enabled) return json({ error: "The computer is turned off." }, 404);
        return json(computerPower((await body<{ on: boolean }>(req)).on));
      },
    },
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
    if (url.pathname === "/api/computer/vnc") {
      if (!authed()) return new Response("Unauthorized", { status: 401 });
      if (!computer.enabled || computer.power !== "on") return new Response("The computer isn't on.", { status: 409 });
      return srv.upgrade(req, { data: { vnc: null } } as never) ? undefined : new Response("Upgrade failed", { status: 400 });
    }
    const termId = terminalSocketId(url.pathname);
    if (termId !== null) {
      if (!authed()) return new Response("Unauthorized", { status: 401 });
      if (!terminals.enabled || !terminals.has(termId)) return new Response("Not found", { status: 404 });
      return srv.upgrade(req, { data: { term: { id: termId } } } as never) ? undefined : new Response("Upgrade failed", { status: 400 });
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
      if ((ws.data as { vnc?: unknown } | undefined)?.vnc === null) return vncOpen(ws);
      if ((ws.data as { term?: unknown } | undefined)?.term) return termSockets.open(ws as never);
      sockets.add(ws);
      sendTo(ws, { type: "ready", serverTime: iso() });
      sendTo(ws, { type: "accounts", accounts });
      sendTo(ws, { type: "bots", bots });
      sendTo(ws, { type: "connectors", state: connectorsState() });
      sendTo(ws, { type: "mcp_servers", servers: mcpList });
      if (terminals.enabled) sendTo(ws, { type: "terminals", terminals: terminals.list() });
      if (computer.enabled) sendTo(ws, { type: "computer", state: { ...computer } });
    },
    message(ws, raw) {
      if ((ws.data as { vnc?: unknown } | undefined)?.vnc) return vncMessage(ws, raw as Buffer);
      if ((ws.data as { term?: unknown } | undefined)?.term) return termSockets.message(ws as never, raw as string | Buffer);
      onMessage(ws, String(raw));
    },
    close(ws) {
      if ((ws.data as { vnc?: unknown } | undefined)?.vnc) return vncClose(ws);
      if ((ws.data as { term?: unknown } | undefined)?.term) return termSockets.close(ws as never);
      sockets.delete(ws);
      for (const s of subs.values()) s.delete(ws);
    },
  },
});

console.log(`Mock server on http://localhost:${server.port}`);

