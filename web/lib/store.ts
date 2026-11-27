import { computed, effect, signal } from "@preact/signals";
import type {
  Account,
  AccountState,
  Approval,
  BotInput,
  BotSummary,
  ClientMessage,
  Connector,
  ConnectorId,
  ConnectorsState,
  McpServer,
  OAuthProvider,
  Conversation,
  EffortLevel,
  ThinkingDisplay,
  ModelOption,
  PermissionMode,
  Routine,
  RoutineInput,
  ServerMessage,
  SessionInfo,
  StoredEvent,
} from "../../src/shared/protocol.ts";
import { api, setUnauthorizedHandler } from "./api.ts";
import { ApiError } from "./api.ts";
import type { ComputerState, TerminalSession } from "../../src/shared/protocol.ts";
import { activeTerminalId, pickTerminal, terminalEnabled, terminalList, terminalView } from "./terminal.ts";
import { computerBusy, computerState, computerView } from "./computer.ts";
import { connState, hooks, send, startConnection, stopConnection } from "./ws.ts";

export type View = "loading" | "signin" | "enroll" | "app";

export interface ConvData {
  events: StoredEvent[];
  lastSeq: number;
  replaying: boolean;
}

export const view = signal<View>("loading");
export const conversations = signal<Conversation[]>([]);
export const activeId = signal<string | null>(null);
export const showArchived = signal(false);
export const accounts = signal<AccountState[]>([]);
export const models = signal<Partial<Record<Account, ModelOption[]>>>({});
export const convData = signal<Record<string, ConvData>>({});
export const deltas = signal<Record<string, string>>({});
export const thinkDeltas = signal<Record<string, string>>({});
export const lightbox = signal<{ src: string; name: string } | null>(null);
export const pending = signal<Record<string, Approval>>({});
export const deciding = signal<Record<string, boolean>>({});
export const toast = signal<{ text: string; kind: "info" | "error"; n: number } | null>(null);
export const sidebarOpen = signal(false);
export const settingsOpen = signal(false);
/** True while the working-folder sheet is open for the open chat, or for the chat the next message starts. */
export const folderOpen = signal(false);
/** The folder chosen before a chat exists. The chat that the next message starts gets it. */
export const pendingCwd = signal<string | null>(null);
export const drafts = new Map<string, string>();
const NAV_KEY = "cb.nav";
function lastNav(): "chats" | "bots" {
  try {
    return localStorage.getItem(NAV_KEY) === "bots" ? "bots" : "chats";
  } catch {
    return "chats";
  }
}
/** The sidebar tab. It survives a reload. */
export const nav = signal<"chats" | "bots">(lastNav());
effect(() => {
  const v = nav.value;
  try {
    localStorage.setItem(NAV_KEY, v);
  } catch {
    /* private mode */
  }
});
export const bots = signal<BotSummary[]>([]);
/** The bot whose page is open. A bot's thread or run can be open in activeId at the same time. */
export const activeBotId = signal<string | null>(null);
export const contextOpen = signal(false);
/** The Connectors page is open (and no conversation or bot page is). */
export const connectorsView = signal(false);
export const connectorsState = signal<ConnectorsState>({ connectors: [], providers: [] });
/** Connector IDs with a request in flight, so buttons can wait. */
export const connectorBusy = signal<Record<string, string>>({});
/** The MCP servers page is open (and no conversation or bot page is). */
export const mcpView = signal(false);
export const mcpServers = signal<McpServer[]>([]);
/** The file browser page is open (and no conversation or bot page is). */
export const filesView = signal(false);
/** The folder the file browser shows; null means the server's default (the workspace). */
export const filesPath = signal<string | null>(null);
/** MCP server IDs with a request in flight, so buttons can wait. */
export const mcpBusy = signal<Record<string, string>>({});
/** Run conversation IDs per bot, newest first. The conversations themselves live in `conversations`. */
export const botRuns = signal<Record<string, string[]>>({});

const MODE_KEY = "cb.chatMode";
function lastChatMode(): PermissionMode {
  try {
    const m = localStorage.getItem(MODE_KEY);
    return m === "acceptEdits" || m === "auto" || m === "plan" || m === "bypassPermissions" ? m : "default";
  } catch {
    return "default";
  }
}
function rememberChatMode(m: PermissionMode) {
  try {
    localStorage.setItem(MODE_KEY, m);
  } catch {
    /* private mode */
  }
}

export const activeConv = computed(() => conversations.value.find((c) => c.id === activeId.value) ?? null);
export const activeBot = computed(() => {
  const id = activeBotId.value ?? activeConv.value?.botId ?? null;
  return id ? (bots.value.find((b) => b.id === id) ?? null) : null;
});
export const activeData = computed(() => (activeId.value ? convData.value[activeId.value] : undefined));
export const activeAccount = computed(() => {
  const c = activeConv.value;
  return c ? (accounts.value.find((a) => a.account === c.account) ?? null) : null;
});
export const pendingForActive = computed(() =>
  Object.values(pending.value)
    .filter((a) => a.conversationId === activeId.value && a.status === "pending")
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt)),
);
export { connState };

