import type { MarketplaceEntry, MarketplaceField, MarketplaceResult, MarketplaceTemplate } from "../shared/protocol.ts";
import { argPlaceholder, packageToken } from "../shared/marketplace.ts";
import { CATALOG, type CatalogEntry } from "./catalog.ts";

export const REGISTRY_URL = "https://registry.modelcontextprotocol.io";
export const REGISTRY_TTL_MS = 5 * 60 * 1000;
export const REGISTRY_TIMEOUT_MS = 8_000;
const REGISTRY_PAGE = 30;
const CACHE_MAX = 50;
const MAX_QUERY = 100;
const MAX_FIELDS = 8;
const OFFICIAL_META = "io.modelcontextprotocol.registry/official";

// ---------------------------------------------------------------- registry shapes (the parts we read)

interface RegistryVariable {
  description?: string;
  isRequired?: boolean;
  isSecret?: boolean;
  default?: string;
}

interface RegistryInput extends RegistryVariable {
  name?: string;
  value?: string;
  valueHint?: string;
  variables?: Record<string, RegistryVariable>;
}

interface RegistryArgument extends RegistryInput {
  type?: "positional" | "named";
  isRepeated?: boolean;
}

interface RegistryRemote {
  type?: string;
  url?: string;
  headers?: RegistryInput[];
  variables?: Record<string, RegistryVariable>;
}

interface RegistryPackage {
  registryType?: string;
  identifier?: string;
  version?: string;
  runtimeHint?: string;
  transport?: { type?: string };
  packageArguments?: RegistryArgument[];
  runtimeArguments?: RegistryArgument[];
  environmentVariables?: RegistryInput[];
}

export interface RegistryServer {
  name?: string;
  title?: string;
  description?: string;
  websiteUrl?: string;
  repository?: { url?: string };
  remotes?: RegistryRemote[];
  packages?: RegistryPackage[];
}

export interface RegistryItem {
  server: RegistryServer;
  _meta?: Record<string, { status?: string } | undefined>;
}

export interface RegistryPage {
  servers: RegistryItem[];
  nextCursor: string | null;
  /** True when the registry didn't answer and this page came from an older cache entry. */
  stale: boolean;
}

// ---------------------------------------------------------------- mapping

function clean(text: unknown, max: number): string {
  const s = typeof text === "string" ? text.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim() : "";
  return s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s;
}

function httpsUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  try {
    const u = new URL(raw.replace(/\.git$/, ""));
    return u.protocol === "https:" && !u.username && !u.password ? u.href : null;
  } catch {
    return null;
  }
}

/** "io.github.upstash/context7" -> "github.com/upstash"; "app.linear/linear" -> "linear.app". */
export function publisherOf(registryName: string): string {
  const ns = registryName.split("/")[0] ?? registryName;
  if (ns.startsWith("io.github.")) return `github.com/${ns.slice("io.github.".length)}`;
  return ns.split(".").reverse().join(".");
}

function slugOf(text: string): string {
  const slug = text
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/_{2,}/g, "_")
    .replace(/-{2,}/g, "-")
    .replace(/^[-_]+|[-_]+$/g, "")
    .slice(0, 30)
    .replace(/[-_]+$/g, "");
  return slug || "server";
}

