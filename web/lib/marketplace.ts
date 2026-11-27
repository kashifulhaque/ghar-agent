import { signal } from "@preact/signals";
import type { MarketplaceEntry, MarketplaceResult, McpServer, McpServerInput } from "../../src/shared/protocol.ts";
import { api } from "./api.ts";
import { connectMcpServer, createMcpServer, updateMcpServer } from "./mcp.ts";
import { showToast } from "./store.ts";

export const mktQuery = signal("");
/** null shows every category. A category limits results to the curated catalog. */
export const mktCategory = signal<string | null>(null);
export const mktResult = signal<MarketplaceResult | null>(null);
export const mktLoading = signal(false);
export const mktError = signal<string | null>(null);
/** The entry whose add sheet is open. */
export const mktInstall = signal<MarketplaceEntry | null>(null);

let seq = 0;
let timer: ReturnType<typeof setTimeout> | undefined;

function params(cursor?: string | null): string {
  const p = new URLSearchParams();
  if (mktQuery.value.trim()) p.set("q", mktQuery.value.trim());
  if (mktCategory.value) p.set("category", mktCategory.value);
  if (cursor) p.set("cursor", cursor);
  return p.toString();
}

/** Searches now, or after a short pause while the person is still typing. */
export function searchMarketplace(delayMs = 0) {
  clearTimeout(timer);
  const run = async () => {
    const mine = ++seq;
    mktLoading.value = true;
    mktError.value = null;
    try {
      const r = await api<MarketplaceResult>("GET", `/api/mcp-marketplace?${params()}`);
      if (mine === seq) mktResult.value = r;
    } catch (e) {
      if (mine === seq) mktError.value = (e as Error).message;
    } finally {
      if (mine === seq) mktLoading.value = false;
    }
  };
  if (delayMs > 0) timer = setTimeout(run, delayMs);
  else void run();
}

/** Appends the next page of registry results. */
export async function loadMoreMarketplace() {
  const current = mktResult.value;
  if (!current?.nextCursor || mktLoading.value) return;
  const mine = ++seq;
  mktLoading.value = true;
  try {
    const r = await api<MarketplaceResult>("GET", `/api/mcp-marketplace?${params(current.nextCursor)}`);
    if (mine !== seq) return;
    const have = new Set(current.entries.map((e) => e.id));
    mktResult.value = {
      entries: [...current.entries, ...r.entries.filter((e) => !have.has(e.id))],
      nextCursor: r.nextCursor,
      registryError: r.registryError ?? current.registryError,
    };
  } catch (e) {
    showToast(`Couldn't load more. ${(e as Error).message}`, "error");
  } finally {
    if (mine === seq) mktLoading.value = false;
  }
}

/**
 * Adds a server from the form's input. The server checks it before it answers. A server that then
 * needs sign in goes straight to its consent page. Returns true when the server was added.
 */
export async function addFromMarketplace(input: McpServerInput): Promise<boolean> {
  let s: McpServer | null = await createMcpServer(input);
  if (!s) return false;
  // The registry doesn't say which remote servers use OAuth. A 401 on a server with no auth means it probably does.
  if (s.status === "needs_auth" && s.auth === "none" && s.transport !== "stdio") {
    const upgraded = await updateMcpServer(s.id, { auth: "oauth" });
    if (upgraded) s = upgraded;
  }
  if (s.status === "needs_auth" && s.auth === "oauth") {
    showToast(`Added ${s.label}. Sign in to finish.`);
    await connectMcpServer(s.id);
  } else if (s.status === "ok") {
    showToast(`Added ${s.label}. ${s.tools.length === 1 ? "1 tool" : `${s.tools.length} tools`}.`);
  } else if (s.status === "needs_auth") {
    showToast(`Added ${s.label}, but it needs credentials. Edit it to set them.`, "error");
  } else {
    showToast(`Added ${s.label}, but the check failed. ${s.error ?? ""}`.trim(), "error");
  }
  return true;
}