let toastN = 0;
export function showToast(text: string, kind: "info" | "error" = "info") {
  const n = ++toastN;
  toast.value = { text, kind, n };
  setTimeout(() => {
    if (toast.value?.n === n) toast.value = null;
  }, 5000);
}

setUnauthorizedHandler(() => {
  if (view.value === "app") {
    stopConnection();
    view.value = "signin";
  }
});

// ---------------------------------------------------------------------------
// Events: queued and flushed in batches so a long replay renders once.

const queue = new Map<string, StoredEvent[]>();
let flushTimer: number | undefined;
let deltaBuf = new Map<string, string>();
let deltaTimer: number | undefined;

function enqueueEvent(id: string, se: StoredEvent) {
  let q = queue.get(id);
  if (!q) queue.set(id, (q = []));
  q.push(se);
  flushTimer ??= window.setTimeout(flushEvents, 30);
}

function flushEvents() {
  flushTimer = undefined;
  const next = { ...convData.value };
  const nextPending = { ...pending.value };
  const nextDeciding = { ...deciding.value };
  const nextDeltas = { ...deltas.value };
  let pendingChanged = false;
  let deltasChanged = false;
  for (const [id, list] of queue) {
    const cur = next[id] ?? { events: [], lastSeq: 0, replaying: true };
    let lastSeq = cur.lastSeq;
    const fresh: StoredEvent[] = [];
    for (const se of list) {
      if (se.seq <= lastSeq) continue;
      lastSeq = se.seq;
      fresh.push(se);
      const ev = se.event;
      if (ev.kind === "approval_request") {
        nextPending[ev.approval.id] = ev.approval;
        pendingChanged = true;
      } else if (ev.kind === "approval_resolved") {
        delete nextPending[ev.approvalId];
        delete nextDeciding[ev.approvalId];
        pendingChanged = true;
      } else if ((ev.kind === "assistant_text" && !ev.parentToolUseId) || ev.kind === "turn_result") {
        if (nextDeltas[id]) {
          delete nextDeltas[id];
          deltasChanged = true;
        }
        deltaBuf.delete(id);
        if (ev.kind === "turn_result") clearThink(id);
      } else if (ev.kind === "thinking" && !ev.parentToolUseId) {
        clearThink(id);
      }
    }
    if (fresh.length) next[id] = { ...cur, events: cur.events.concat(fresh), lastSeq };
  }
  queue.clear();
  convData.value = next;
  if (pendingChanged) {
    pending.value = nextPending;
    deciding.value = nextDeciding;
  }
  if (deltasChanged) deltas.value = nextDeltas;
}

let thinkBuf = new Map<string, string>();

function clearThink(id: string) {
  thinkBuf.delete(id);
  if (thinkDeltas.value[id] !== undefined) {
    const next = { ...thinkDeltas.value };
    delete next[id];
    thinkDeltas.value = next;
  }
}

function enqueueDelta(id: string, text: string, channel: "text" | "thinking" = "text") {
  const buf = channel === "thinking" ? thinkBuf : deltaBuf;
  buf.set(id, (buf.get(id) ?? "") + text);
  deltaTimer ??= window.setTimeout(() => {
    deltaTimer = undefined;
    const t = thinkBuf;
    const d = deltaBuf;
    thinkBuf = new Map();
    deltaBuf = new Map();
    if (d.size) {
      const next = { ...deltas.value };
      for (const [cid, x] of d) next[cid] = (next[cid] ?? "") + x;
      deltas.value = next;
    }
    if (t.size) {
      const next = { ...thinkDeltas.value };
      for (const [cid, x] of t) next[cid] = (next[cid] ?? "") + x;
      thinkDeltas.value = next;
    }
  }, 40);
}

function setData(id: string, patch: Partial<ConvData>) {
  const cur = convData.value[id] ?? { events: [], lastSeq: 0, replaying: true };
  convData.value = { ...convData.value, [id]: { ...cur, ...patch } };
}

export function upsertConversation(c: Conversation) {
  const list = conversations.value;
  const i = list.findIndex((x) => x.id === c.id);
  if (i < 0) conversations.value = [c, ...list];
  else {
    const copy = list.slice();
    copy[i] = c;
    conversations.value = copy;
  }
}