const NPM_NAME = /^(@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/i;
const PYPI_NAME = /^[a-z0-9][a-z0-9._-]*$/i;
const VERSION = /^[A-Za-z0-9][A-Za-z0-9.+_-]*$/;

class Unsupported extends Error {}

interface Wrapped {
  prefix?: string;
  suffix?: string;
  variable?: RegistryVariable;
}

/** Splits "Bearer {token}" into its text and variable. Throws when it has more than one variable. */
function parseValue(input: RegistryInput): Wrapped | null {
  if (input.value === undefined) return null;
  const found = [...input.value.matchAll(/\{([^{}]+)\}/g)];
  if (found.length === 0) return null;
  if (found.length > 1) throw new Unsupported("Needs several values combined into one, which this form can't build.");
  const m = found[0]!;
  const out: Wrapped = { prefix: input.value.slice(0, m.index), suffix: input.value.slice(m.index! + m[0].length) };
  const variable = input.variables?.[m[1]!];
  if (variable) out.variable = variable;
  return out;
}

function fieldFrom(kind: MarketplaceField["kind"], key: string, input: RegistryInput, defaults: { required: boolean }): MarketplaceField {
  const wrapped = parseValue(input);
  const v = wrapped?.variable;
  const f: MarketplaceField = {
    kind,
    key,
    label: clean(input.valueHint ?? key.replace(/^-+/, ""), 60) || key,
    help: clean(v?.description ?? input.description, 200),
    secret: Boolean(v?.isSecret ?? input.isSecret),
    required: Boolean(v?.isRequired ?? input.isRequired ?? defaults.required),
  };
  const dflt = v?.default ?? input.default ?? (wrapped ? undefined : input.value);
  if (dflt !== undefined && dflt !== "") f.default = clean(dflt, 500);
  if (wrapped?.prefix) f.prefix = wrapped.prefix;
  if (wrapped?.suffix) f.suffix = wrapped.suffix;
  return f;
}

/** Splits headers into fixed ones, which need no input, and fields the person fills in. */
function mapHeaders(headers: RegistryInput[] | undefined): { fixed: Record<string, string>; fields: MarketplaceField[] } {
  const fixed: Record<string, string> = {};
  const fields: MarketplaceField[] = [];
  for (const h of headers ?? []) {
    const name = h.name;
    if (!name || !/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/.test(name)) throw new Unsupported("A header name isn't valid.");
    if (h.value !== undefined && !/\{[^{}]+\}/.test(h.value) && h.value !== "") {
      fixed[name] = h.value;
      continue;
    }
    // A header whose value is a template with a variable, such as "Bearer {key}", is a credential the person must supply.
    fields.push(fieldFrom("header", name, h, { required: parseValue(h) !== null }));
  }
  return { fixed, fields };
}

function mapRemote(r: RegistryRemote): { template: MarketplaceTemplate; fields: MarketplaceField[] } {
  const url = httpsUrl(r.url);
  if (!url) throw new Unsupported("The address isn't a valid https URL.");
  if (/\{[^{}]+\}/.test(r.url ?? "")) throw new Unsupported("The address has placeholders this form can't fill in.");
  const { fixed, fields } = mapHeaders(r.headers);
  const needsHeaders = fields.some((f) => f.required) || Object.keys(fixed).length > 0;
  const template: MarketplaceTemplate = { transport: r.type === "sse" ? "sse" : "http", url, auth: needsHeaders ? "headers" : "none" };
  if (Object.keys(fixed).length > 0) template.headers = fixed;
  return { template, fields };
}

function mapPackageArgs(args: RegistryArgument[] | undefined, fields: MarketplaceField[]): string[] {
  const out: string[] = [];
  let n = 0;
  for (const a of args ?? []) {
    const wrapped = parseValue(a);
    const literal = a.value !== undefined && !wrapped && a.value !== "";
    const flag = a.type === "named" ? a.name : undefined;
    if (a.type === "named" && (!flag || !flag.startsWith("-"))) throw new Unsupported("An argument name isn't valid.");
    if (literal) {
      if (flag) out.push(flag);
      out.push(a.value!);
      continue;
    }
    // Without a value, a default, or a hint, an optional argument is one the person doesn't need.
    if (!wrapped && !a.isRequired && a.default === undefined && !a.valueHint) continue;
    const key = `a${n++}`;
    const f = fieldFrom("arg", key, { ...a, valueHint: a.valueHint ?? (flag ? flag.replace(/^-+/, "") : "Argument") }, { required: false });
    if (flag) f.flag = flag;
    fields.push(f);
    if (flag) out.push(flag);
    out.push(argPlaceholder(key));
  }
  return out;
}

function mapPackage(p: RegistryPackage): { template: MarketplaceTemplate; fields: MarketplaceField[] } {
  const type = p.registryType;
  if (type === "oci") throw new Unsupported("Runs in a container, which this app doesn't use yet.");
  if (type !== "npm" && type !== "pypi") throw new Unsupported(`Runs from a ${clean(type, 20) || "package"} package, which isn't supported yet.`);
  if (p.transport?.type !== "stdio") throw new Unsupported("Runs as a separate network service, which isn't supported yet.");
  const id = p.identifier ?? "";
  if (!(type === "npm" ? NPM_NAME : PYPI_NAME).test(id)) throw new Unsupported("The package name isn't valid.");
  if ((p.runtimeArguments ?? []).some((a) => a.isRequired)) throw new Unsupported("Needs runtime options this form can't set.");
  const version = p.version && p.version !== "latest" && VERSION.test(p.version) ? p.version : null;
  const pinned = version ? `${id}@${version}` : id;
  const fields: MarketplaceField[] = [];
  const rest = mapPackageArgs(p.packageArguments, fields);
  for (const e of p.environmentVariables ?? []) {
    if (!e.name || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(e.name)) throw new Unsupported("An environment variable name isn't valid.");
    fields.push(fieldFrom("env", e.name, e, { required: false }));
  }
  // Runtime arguments are skipped on purpose: they go before the package name, where a flag such as
  // `npx -c` would run arbitrary text. Only the runner's own `-y` is added.
  const runner = type === "npm" ? (p.runtimeHint === "bunx" ? "bunx" : "npx") : "uvx";
  const args = runner === "npx" ? ["-y", pinned, ...rest] : [pinned, ...rest];
  return { template: { transport: "stdio", command: runner, args, auth: "none" }, fields };
}

/** Maps one registry server to a marketplace entry. An entry the app can't install comes back unavailable with a reason. */
export function mapRegistryServer(server: RegistryServer): MarketplaceEntry | null {
  const registryName = clean(server.name, 200);
  if (!registryName) return null;
  const tail = registryName.includes("/") ? registryName.slice(registryName.indexOf("/") + 1) : registryName;
  const base = {
    id: registryName,
    source: "registry" as const,
    name: clean(server.title, 60) || clean(tail, 60),
    slug: slugOf(tail),
    publisher: publisherOf(registryName),
    description: clean(server.description, 300),
    category: "Community",
    homepage: httpsUrl(server.websiteUrl) ?? httpsUrl(server.repository?.url),
    runnerNote: null,
  };

  const remotes = server.remotes ?? [];
  const candidates: (() => { template: MarketplaceTemplate; fields: MarketplaceField[] })[] = [
    ...remotes.filter((r) => r.type === "streamable-http").map((r) => () => mapRemote(r)),
    ...remotes.filter((r) => r.type === "sse").map((r) => () => mapRemote(r)),
    ...(server.packages ?? []).map((p) => () => mapPackage(p)),
  ];
  let reason = "This entry has no remote address or package this app can run.";
  for (const attempt of candidates) {
    try {
      const { template, fields } = attempt();
      return { ...base, template, fields: fields.slice(0, MAX_FIELDS), available: true, unavailableHint: null };
    } catch (e) {
      if (!(e instanceof Unsupported)) throw e;
      reason = e.message;
    }
  }
  return {
    ...base,
    template: { transport: "stdio", command: "", args: [], auth: "none" },
    fields: [],
    available: false,
    unavailableHint: reason,
  };
}

// ---------------------------------------------------------------- runners

export interface Runners {
  npx: boolean;
  bunx: boolean;
  uvx: boolean;
}

/** Looks up the runners on the server's PATH, which is the PATH a local MCP server starts with. */
export function detectRunners(which: (cmd: string) => string | null = (c) => Bun.which(c)): Runners {
  return { npx: !!which("npx"), bunx: !!which("bunx"), uvx: !!which("uvx") };
}

/** Checks that this server can start an entry, and swaps in `bunx` for a missing `npx`. */
export function applyRunners<T extends MarketplaceEntry>(entry: T, runners: Runners): T {
  const t = entry.template;
  if (!entry.available || t.transport !== "stdio") return entry;
  if (t.command === "npx" && !runners.npx) {
    if (runners.bunx) {
      const args = (t.args ?? []).filter((a) => a !== "-y");
      return { ...entry, template: { ...t, command: "bunx", args }, runnerNote: "Runs through bunx because npx isn't installed on this server." };
    }
    return { ...entry, available: false, unavailableHint: "Needs npx (Node.js) or bunx on this server, and neither is installed." };
  }
  if (t.command === "bunx" && !runners.bunx) {
    if (runners.npx) return { ...entry, template: { ...t, command: "npx", args: ["-y", ...(t.args ?? [])] } };
    return { ...entry, available: false, unavailableHint: "Needs bunx or npx on this server, and neither is installed." };
  }
  if (t.command === "uvx" && !runners.uvx) {
    return { ...entry, available: false, unavailableHint: "Needs uvx on this server. Install uv (docs.astral.sh/uv), then search again." };
  }
  return entry;
}

// ---------------------------------------------------------------- registry client with cache

export interface RegistryClientOptions {
  fetch?: typeof fetch;
  baseUrl?: string;
  ttlMs?: number;
  timeoutMs?: number;
  now?: () => number;
}

interface CacheItem {
  at: number;
  page: Omit<RegistryPage, "stale">;
}

/** Reads the official registry, with a short cache, a timeout, and a fallback to older results when it fails. */
export class RegistryClient {
  private fetchFn: typeof fetch;
  private baseUrl: string;
  private ttlMs: number;
  private timeoutMs: number;
  private now: () => number;
  private cache = new Map<string, CacheItem>();
  private inflight = new Map<string, Promise<Omit<RegistryPage, "stale">>>();

  constructor(opts: RegistryClientOptions = {}) {
    this.fetchFn = opts.fetch ?? fetch;
    this.baseUrl = opts.baseUrl ?? REGISTRY_URL;
    this.ttlMs = opts.ttlMs ?? REGISTRY_TTL_MS;
    this.timeoutMs = opts.timeoutMs ?? REGISTRY_TIMEOUT_MS;
    this.now = opts.now ?? Date.now;
  }

  async search(q: string, cursor?: string | null): Promise<RegistryPage> {
    const params = new URLSearchParams({ limit: String(REGISTRY_PAGE), version: "latest" });
    if (q) params.set("search", q.slice(0, MAX_QUERY));
    if (cursor) params.set("cursor", cursor.slice(0, 300));
    const key = params.toString();

    const hit = this.cache.get(key);
    if (hit && this.now() - hit.at < this.ttlMs) return { ...hit.page, stale: false };

    let pending = this.inflight.get(key);
    if (!pending) {
      pending = this.load(key).finally(() => this.inflight.delete(key));
      this.inflight.set(key, pending);
    }
    try {
      const page = await pending;
      this.remember(key, page);
      return { ...page, stale: false };
    } catch (e) {
      if (hit) return { ...hit.page, stale: true };
      throw e;
    }
  }

  private remember(key: string, page: Omit<RegistryPage, "stale">) {
    this.cache.delete(key);
    this.cache.set(key, { at: this.now(), page });
    while (this.cache.size > CACHE_MAX) this.cache.delete(this.cache.keys().next().value as string);
  }

  private async load(query: string): Promise<Omit<RegistryPage, "stale">> {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), this.timeoutMs);
    try {
      const res = await this.fetchFn(`${this.baseUrl}/v0/servers?${query}`, { signal: ctl.signal, headers: { accept: "application/json" } });
      if (!res.ok) throw new Error(`The registry answered with status ${res.status}.`);
      const body = (await res.json()) as { servers?: unknown; metadata?: { nextCursor?: unknown } };
      if (!Array.isArray(body.servers)) throw new Error("The registry's answer wasn't in the expected format.");
      const servers = (body.servers as RegistryItem[]).filter((i) => {
        const status = i?._meta?.[OFFICIAL_META]?.status;
        return i?.server && status !== "deleted" && status !== "deprecated";
      });
      const next = body.metadata?.nextCursor;
      return { servers, nextCursor: typeof next === "string" && next ? next : null };
    } catch (e) {
      if (ctl.signal.aborted) throw new Error("The registry took too long to answer.");
      throw e;
    } finally {
      clearTimeout(timer);
    }
  }
}

