import { computed, effect, signal } from "@preact/signals";
import type {
  Account,
  AccountState,
  Approval,
  ClientMessage,
  Conversation,
  EffortLevel,
  ThinkingDisplay,
  ModelOption,
  ServerMessage,
  SessionInfo,
  StoredEvent,
} from "../../src/shared/protocol.ts";
import { api, setUnauthorizedHandler } from "./api.ts";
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
export const drafts = new Map<string, string>();

export const activeConv = computed(() => conversations.value.find((c) => c.id === activeId.value) ?? null);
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
    case "conversation":
      upsertConversation(m.conversation);
      break;
    case "accounts":
      accounts.value = m.accounts;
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
    const [convs, apprs, accts] = await Promise.all([
      api<Conversation[]>("GET", `/api/conversations${showArchived.value ? "?archived=1" : ""}`),
      api<Approval[]>("GET", "/api/approvals"),
      api<AccountState[]>("GET", "/api/accounts"),
    ]);
    conversations.value = convs;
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

export function selectConversation(id: string | null, opts?: { replace?: boolean }) {
  const prev = activeId.value;
  if (prev === id) {
    sidebarOpen.value = false;
    return;
  }
  if (prev) send({ type: "unsubscribe", conversationId: prev });
  activeId.value = id;
  sidebarOpen.value = false;
  const url = new URL(location.href);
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

export async function newConversation(opts?: { quiet?: boolean }): Promise<Conversation | null> {
  const cur = activeConv.value;
  try {
    const c = await api<Conversation>(
      "POST",
      "/api/conversations",
      cur ? { account: cur.account, model: cur.model, effort: cur.effort ?? undefined, thinkingDisplay: cur.thinkingDisplay } : {},
    );
    upsertConversation(c);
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

export async function patchConversation(id: string, patch: { title?: string; pinned?: boolean; archived?: boolean }) {
  try {
    const c = await api<Conversation>("PATCH", `/api/conversations/${id}`, patch);
    upsertConversation(c);
    if (patch.archived && activeId.value === id && !showArchived.value) selectConversation(null);
  } catch (e) {
    showToast(`Couldn't update the conversation. ${(e as Error).message}`, "error");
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
  const wanted = new URL(location.href).searchParams.get("c");
  const list = conversations.value;
  const pick = (wanted && list.find((c) => c.id === wanted)) || (matchMedia("(min-width: 900px)").matches ? list[0] : null);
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
  const id = new URL(location.href).searchParams.get("c");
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