function handleMessage(m: ServerMessage) {
  switch (m.type) {
    case "event":
      enqueueEvent(m.conversationId, { seq: m.seq, at: m.at, event: m.event });
      break;
    case "delta":
      enqueueDelta(m.conversationId, m.text, m.channel);
      break;
    case "replay_done":
      // Flush queued events first so replaying never flips off early.
      if (flushTimer !== undefined) {
        clearTimeout(flushTimer);
        flushEvents();
      }
      setData(m.conversationId, { replaying: false });
      break;
    case "conversation": {
      const c = m.conversation;
      upsertConversation(c);
      // A new run of a bot whose run list is loaded goes to its top.
      if (c.kind === "run" && c.botId) {
        const ids = botRuns.value[c.botId];
        if (ids && !ids.includes(c.id)) botRuns.value = { ...botRuns.value, [c.botId]: [c.id, ...ids] };
      }
      break;
    }
    case "conversation_deleted":
      removeConversation(m.conversationId);
      break;
    case "accounts":
      accounts.value = m.accounts;
      break;
    case "bots":
      bots.value = m.bots;
      break;
    case "connectors":
      connectorsState.value = m.state;
      break;
    case "mcp_servers":
      mcpServers.value = m.servers;
      break;
    case "terminals":
      setTerminals(m.terminals);
      break;
    case "computer":
      computerState.value = m.state;
      break;
    case "error":
      showToast(m.message, "error");
      break;
    default:
      break;
  }
}

hooks.onMessage = handleMessage;
hooks.onOpen = () => {
  deciding.value = {};
  void refreshAll();
  const id = activeId.value;
  if (id) subscribe(id);
};

function subscribe(id: string) {
  const d = convData.value[id];
  // A reconnect replays only what we lack; mark replaying until replay_done.
  setData(id, { replaying: true });
  send({ type: "subscribe", conversationId: id, lastSeq: d?.lastSeq ?? 0 });
}

// ---------------------------------------------------------------------------
// Actions

export async function refreshAll() {
  try {
    const [convs, apprs, accts, botList, conns] = await Promise.all([
      api<Conversation[]>("GET", `/api/conversations${showArchived.value ? "?archived=1" : ""}`),
      api<Approval[]>("GET", "/api/approvals"),
      api<AccountState[]>("GET", "/api/accounts"),
      api<BotSummary[]>("GET", "/api/bots"),
      api<ConnectorsState>("GET", "/api/connectors").catch(() => null),
    ]);
    // Keep bot threads and runs that came over the socket; the list endpoint returns chats only.
    const keep = conversations.value.filter((c) => c.kind !== "chat" && !convs.some((x) => x.id === c.id));
    conversations.value = [...convs, ...keep];
    bots.value = botList;
    if (conns) connectorsState.value = conns;
    await refreshTerminals();
    await refreshComputer();
    await api<McpServer[]>("GET", "/api/mcp-servers")
      .then((list) => (mcpServers.value = list))
      .catch(() => null);
    pending.value = Object.fromEntries(apprs.filter((a) => a.status === "pending").map((a) => [a.id, a]));
    accounts.value = accts;
  } catch {
    /* connection indicator already tells the story */
  }
}

export async function loadModels(account: Account, force = false) {
  if (!force && models.value[account]) return;
  try {
    const list = await api<ModelOption[]>("GET", `/api/models?account=${account}`);
    models.value = { ...models.value, [account]: list };
  } catch {
    /* leave unset */
  }
}

export function selectConversation(id: string | null, opts?: { replace?: boolean; keepBot?: boolean }) {
  const prev = activeId.value;
  if (!opts?.keepBot) activeBotId.value = null;
  connectorsView.value = false;
  mcpView.value = false;
  filesView.value = false;
  computerView.value = false;
  if (prev === id) {
    sidebarOpen.value = false;
    return;
  }
  if (prev) send({ type: "unsubscribe", conversationId: prev });
  activeId.value = id;
  sidebarOpen.value = false;
  const url = new URL(location.href);
  url.searchParams.delete("b");
  url.searchParams.delete("view");
  if (id) url.searchParams.set("c", id);
  else url.searchParams.delete("c");
  if (opts?.replace || !id) history.replaceState(null, "", url);
  else history.pushState(null, "", url);
  if (id) {
    subscribe(id);
    const c = conversations.value.find((x) => x.id === id);
    if (c) void loadModels(c.account);
  }
}

/** Leaves Connectors, MCP servers, Files, or Terminal and goes back to the homepage. */
export function closeView() {
  openHome();
}

/** Shows the homepage: no conversation, bot, or other page is open. */
export function openHome() {
  connectorsView.value = false;
  mcpView.value = false;
  filesView.value = false;
  terminalView.value = false;
  computerView.value = false;
  const url = new URL(location.href);
  url.searchParams.delete("view");
  url.searchParams.delete("t");
  url.searchParams.delete("p");
  url.searchParams.delete("connected");
  url.searchParams.delete("error");
  history.pushState(null, "", url);
  selectConversation(null);
}