// ---------------------------------------------------------------- ranking

/** Scores an entry for a query. 0 means some word of the query doesn't match anywhere. */
export function scoreEntry(e: Pick<MarketplaceEntry, "name" | "slug" | "publisher" | "description" | "category">, query: string): number {
  const tokens = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return 1;
  const name = e.name.toLowerCase();
  const words = name.split(/[^a-z0-9]+/);
  let total = 0;
  for (const t of tokens) {
    let s = 0;
    if (name === t) s = 100;
    else if (name.startsWith(t)) s = 60;
    else if (words.some((w) => w.startsWith(t))) s = 40;
    else if (name.includes(t)) s = 30;
    else if (e.slug.includes(t)) s = 20;
    else if (e.publisher.toLowerCase().includes(t)) s = 15;
    else if (e.category.toLowerCase().includes(t)) s = 10;
    else if (e.description.toLowerCase().includes(t)) s = 5;
    if (s === 0) return 0;
    total += s;
  }
  return total;
}

/** Keeps matching entries and orders them best first. A blank query keeps the given order. */
export function rankEntries<T extends Pick<MarketplaceEntry, "name" | "slug" | "publisher" | "description" | "category">>(entries: T[], query: string): T[] {
  if (!query.trim()) return entries;
  return entries
    .map((e, i) => ({ e, i, s: scoreEntry(e, query) }))
    .filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s || a.i - b.i)
    .map((x) => x.e);
}

