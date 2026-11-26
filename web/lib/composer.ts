import { signal } from "@preact/signals";
import type { Attachment, CommandOption, EffortLevel, FileSuggestion } from "../../src/shared/protocol.ts";
import { api } from "./api.ts";
import {
  activeConv,
  activeId,
  models,
  newConversation,
  setEffort,
  setModel,
  setThinkingDisplay,
  showToast,
  switchAccount,
} from "./store.ts";

// ---------------------------------------------------------------- uploads

export interface Upload {
  key: string; // local ID
  name: string;
  size: number;
  mime: string;
  kind: "image" | "file";
  progress: number; // 0..1
  status: "uploading" | "done" | "error";
  att?: Attachment;
  preview?: string; // blob: URL for images
  error?: string;
  xhr?: XMLHttpRequest;
}

/** Uploads waiting to be sent, by composer key (a conversation ID, or "new"). */
export const uploads = signal<Record<string, Upload[]>>({});
export const dragging = signal(false);

export const composerKey = () => activeId.value ?? "new";

function patch(ck: string, key: string, p: Partial<Upload>) {
  const list = uploads.value[ck];
  if (!list) return;
  uploads.value = { ...uploads.value, [ck]: list.map((u) => (u.key === key ? { ...u, ...p } : u)) };
}

function startUpload(ck: string, convId: string, file: File) {
  const key = crypto.randomUUID();
  const isImage = file.type.startsWith("image/");
  const up: Upload = {
    key,
    name: file.name || (isImage ? "image.png" : "file"),
    size: file.size,
    mime: file.type || "application/octet-stream",
    kind: isImage ? "image" : "file",
    progress: 0,
    status: "uploading",
    preview: isImage ? URL.createObjectURL(file) : undefined,
  };
  const xhr = new XMLHttpRequest();
  up.xhr = xhr;
  uploads.value = { ...uploads.value, [ck]: [...(uploads.value[ck] ?? []), up] };
  xhr.open("POST", `/api/uploads?conversationId=${encodeURIComponent(convId)}`);
  xhr.withCredentials = true;
  xhr.upload.onprogress = (e) => {
    if (e.lengthComputable) patch(ck, key, { progress: e.loaded / e.total });
  };
  xhr.onload = () => {
    if (xhr.status >= 200 && xhr.status < 300) {
      try {
        patch(ck, key, { status: "done", progress: 1, att: JSON.parse(xhr.responseText) as Attachment });
        return;
      } catch {
        /* fall through */
      }
    }
    let msg = `Upload failed (${xhr.status})`;
    try {
      msg = (JSON.parse(xhr.responseText) as { error?: string }).error ?? msg;
    } catch {
      /* not JSON */
    }
    patch(ck, key, { status: "error", error: msg });
  };
  xhr.onerror = () => patch(ck, key, { status: "error", error: "Upload failed" });
  xhr.onabort = () => {};
  const fd = new FormData();
  fd.append("file", file, up.name);
  xhr.send(fd);
}

/** Upload files for the open conversation, starting one first if none is open. */
export async function addFiles(files: File[]) {
  if (!files.length) return;
  let convId = activeId.value;
  if (!convId) convId = (await newConversation())?.id ?? null;
  if (!convId) return;
  for (const f of files) startUpload(convId, convId, f);
}

export function removeUpload(ck: string, key: string) {
  const list = uploads.value[ck] ?? [];
  const u = list.find((x) => x.key === key);
  u?.xhr?.abort();
  if (u?.preview) URL.revokeObjectURL(u.preview);
  uploads.value = { ...uploads.value, [ck]: list.filter((x) => x.key !== key) };
}

export function clearUploads(ck: string) {
  const list = uploads.value[ck] ?? [];
  for (const u of list) if (u.preview) setTimeout(() => URL.revokeObjectURL(u.preview!), 5000);
  const next = { ...uploads.value };
  delete next[ck];
  uploads.value = next;
}

// ----------------------------------------------------- drafts and history

const ls = {
  get(k: string): string | null {
    try {
      return localStorage.getItem(k);
    } catch {
      return null;
    }
  },
  set(k: string, v: string | null) {
    try {
      if (v === null) localStorage.removeItem(k);
      else localStorage.setItem(k, v);
    } catch {
      /* storage blocked */
    }
  },
};

export const draftLoad = (key: string) => ls.get(`cb.draft.${key}`) ?? "";
export const draftSave = (key: string, text: string) => ls.set(`cb.draft.${key}`, text ? text : null);