/** Opens the file browser, optionally at a folder. */
export function openFiles(path?: string | null, opts?: { replace?: boolean }) {
  const prev = activeId.value;
  if (prev) send({ type: "unsubscribe", conversationId: prev });
  activeId.value = null;
  activeBotId.value = null;
  connectorsView.value = false;
  mcpView.value = false;
  computerView.value = false;
  filesView.value = true;
  if (path !== undefined) filesPath.value = path;
  sidebarOpen.value = false;
  const url = new URL(location.href);
  url.searchParams.delete("c");
  url.searchParams.delete("b");
  url.searchParams.set("view", "files");
  if (filesPath.value) url.searchParams.set("p", filesPath.value);
  else url.searchParams.delete("p");
  if (opts?.replace) history.replaceState(null, "", url);
  else history.pushState(null, "", url);
}

export async function newConversation(opts?: { quiet?: boolean }): Promise<Conversation | null> {
  const cur = activeConv.value?.kind === "chat" ? activeConv.value : null;
  nav.value = "chats";
  try {
    const c = await api<Conversation>(
      "POST",
      "/api/conversations",
      cur
        ? {
            account: cur.account,
            model: cur.model,
            effort: cur.effort ?? undefined,
            thinkingDisplay: cur.thinkingDisplay,
            permissionMode: cur.permissionMode,
            cwd: cur.cwd,
          }
        : { permissionMode: lastChatMode(), ...(pendingCwd.value && { cwd: pendingCwd.value }) },
    );
    upsertConversation(c);
    pendingCwd.value = null;
    // A draft typed before the conversation existed moves with it.
    const d = drafts.get("new");
    if (d !== undefined) {
      drafts.set(c.id, d);
      drafts.delete("new");
    }
    selectConversation(c.id);
    return c;
  } catch (e) {
    if (!opts?.quiet) showToast(`Couldn't start a conversation. ${(e as Error).message}`, "error");
    return null;
  }
}

// ---- Conversation deletion and per-chat MCP selection ----

/** Drops a deleted conversation from every list and cache. Leaves its page if it was open. */
export function removeConversation(id: string) {
  const gone = conversations.value.find((c) => c.id === id);
  const wasOpen = activeId.value === id;
  conversations.value = conversations.value.filter((c) => c.id !== id);
  if (convData.value[id]) {
    const next = { ...convData.value };
    delete next[id];
    convData.value = next;
  }
  queue.delete(id);
  deltaBuf.delete(id);
  clearThink(id);
  if (deltas.value[id] !== undefined) {
    const next = { ...deltas.value };
    delete next[id];
    deltas.value = next;
  }
  if (Object.values(pending.value).some((a) => a.conversationId === id)) {
    pending.value = Object.fromEntries(Object.entries(pending.value).filter(([, a]) => a.conversationId !== id));
  }
  drafts.delete(id);
  const runs = Object.entries(botRuns.value).filter(([, ids]) => ids.includes(id));
  if (runs.length > 0) {
    const next = { ...botRuns.value };
    for (const [botId, ids] of runs) next[botId] = ids.filter((x) => x !== id);
    botRuns.value = next;
  }
  if (wasOpen) {
    // A run opened from its bot's page returns to that page. Everything else goes home.
    if (gone?.kind === "run" && gone.botId && bots.value.some((b) => b.id === gone.botId)) openBot(gone.botId);
    else openHome();
  }
}

/** Deletes a conversation for good. The server broadcasts the removal. Returns false when it failed. */
export async function deleteConversation(id: string): Promise<boolean> {
  try {
    await api("DELETE", `/api/conversations/${id}`);
    // The broadcast usually arrives first. Removing twice is harmless.
    removeConversation(id);
    return true;
  } catch (e) {
    showToast(`Couldn't delete the conversation. ${(e as Error).message}`, "error");
    return false;
  }
}

/** Sets which MCP servers and connectors a chat loads. null for either list follows the defaults. Returns an error message, or null. */
export async function setConversationTools(
  id: string,
  patch: { mcpServers?: string[] | null; connectors?: ConnectorId[] | null },
): Promise<string | null> {
  try {
    upsertConversation(await api<Conversation>("PATCH", `/api/conversations/${id}`, patch));
    return null;
  } catch (e) {
    return (e as Error).message;
  }
}

export async function patchConversation(id: string, patch: { title?: string; pinned?: boolean; archived?: boolean }) {
  try {
    const c = await api<Conversation>("PATCH", `/api/conversations/${id}`, patch);
    upsertConversation(c);
    if (patch.archived && activeId.value === id && !showArchived.value) selectConversation(null);
  } catch (e) {
    showToast(`Couldn't update the conversation. ${(e as Error).message}`, "error");
  }
}

