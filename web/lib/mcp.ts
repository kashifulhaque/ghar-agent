import type { McpServer, McpServerInput } from "../../src/shared/protocol.ts";
import { api } from "./api.ts";
import { mcpBusy, mcpServers, showToast } from "./store.ts";

/** Splits `mcp__notes__search` into the server's label and the tool, when the server is a custom one. */
export function parseMcpTool(tool: string): { label: string; icon: string; action: string } | null {
  const m = /^mcp__(.+?)__(.+)$/.exec(tool);
  const server = m ? mcpServers.value.find((s) => s.name === m[1]) : undefined;
  return m && server ? { label: server.label, icon: "plug", action: m[2]! } : null;
}

/** The status shown for a server, as the same tone classes the connectors use. */
export function mcpStatus(s: McpServer): { cls: string; short: string; text: string } {
  if (!s.enabled) return { cls: "stopped", short: "Off", text: "Off. It doesn't load." };
  if (s.status === "ok") return { cls: "done", short: "Working", text: s.tools.length === 1 ? "Working. 1 tool." : `Working. ${s.tools.length} tools.` };
  if (s.status === "needs_auth") return { cls: "waiting", short: "Sign in", text: s.auth === "oauth" ? "Needs sign in" : "Needs credentials" };
  if (s.status === "error") return { cls: "error", short: "Error", text: "Can't connect" };
  return { cls: "stopped", short: "Not checked", text: "Not checked yet" };
}

function upsert(s: McpServer) {
  const list = mcpServers.value;
  mcpServers.value = list.some((x) => x.id === s.id) ? list.map((x) => (x.id === s.id ? s : x)) : [...list, s];
}

/** Runs a request and tracks which server is busy. Failures show as a toast. */
async function mcpCall<T>(id: string, doing: string, what: string, fn: () => Promise<T>): Promise<T | null> {
  mcpBusy.value = { ...mcpBusy.value, [id]: doing };
  try {
    return await fn();
  } catch (e) {
    showToast(`Couldn't ${what}. ${(e as Error).message}`, "error");
    return null;
  } finally {
    const next = { ...mcpBusy.value };
    delete next[id];
    mcpBusy.value = next;
  }
}

/** Adds a server. The server checks it before it answers, so this can take a few seconds. */
export async function createMcpServer(input: McpServerInput): Promise<McpServer | null> {
  const s = await mcpCall("new", "save", "add the server", () => api<McpServer>("POST", "/api/mcp-servers", input));
  if (s) upsert(s);
  return s;
}

export async function updateMcpServer(id: string, patch: Partial<McpServerInput>): Promise<McpServer | null> {
  const s = await mcpCall(id, "save", "save the server", () => api<McpServer>("PATCH", `/api/mcp-servers/${id}`, patch));
  if (s) upsert(s);
  return s;
}

export async function checkMcpServer(id: string): Promise<McpServer | null> {
  const s = await mcpCall(id, "check", "check the server", () => api<McpServer>("POST", `/api/mcp-servers/${id}/check`));
  if (s) {
    upsert(s);
    if (s.status === "ok") showToast(`${s.label} works. ${s.tools.length === 1 ? "1 tool" : `${s.tools.length} tools`}.`);
    else showToast(`${s.label}: ${s.error ?? "the check failed."}`, "error");
  }
  return s;
}

/** Asks the server for the consent page, then goes there. */
export async function connectMcpServer(id: string) {
  const r = await mcpCall(id, "connect", "start the sign-in", () => api<{ url: string }>("POST", `/api/mcp-servers/${id}/connect`));
  if (r) location.href = r.url;
}

export async function deleteMcpServer(id: string): Promise<boolean> {
  const r = await mcpCall(id, "delete", "delete the server", () => api<{ ok: true }>("DELETE", `/api/mcp-servers/${id}`));
  if (r) mcpServers.value = mcpServers.value.filter((x) => x.id !== id);
  return !!r;
}

export async function setMcpToolApproval(id: string, tool: string, autoApprove: boolean) {
  const s = await mcpCall(id, `tool:${tool}`, "change the tool", () =>
    api<McpServer>("PUT", `/api/mcp-servers/${id}/tools/${encodeURIComponent(tool)}`, { autoApprove }),
  );
  if (s) upsert(s);
  return s;
}