export function histGet(key: string): string[] {
  try {
    const v = JSON.parse(ls.get(`cb.hist.${key}`) ?? "[]") as unknown;
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}
export function histPush(key: string, text: string) {
  const h = histGet(key).filter((x) => x !== text);
  h.push(text);
  ls.set(`cb.hist.${key}`, JSON.stringify(h.slice(-50)));
}

// ------------------------------------------------------ @ and / lookups

export async function fetchFiles(q: string, signal: AbortSignal): Promise<FileSuggestion[]> {
  const res = await fetch(`/api/files?q=${encodeURIComponent(q)}`, { credentials: "same-origin", signal });
  if (!res.ok) return [];
  return (await res.json()) as FileSuggestion[];
}

export const APP_COMMANDS: CommandOption[] = [
  { name: "new", description: "Start a new conversation", source: "app" },
  { name: "clear", description: "Start a fresh conversation; this one stays in the list", source: "app" },
  { name: "model", description: "Change the model", argumentHint: "<name>", source: "app" },
  { name: "effort", description: "Set the effort level", argumentHint: "low | medium | high | xhigh | max | default", source: "app" },
  { name: "thinking", description: "Show or hide thinking summaries", argumentHint: "on | off", source: "app" },
  { name: "account", description: "Switch to the personal or work account", argumentHint: "personal | work", source: "app" },
];
const appNames = new Set(APP_COMMANDS.map((c) => c.name));

const cmdCache = new Map<string, CommandOption[]>();
export async function loadCommands(convId: string | null): Promise<CommandOption[]> {
  const k = convId ?? "";
  const hit = cmdCache.get(k);
  if (hit) return hit;
  let server: CommandOption[] = [];
  try {
    server = await api<CommandOption[]>("GET", `/api/commands${convId ? `?conversationId=${encodeURIComponent(convId)}` : ""}`);
  } catch {
    /* fall back to the local ones */
  }
  const merged = [...APP_COMMANDS, ...server.filter((c) => !appNames.has(c.name))];
  cmdCache.set(k, merged);
  return merged;
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9.]/g, "");

/** Run an "app" slash command in the UI. Returns false when the text is not one. */
export function runAppCommand(raw: string): boolean {
  const m = /^\/(\S+)(?:\s+([\s\S]*))?$/.exec(raw.trim());
  if (!m || !appNames.has(m[1]!)) return false;
  const name = m[1]!;
  const arg = (m[2] ?? "").trim();
  if (name === "new" || name === "clear") {
    void newConversation().then((c) => c && showToast("Started a new conversation."));
    return true;
  }
  const conv = activeConv.value;
  if (!conv) {
    showToast("Open a conversation first.", "error");
    return true;
  }
  if (name === "model") {
    const list = models.value[conv.account] ?? [];
    const want = norm(arg);
    const hit = want && (list.find((o) => [o.value, o.label, o.resolved ?? ""].some((x) => norm(x) === want)) ?? list.find((o) => norm(o.label).includes(want) || norm(o.value).startsWith(want)));
    if (hit) {
      setModel(hit.value);
      showToast(`Model set to ${hit.label}.`);
    } else showToast(arg ? `No model matches “${arg}”.` : `Usage: /model sonnet`, "error");
  } else if (name === "effort") {
    const cur = list(conv.account).find((o) => o.value === conv.model || o.resolved === conv.model);
    const lv = arg.toLowerCase();
    if (lv === "default" || lv === "") {
      if (lv === "") showToast("Usage: /effort high", "error");
      else setEffort(null);
    } else if (cur && cur.effortLevels.includes(lv as EffortLevel)) setEffort(lv as EffortLevel);
    else showToast(cur?.effortLevels.length ? `Pick one of: ${cur.effortLevels.join(", ")}.` : "This model has no effort setting.", "error");
  } else if (name === "thinking") {
    const a = arg.toLowerCase();
    if (["on", "show", "summarized"].includes(a)) setThinkingDisplay("summarized");
    else if (["off", "hide", "omitted"].includes(a)) setThinkingDisplay("omitted");
    else showToast("Usage: /thinking on, or /thinking off", "error");
  } else if (name === "account") {
    const a = arg.toLowerCase();
    if (a === "personal" || a === "work") {
      if (a !== conv.account) switchAccount(a);
    } else showToast("Usage: /account personal, or /account work", "error");
  }
  return true;
}

function list(account: "personal" | "work") {
  return models.value[account] ?? [];
}