/** Moves a chat to another working folder. Returns an error message, or null when the change applied. */
export async function setConversationCwd(id: string, cwd: string): Promise<string | null> {
  try {
    upsertConversation(await api<Conversation>("PATCH", `/api/conversations/${id}`, { cwd }));
    return null;
  } catch (e) {
    return (e as Error).message;
  }
}

export function sendClient(msg: ClientMessage): boolean {
  const ok = send(msg);
  if (!ok) showToast("Not connected. Reconnecting.", "error");
  return ok;
}

export function sendText(text: string, attachments?: string[]): boolean {
  const id = activeId.value;
  if (!id) return false;
  return sendClient({ type: "send", conversationId: id, text, attachments: attachments?.length ? attachments : undefined });
}

/** Send in the open conversation, or start one first. */
export async function sendOrStart(text: string, attachments?: string[]): Promise<boolean> {
  let id = activeId.value;
  if (!id) id = (await newConversation())?.id ?? null;
  if (!id) return false;
  return sendClient({ type: "send", conversationId: id, text, attachments: attachments?.length ? attachments : undefined });
}

export function decide(approvalId: string, decision: "allow" | "deny", scope?: "once" | "conversation", note?: string) {
  if (deciding.value[approvalId]) return;
  const ok = sendClient({ type: "approve", approvalId, decision, scope, note: note || undefined });
  if (ok) deciding.value = { ...deciding.value, [approvalId]: true };
}

export function setModel(model: string) {
  const id = activeId.value;
  if (id) sendClient({ type: "set_model", conversationId: id, model });
}

export function setEffort(effort: EffortLevel | null) {
  const id = activeId.value;
  if (id) sendClient({ type: "set_effort", conversationId: id, effort });
}

export function setThinkingDisplay(display: ThinkingDisplay) {
  const id = activeId.value;
  if (id) sendClient({ type: "set_thinking_display", conversationId: id, display });
}

export function setPermissionMode(mode: PermissionMode) {
  const c = activeConv.value;
  if (!c) return;
  if (c.kind === "chat") rememberChatMode(mode);
  sendClient({ type: "set_permission_mode", conversationId: c.id, mode });
}

export function refreshContext(detail: "summary" | "full") {
  const id = activeId.value;
  if (id) sendClient({ type: "refresh_context", conversationId: id, detail });
}

// ---- Bots

function upsertBot(b: BotSummary) {
  const i = bots.value.findIndex((x) => x.id === b.id);
  bots.value = i < 0 ? [...bots.value, b] : bots.value.map((x) => (x.id === b.id ? b : x));
}

/** Opens a bot's page. Its thread and runs open from there. */
export function openBot(id: string | null, opts?: { replace?: boolean }) {
  const prev = activeId.value;
  if (prev) send({ type: "unsubscribe", conversationId: prev });
  activeId.value = null;
  activeBotId.value = id;
  connectorsView.value = false;
  mcpView.value = false;
  filesView.value = false;
  sidebarOpen.value = false;
  if (id) nav.value = "bots";
  const url = new URL(location.href);
  url.searchParams.delete("c");
  url.searchParams.delete("view");
  if (id) url.searchParams.set("b", id);
  else url.searchParams.delete("b");
  if (opts?.replace) history.replaceState(null, "", url);
  else history.pushState(null, "", url);
  if (id) void loadBotRuns(id);
}

export async function loadBotRuns(id: string) {
  try {
    const runs = await api<Conversation[]>("GET", `/api/bots/${id}/runs`);
    for (const r of runs) upsertConversation(r);
    botRuns.value = { ...botRuns.value, [id]: runs.map((r) => r.id) };
  } catch {
    /* the page shows what it has */
  }
}

async function botCall<T>(what: string, fn: () => Promise<T>): Promise<T | null> {
  try {
    return await fn();
  } catch (e) {
    showToast(`Couldn't ${what}. ${(e as Error).message}`, "error");
    return null;
  }
}

export async function createBot(input: BotInput): Promise<BotSummary | null> {
  const b = await botCall("create the bot", () => api<BotSummary>("POST", "/api/bots", input));
  if (b) {
    upsertBot(b);
    openBot(b.id);
  }
  return b;
}

export async function updateBot(id: string, patch: Partial<BotInput> & { paused?: boolean }) {
  const b = await botCall("update the bot", () => api<BotSummary>("PATCH", `/api/bots/${id}`, patch));
  if (b) upsertBot(b);
  return b;
}

export async function deleteBot(id: string) {
  const ok = await botCall("delete the bot", () => api("DELETE", `/api/bots/${id}`));
  if (ok !== null) {
    bots.value = bots.value.filter((b) => b.id !== id);
    if (activeBotId.value === id) openBot(null, { replace: true });
  }
}