// ---------------------------------------------------------------- the marketplace

export interface MarketplaceDeps {
  registry?: RegistryClient;
  runners?: () => Runners;
  runnersTtlMs?: number;
  now?: () => number;
}

export interface MarketplaceQuery {
  q?: string;
  category?: string;
  cursor?: string | null;
}

/** Curated matches first, then registry results mapped to the same shape. */
export class Marketplace {
  private registry: RegistryClient;
  private detect: () => Runners;
  private runnersTtlMs: number;
  private now: () => number;
  private runnersCache: { at: number; value: Runners } | null = null;

  constructor(deps: MarketplaceDeps = {}) {
    this.registry = deps.registry ?? new RegistryClient();
    this.detect = deps.runners ?? detectRunners;
    this.runnersTtlMs = deps.runnersTtlMs ?? 60_000;
    this.now = deps.now ?? Date.now;
  }

  private runners(): Runners {
    if (!this.runnersCache || this.now() - this.runnersCache.at > this.runnersTtlMs) this.runnersCache = { at: this.now(), value: this.detect() };
    return this.runnersCache.value;
  }

  async search(query: MarketplaceQuery): Promise<MarketplaceResult> {
    const q = (query.q ?? "").trim().slice(0, MAX_QUERY);
    const runners = this.runners();
    const toEntry = (c: CatalogEntry): MarketplaceEntry => ({ ...c, source: "curated", available: true, unavailableHint: null, runnerNote: null });

    const curatedAll = query.cursor ? [] : CATALOG.map(toEntry);
    const curated = rankEntries(
      query.category ? curatedAll.filter((e) => e.category === query.category) : curatedAll,
      q,
    ).map((e) => applyRunners(e, runners));

    // The registry is searched only with a query: its unfiltered list is mostly noise.
    if (query.category || (q.length < 2 && !query.cursor)) return { entries: curated, nextCursor: null, registryError: null };

    try {
      const page = await this.registry.search(q, query.cursor);
      const known = new Set(CATALOG.map((c) => c.template.url ?? packageToken(c.template.args ?? [])).filter(Boolean));
      const seen = new Set<string>();
      const mapped: MarketplaceEntry[] = [];
      for (const item of page.servers) {
        const e = mapRegistryServer(item.server);
        if (!e || seen.has(e.id)) continue;
        seen.add(e.id);
        const identity = e.template.url ?? packageToken(e.template.args ?? []);
        if (identity && known.has(identity)) continue;
        mapped.push(applyRunners(e, runners));
      }
      const scored = rankEntries(mapped, q);
      // Registry search also matches text we don't score, so keep those entries after the scored ones.
      const rest = mapped.filter((e) => !scored.includes(e));
      const ordered = [...scored, ...rest];
      const entries = [...ordered.filter((e) => e.available), ...ordered.filter((e) => !e.available)];
      return {
        entries: [...curated, ...entries],
        nextCursor: page.nextCursor,
        registryError: page.stale ? "The registry didn't answer. These results are from a few minutes ago." : null,
      };
    } catch (e) {
      return { entries: curated, nextCursor: null, registryError: `Couldn't reach the MCP registry. ${(e as Error).message}` };
    }
  }
}
