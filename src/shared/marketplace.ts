import type { MarketplaceEntry, MarketplaceField, McpServer, McpServerInput } from "./protocol.ts";

// Helpers for the MCP marketplace that the server and the UI share. They have no I/O.

/** The categories of the curated catalog, in the order the UI shows them. */
export const CATEGORIES = ["Developer", "Docs and search", "Productivity", "Data", "Web", "Utilities"] as const;

/** Names a custom server can't take. The server checks too; this lets the form warn first. */
export const RESERVED_SERVER_NAMES = ["bot", "gmail", "gcalendar", "gdrive", "github", "exa"];

const ARG_PLACEHOLDER = /^\{arg:(.+)\}$/;

/** The placeholder item that stands for an "arg" field's value in a template's `args`. */
export function argPlaceholder(key: string): string {
  return `{arg:${key}}`;
}

function wrap(field: MarketplaceField, value: string): string {
  return `${field.prefix ?? ""}${value}${field.suffix ?? ""}`;
}

/** Returns what the form shows first for a field. */
export function initialValues(entry: MarketplaceEntry): Record<string, string> {
  return Object.fromEntries(entry.fields.map((f) => [fieldId(f), f.default ?? ""]));
}

/** A key that's unique across kinds, because an env var and a header can share a name. */
export function fieldId(f: Pick<MarketplaceField, "kind" | "key">): string {
  return `${f.kind}:${f.key}`;
}

/** Returns the labels of required fields that have no value. */
export function missingRequired(entry: MarketplaceEntry, values: Record<string, string>): string[] {
  return entry.fields.filter((f) => f.required && !(values[fieldId(f)] ?? "").trim()).map((f) => f.label);
}

/** Replaces the "{arg:key}" items. A blank optional value drops the item and the flag before it. */
export function fillArgs(args: string[], fields: MarketplaceField[], values: Record<string, string>): string[] {
  const out: string[] = [];
  for (const item of args) {
    const m = ARG_PLACEHOLDER.exec(item);
    if (!m) {
      out.push(item);
      continue;
    }
    const field = fields.find((f) => f.kind === "arg" && f.key === m[1]);
    const value = field ? (values[fieldId(field)] ?? "").trim() : "";
    if (field && value) {
      out.push(wrap(field, value));
    } else if (field?.flag && out[out.length - 1] === field.flag) {
      out.pop();
    }
  }
  return out;
}

/** Turns an entry and the values a person typed into the body of `POST /api/mcp-servers`. */
export function buildInput(entry: MarketplaceEntry, values: Record<string, string>, label: string, name: string): McpServerInput {
  const t = entry.template;
  const env: Record<string, string> = {};
  const headers: Record<string, string> = { ...t.headers };
  for (const f of entry.fields) {
    const v = (values[fieldId(f)] ?? "").trim();
    if (!v) continue;
    if (f.kind === "env") env[f.key] = wrap(f, v);
    else if (f.kind === "header") headers[f.key] = wrap(f, v);
  }
  const input: McpServerInput = { label, name, transport: t.transport };
  if (t.transport === "stdio") {
    input.command = t.command ?? "";
    input.args = fillArgs(t.args ?? [], entry.fields, values);
    if (Object.keys(env).length > 0) input.env = env;
    input.auth = "none";
  } else {
    input.url = t.url ?? "";
    const hasHeaders = Object.keys(headers).length > 0;
    input.auth = hasHeaders ? "headers" : t.auth === "headers" ? "none" : t.auth;
    if (hasHeaders) input.headers = headers;
  }
  return input;
}

/** The package an `npx`, `bunx`, or `uvx` command runs, without its version. */
export function packageToken(args: string[]): string | null {
  const first = args.find((a) => !a.startsWith("-") && !ARG_PLACEHOLDER.test(a));
  if (!first) return null;
  const at = first.lastIndexOf("@");
  return at > 0 ? first.slice(0, at) : first;
}

function normalizeUrl(raw: string): string {
  try {
    const u = new URL(raw);
    return `${u.protocol}//${u.host.toLowerCase()}${u.pathname.replace(/\/+$/, "")}${u.search}`;
  } catch {
    return raw;
  }
}

/** Finds the installed server that matches an entry by address, or by package for a local one. */
export function installedServer(entry: MarketplaceEntry, servers: McpServer[]): McpServer | undefined {
  const t = entry.template;
  if (t.transport === "stdio") {
    const token = packageToken(t.args ?? []);
    return token ? servers.find((s) => s.transport === "stdio" && packageToken(s.args) === token) : undefined;
  }
  if (!t.url) return undefined;
  const want = normalizeUrl(t.url);
  return servers.find((s) => s.transport !== "stdio" && s.url !== null && normalizeUrl(s.url) === want);
}

/** A slug for the add form's name field, from the entry's suggested one. */
export function freeSlug(base: string, taken: Iterable<string>): string {
  const used = new Set(taken);
  if (!used.has(base)) return base;
  for (let i = 2; i < 100; i++) {
    const next = `${base.slice(0, 36)}-${i}`;
    if (!used.has(next)) return next;
  }
  return base;
}