export async function resetBotThread(id: string) {
  const b = await botCall("start a fresh session", () => api<BotSummary>("POST", `/api/bots/${id}/reset`));
  if (b) showToast("Fresh session started. Memory stays.");
}

export async function addRoutine(botId: string, input: RoutineInput) {
  return botCall("add the routine", () => api<Routine>("POST", `/api/bots/${botId}/routines`, input));
}

export async function updateRoutine(id: string, patch: Partial<RoutineInput> & { enabled?: boolean }) {
  return botCall("update the routine", () => api<Routine>("PATCH", `/api/routines/${id}`, patch));
}

export async function deleteRoutine(id: string) {
  return botCall("delete the routine", () => api("DELETE", `/api/routines/${id}`));
}

export async function runRoutineNow(id: string, botId: string) {
  const r = await botCall("start the run", () => api<{ conversationId: string }>("POST", `/api/routines/${id}/run`));
  if (r) {
    showToast("Run started.");
    void loadBotRuns(botId);
  }
  return r;
}

export async function loadBotMemory(id: string) {
  return botCall("read the memory", () => api<{ bot: string; shared: string | null }>("GET", `/api/bots/${id}/memory`));
}

// ---- Connectors

/** Opens the Connectors page. */
export function openConnectors(opts?: { replace?: boolean }) {
  const prev = activeId.value;
  if (prev) send({ type: "unsubscribe", conversationId: prev });
  activeId.value = null;
  activeBotId.value = null;
  connectorsView.value = true;
  mcpView.value = false;
  filesView.value = false;
  computerView.value = false;
  sidebarOpen.value = false;
  const url = new URL(location.href);
  url.searchParams.delete("c");
  url.searchParams.delete("b");
  url.searchParams.set("view", "connectors");
  if (opts?.replace) history.replaceState(null, "", url);
  else history.pushState(null, "", url);
}

function upsertConnector(c: Connector) {
  const st = connectorsState.value;
  connectorsState.value = { ...st, connectors: st.connectors.map((x) => (x.id === c.id ? c : x)) };
}

/** Runs a connector request and tracks which connector is busy. */
async function connectorCall<T>(id: string, doing: string, what: string, fn: () => Promise<T>): Promise<T | null> {
  connectorBusy.value = { ...connectorBusy.value, [id]: doing };
  try {
    return await fn();
  } catch (e) {
    showToast(`Couldn't ${what}. ${(e as Error).message}`, "error");
    return null;
  } finally {
    const next = { ...connectorBusy.value };
    delete next[id];
    connectorBusy.value = next;
  }
}

export async function saveProvider(provider: OAuthProvider, clientId: string, clientSecret: string): Promise<boolean> {
  const st = await connectorCall(provider, "save", "save the client", () =>
    api<ConnectorsState>("PUT", `/api/connectors/providers/${provider}`, { clientId, clientSecret }),
  );
  if (st) connectorsState.value = st;
  return !!st;
}

export async function removeProvider(provider: OAuthProvider): Promise<boolean> {
  const st = await connectorCall(provider, "remove", "remove the client", () =>
    api<ConnectorsState>("DELETE", `/api/connectors/providers/${provider}`),
  );
  if (st) connectorsState.value = st;
  return !!st;
}

/** Asks the server for the provider's consent page, then goes there. */
export async function connectConnector(id: ConnectorId) {
  const r = await connectorCall(id, "connect", "start the connection", () => api<{ url: string }>("POST", `/api/connectors/${id}/connect`));
  if (r) location.href = r.url;
}

export async function patchConnector(id: ConnectorId, patch: { enabledInChats?: boolean; confirmSensitive?: boolean }) {
  const c = await connectorCall(id, "update", "update the connector", () => api<Connector>("PATCH", `/api/connectors/${id}`, patch));
  if (c) upsertConnector(c);
  return c;
}

export async function disconnectConnector(id: ConnectorId) {
  const c = await connectorCall(id, "disconnect", "disconnect", () => api<Connector>("DELETE", `/api/connectors/${id}`));
  if (c) {
    upsertConnector(c);
    showToast(`${c.name} is disconnected.`);
  }
  return c;
}

export async function testConnector(id: ConnectorId) {
  const r = await connectorCall(id, "test", "run the test", () =>
    api<{ ok: boolean; accountLabel?: string; error?: string }>("POST", `/api/connectors/${id}/test`),
  );
  if (!r) return null;
  if (r.ok) showToast(`Connection works${r.accountLabel ? ` as ${r.accountLabel}` : ""}.`);
  else showToast(`The test failed. ${r.error ?? "Try reconnecting."}`, "error");
  return r;
}

/** Shows the result of an OAuth round trip from the query string, then removes it from the URL. */
function handleOAuthReturn(params: URLSearchParams) {
  const ok = params.get("connected");
  const err = params.get("connectError");
  openConnectors({ replace: true });
  const url = new URL(location.href);
  url.searchParams.delete("connected");
  url.searchParams.delete("connectError");
  history.replaceState(null, "", url);
  if (err) showToast(`Couldn't connect. ${err}`, "error");
  else if (ok) {
    const name = connectorsState.value.connectors.find((c) => c.id === ok)?.name ?? ok;
    showToast(`${name} is connected.`);
  }
}

/** Opens the MCP servers page. */
export function openMcp(opts?: { replace?: boolean }) {
  const prev = activeId.value;
  if (prev) send({ type: "unsubscribe", conversationId: prev });
  activeId.value = null;
  activeBotId.value = null;
  connectorsView.value = false;
  filesView.value = false;
  computerView.value = false;
  mcpView.value = true;
  sidebarOpen.value = false;
  const url = new URL(location.href);
  url.searchParams.delete("c");
  url.searchParams.delete("b");
  url.searchParams.set("view", "mcp");
  if (opts?.replace) history.replaceState(null, "", url);
  else history.pushState(null, "", url);
}

/** Shows the result of an MCP server's OAuth round trip, then removes it from the URL. */
function handleMcpReturn(params: URLSearchParams) {
  const ok = params.get("connected");
  const err = params.get("connectError");
  openMcp({ replace: true });
  const url = new URL(location.href);
  url.searchParams.delete("connected");
  url.searchParams.delete("connectError");
  history.replaceState(null, "", url);
  if (err) showToast(`Couldn't sign in. ${err}`, "error");
  else if (ok) {
    const server = mcpServers.value.find((x) => x.id === ok);
    showToast(server?.status === "ok" ? `${server.label} is connected.` : `Signed in to ${server?.label ?? "the server"}, but the check failed. ${server?.error ?? ""}`.trim(), server?.status === "ok" ? "info" : "error");
  }
}

export function switchAccount(account: Account) {
  const id = activeId.value;
  if (id) sendClient({ type: "switch_account", conversationId: id, account });
}

export async function signOut() {
  try {
    await api("POST", "/api/auth/logout", {}, { quiet401: true });
  } catch {
    /* ignore */
  }
  stopConnection();
  settingsOpen.value = false;
  conversations.value = [];
  convData.value = {};
  pending.value = {};
  activeId.value = null;
  view.value = "signin";
}

export async function enterApp() {
  view.value = "app";
  startConnection();
  await refreshAll();
  const params = new URL(location.href).searchParams;
  if (params.get("view") === "computer" && computerState.value?.enabled) {
    openComputer({ replace: true });
    return;
  }
  if (params.get("view") === "terminal" && terminalEnabled.value) {
    openTerminal(params.get("t"), { replace: true });
    return;
  }
  if (params.get("view") === "mcp") {
    handleMcpReturn(params);
    return;
  }
  if (params.get("view") === "connectors") {
    handleOAuthReturn(params);
    return;
  }
  if (params.get("view") === "files") {
    openFiles(params.get("p"), { replace: true });
    return;
  }
  const wantedBot = new URL(location.href).searchParams.get("b");
  if (wantedBot && bots.value.some((b) => b.id === wantedBot)) {
    openBot(wantedBot, { replace: true });
    return;
  }
  const wanted = new URL(location.href).searchParams.get("c");
  const list = conversations.value.filter((c) => c.kind === "chat");
  if (wanted && !list.some((c) => c.id === wanted)) {
    // A bot thread or run: subscribing fetches it.
    selectConversation(wanted, { replace: true });
    return;
  }
  // Without a link to something, the app always starts on the homepage.
  const pick = wanted && list.find((c) => c.id === wanted);
  if (pick) selectConversation(pick.id, { replace: true });
  else selectConversation(null, { replace: true });
}

export async function boot() {
  const path = location.pathname.replace(/\/+$/, "");
  try {
    const s = await api<SessionInfo>("GET", "/api/session", undefined, { quiet401: true });
    if (path === "/enroll") view.value = "enroll";
    else if (s.authenticated) await enterApp();
    else view.value = "signin";
  } catch {
    view.value = path === "/enroll" ? "enroll" : "signin";
  }
}

// Back and forward between conversations.
window.addEventListener("popstate", () => {
  if (view.value !== "app") return;
  const params = new URL(location.href).searchParams;
  const id = params.get("c");
  activeBotId.value = id ? null : params.get("b");
  connectorsView.value = !id && !activeBotId.value && params.get("view") === "connectors";
  mcpView.value = !id && !activeBotId.value && params.get("view") === "mcp";
  filesView.value = !id && !activeBotId.value && params.get("view") === "files";
  if (filesView.value) filesPath.value = params.get("p");
  const prev = activeId.value;
  if (prev === id) return;
  if (prev) send({ type: "unsubscribe", conversationId: prev });
  activeId.value = id;
  if (id) subscribe(id);
});

// A notification tap while the app is open.
navigator.serviceWorker?.addEventListener("message", (ev: MessageEvent) => {
  const d = ev.data as { type?: string; conversationId?: string | null } | undefined;
  if (d?.type === "open-url" && d.conversationId && view.value === "app") selectConversation(d.conversationId);
});

// Tab title: conversation name, and a count when approvals wait.
effect(() => {
  const n = Object.keys(pending.value).length;
  const t = activeConv.value?.title;
  document.title = `${n ? `(${n}) ` : ""}${t ? `${t} · ` : ""}Claude bot`;
});

// ---------------------------------------------------------------------------
// Terminal

function setTerminals(list: TerminalSession[]) {
  terminalEnabled.value = true;
  terminalList.value = list;
  if (terminalView.value) activeTerminalId.value = pickTerminal(list, activeTerminalId.value);
}

/** Loads the sessions. A 404 means the server turned the terminal off. */
export async function refreshTerminals() {
  try {
    setTerminals(await api<TerminalSession[]>("GET", "/api/terminals"));
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) {
      terminalEnabled.value = false;
      terminalList.value = [];
    }
  }
}

/** Opens the Terminal page on a session, or the one that runs, or the first. */
export function openTerminal(id?: string | null, opts?: { replace?: boolean }) {
  const prev = activeId.value;
  if (prev) send({ type: "unsubscribe", conversationId: prev });
  activeId.value = null;
  activeBotId.value = null;
  connectorsView.value = false;
  mcpView.value = false;
  filesView.value = false;
  terminalView.value = true;
  activeTerminalId.value = pickTerminal(terminalList.value, id ?? activeTerminalId.value);
  sidebarOpen.value = false;
  const url = new URL(location.href);
  url.searchParams.delete("c");
  url.searchParams.delete("b");
  url.searchParams.set("view", "terminal");
  if (activeTerminalId.value) url.searchParams.set("t", activeTerminalId.value);
  else url.searchParams.delete("t");
  if (opts?.replace) history.replaceState(null, "", url);
  else history.pushState(null, "", url);
}

// Any other page closes the Terminal page.
effect(() => {
  if (activeId.value || activeBotId.value || connectorsView.value || mcpView.value || filesView.value) terminalView.value = false;
});

window.addEventListener("popstate", () => {
  if (view.value !== "app") return;
  const params = new URL(location.href).searchParams;
  const on = params.get("view") === "terminal" && !params.get("c") && !params.get("b") && terminalEnabled.value;
  terminalView.value = on;
  if (on) activeTerminalId.value = pickTerminal(terminalList.value, params.get("t"));
});

// ---------------------------------------------------------------------------
// Computer

/** Loads the computer's state. A 404 means the server doesn't have the feature. */
export async function refreshComputer(): Promise<ComputerState | null> {
  try {
    const s = await api<ComputerState>("GET", "/api/computer");
    computerState.value = s;
    return s;
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) computerState.value = null;
    return computerState.value;
  }
}

/** Turns the computer on or off. The answer says "starting" or "saving"; progress arrives over the socket. */
export async function setComputerPower(on: boolean): Promise<void> {
  if (computerBusy.value) return;
  computerBusy.value = true;
  try {
    computerState.value = await api<ComputerState>("POST", "/api/computer/power", { on });
  } catch (err) {
    showToast(err instanceof Error ? err.message : "Couldn't change the computer's power.", "error");
    await refreshComputer();
  } finally {
    computerBusy.value = false;
  }
}

/** Opens the Computer page. */
export function openComputer(opts?: { replace?: boolean }) {
  const prev = activeId.value;
  if (prev) send({ type: "unsubscribe", conversationId: prev });
  activeId.value = null;
  activeBotId.value = null;
  connectorsView.value = false;
  mcpView.value = false;
  filesView.value = false;
  terminalView.value = false;
  computerView.value = true;
  sidebarOpen.value = false;
  const url = new URL(location.href);
  url.searchParams.delete("c");
  url.searchParams.delete("b");
  url.searchParams.delete("t");
  url.searchParams.set("view", "computer");
  if (opts?.replace) history.replaceState(null, "", url);
  else history.pushState(null, "", url);
  void refreshComputer();
}

// Any other page closes the Computer page.
effect(() => {
  if (activeId.value || activeBotId.value || connectorsView.value || mcpView.value || filesView.value || terminalView.value) computerView.value = false;
});

window.addEventListener("popstate", () => {
  if (view.value !== "app") return;
  const params = new URL(location.href).searchParams;
  computerView.value = params.get("view") === "computer" && !params.get("c") && !params.get("b") && computerState.value?.enabled === true;
});
