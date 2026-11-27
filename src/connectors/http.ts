// Shared helpers for the connector tool modules: an authenticated JSON request helper that maps
// failures to ConnectorAuthError and ConnectorApiError, text conversion, base64url, the RFC 2822
// builder for Gmail sends, and compact formatting.
import { type ConnectorContext, ConnectorApiError, ConnectorAuthError } from "./types.ts";

// ---- Requests ----

export interface RequestOptions {
  /** Service name used in error messages, for example "Gmail" or "GitHub". */
  service: string;
  method?: string;
  /** Sent as JSON when it's an object. A string or Uint8Array is sent as is. */
  body?: unknown;
  headers?: Record<string, string>;
  /** Query parameters. Entries that are undefined, null, or empty strings are skipped. An array repeats the key. */
  params?: Record<string, string | number | boolean | string[] | undefined | null>;
}

/** Appends query parameters to a URL. */
export function withParams(url: string, params?: RequestOptions["params"]): string {
  if (!params) return url;
  const u = new URL(url);
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === "") continue;
    if (Array.isArray(v)) for (const item of v) u.searchParams.append(k, item);
    else u.searchParams.set(k, String(v));
  }
  return u.toString();
}

interface ErrorInfo {
  message: string;
  reason: string;
  status: string;
}

/** Pulls the service's own error text out of a Google ({error: {...}}) or GitHub ({message}) body. */
function parseErrorBody(text: string): ErrorInfo {
  const info: ErrorInfo = { message: "", reason: "", status: "" };
  try {
    const j = JSON.parse(text) as Record<string, any>;
    if (typeof j.message === "string") info.message = j.message;
    const e = j.error;
    if (typeof e === "string") {
      info.message = typeof j.error_description === "string" ? `${e}: ${j.error_description}` : e;
    } else if (e && typeof e === "object") {
      info.message = String(e.message ?? "");
      info.status = String(e.status ?? "");
      const first = Array.isArray(e.errors) ? e.errors[0] : undefined;
      info.reason = String(first?.reason ?? "");
      const detail = Array.isArray(e.details) ? e.details.find((d: any) => d?.reason) : undefined;
      if (detail && !info.reason) info.reason = String(detail.reason);
    }
  } catch {
    info.message = text.slice(0, 300);
  }
  return info;
}

/** Maps a failed response to the error the model or the manager should see. */
export async function failFromResponse(service: string, res: Response): Promise<never> {
  const info = parseErrorBody(await res.text().catch(() => ""));
  const detail = info.message ? ` ${info.message}` : "";
  const reconnect = `Reconnect ${service} in the Connectors view.`;

  if (res.status === 401) {
    throw new ConnectorAuthError(`${service} rejected the access token.${detail} ${reconnect}`);
  }
  if (res.status === 403) {
    const retryAfter = res.headers.get("retry-after");
    const rateLimited =
      res.headers.get("x-ratelimit-remaining") === "0" ||
      /rate limit|quota/i.test(info.message) ||
      /ratelimit|quotaexceeded/i.test(info.reason);
    if (rateLimited) {
      throw new ConnectorApiError(
        `${service} rate limit reached. Retry in a minute${retryAfter ? ` (the service suggests ${retryAfter} seconds)` : ""}.`,
        403,
      );
    }
    const needed = res.headers.get("x-accepted-oauth-scopes");
    const missingScope =
      /insufficient (authentication scopes|permission)/i.test(info.message) ||
      /insufficientpermissions|scope_insufficient/i.test(info.reason) ||
      /resource not accessible|requires one of the following scopes|must have.*scope/i.test(info.message);
    if (missingScope) {
      throw new ConnectorApiError(
        `${service} denied the request because the connection lacks a permission${needed ? ` (needs one of: ${needed})` : ""}.${detail} ${reconnect} Approve every requested permission.`,
        403,
      );
    }
    throw new ConnectorApiError(`${service} denied the request (HTTP 403).${detail}`, 403);
  }
  if (res.status === 429 || res.status >= 500) {
    const retryAfter = res.headers.get("retry-after");
    throw new ConnectorApiError(
      `${service} is rate limiting or temporarily unavailable (HTTP ${res.status}). Retry in a minute${retryAfter ? ` (the service suggests ${retryAfter} seconds)` : ""}.`,
      res.status,
    );
  }
  throw new ConnectorApiError(`${service} returned HTTP ${res.status}.${detail}`, res.status);
}

/** Sends an authenticated request and returns the response when it's 2xx. */
export async function request(
  ctx: ConnectorContext,
  url: string,
  opts: RequestOptions,
): Promise<Response> {
  const token = await ctx.accessToken();
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    Accept: "application/json",
    ...opts.headers,
  };
  let body: BodyInit | undefined;
  if (opts.body !== undefined) {
    if (typeof opts.body === "string" || opts.body instanceof Uint8Array) {
      body = opts.body as BodyInit;
    } else {
      body = JSON.stringify(opts.body);
      headers["Content-Type"] ??= "application/json";
    }
  }
  let res: Response;
  try {
    res = await ctx.fetch(withParams(url, opts.params), {
      method: opts.method ?? (body === undefined ? "GET" : "POST"),
      headers,
      body,
    });
  } catch (err) {
    throw new ConnectorApiError(
      `Couldn't reach ${opts.service}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!res.ok) await failFromResponse(opts.service, res);
  return res;
}

/** Sends a request and parses the JSON response. Returns null for an empty body (204, 205). */
export async function requestJson<T = any>(
  ctx: ConnectorContext,
  url: string,
  opts: RequestOptions,
): Promise<T> {
  const res = await request(ctx, url, opts);
  const text = await res.text();
  if (!text.trim()) return null as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new ConnectorApiError(`${opts.service} returned a response that isn't JSON.`, res.status);
  }
}

/** Sends a request and returns the response body as text. */
export async function requestText(
  ctx: ConnectorContext,
  url: string,
  opts: RequestOptions,
): Promise<string> {
  const res = await request(ctx, url, { ...opts, headers: { Accept: "*/*", ...opts.headers } });
  return res.text();
}

// ---- Encoding ----

/** Encodes text as URL-safe base64 without padding. UTF-8 safe. */
export function b64urlEncode(input: string | Uint8Array): string {
  const bytes = typeof input === "string" ? new TextEncoder().encode(input) : input;
  return Buffer.from(bytes).toString("base64url");
}

/** Decodes URL-safe base64 (padded or not) to bytes. */
export function b64urlDecodeBytes(input: string): Uint8Array {
  return new Uint8Array(Buffer.from(input.replace(/-/g, "+").replace(/_/g, "/"), "base64"));
}

/** Decodes URL-safe base64 to a UTF-8 string. */
export function b64urlDecode(input: string): string {
  return new TextDecoder().decode(b64urlDecodeBytes(input));
}

// ---- HTML to text ----

const ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ndash: "-",
  mdash: "-",
  hellip: "...",
  lsquo: "'",
  rsquo: "'",
  ldquo: '"',
  rdquo: '"',
  copy: "(c)",
  zwnj: "",
};

function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === "#") {
      const code = e[1] === "x" || e[1] === "X" ? Number.parseInt(e.slice(2), 16) : Number.parseInt(e.slice(1), 10);
      try {
        return Number.isFinite(code) ? String.fromCodePoint(code) : m;
      } catch {
        return m;
      }
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

/** Converts an HTML email body to readable plain text. Good enough for email, not a general parser. */
export function htmlToText(html: string): string {
  let s = html
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(script|style|head)\b[\s\S]*?<\/\1\s*>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<li\b[^>]*>/gi, "\n- ")
    .replace(/<\/(p|div|tr|h[1-6]|ul|ol|table|blockquote)\s*>/gi, "\n")
    .replace(/<(p|h[1-6]|blockquote)\b[^>]*>/gi, "\n")
    .replace(/<\/t[dh]\s*>/gi, "\t")
    .replace(/<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a\s*>/gi, (_m, href: string, text: string) => {
      const label = text.replace(/<[^>]+>/g, "").trim();
      if (!label || label === href || href.startsWith("mailto:") || href.startsWith("#")) return label || href;
      return `${label} (${href})`;
    })
    .replace(/<[^>]+>/g, "");
  s = decodeEntities(s);
  return s
    .replace(/[ \t\f\v\u00a0]+\n/g, "\n")
    .replace(/\n[ \t]+/g, "\n")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// ---- RFC 2822 message builder ----

export interface MimeMessage {
  from?: string;
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  body: string; // plain text
  inReplyTo?: string; // the Message-ID header of the message being answered
  references?: string; // the References header of the message being answered
}

/** Removes line breaks so a value can't inject extra headers. */
function headerValue(v: string): string {
  return v.replace(/[\r\n]+/g, " ").trim();
}

/** Encodes a header value as RFC 2047 encoded-words when it has non-ASCII characters. */
export function encodeWord(value: string): string {
  const v = headerValue(value);
  if (/^[\x20-\x7e]*$/.test(v)) return v;
  const words: string[] = [];
  let chunk = "";
  for (const ch of v) {
    // Each encoded-word stays under 75 characters; 42 bytes of UTF-8 become 56 base64 characters.
    if (new TextEncoder().encode(chunk + ch).length > 42) {
      words.push(chunk);
      chunk = "";
    }
    chunk += ch;
  }
  if (chunk) words.push(chunk);
  return words.map((w) => `=?UTF-8?B?${Buffer.from(w, "utf8").toString("base64")}?=`).join("\r\n ");
}

/** Encodes the display name of an address and leaves the address itself alone. */
function encodeAddress(addr: string): string {
  const a = headerValue(addr);
  const m = a.match(/^(.*?)\s*<([^<>]+)>$/);
  if (!m) return a;
  const name = (m[1] ?? "").replace(/^"|"$/g, "");
  if (!name) return `<${m[2]}>`;
  if (/^[\x20-\x7e]*$/.test(name)) return /[(),.:;<>@[\]\\"]/.test(name) ? `"${name.replace(/(["\\])/g, "\\$1")}" <${m[2]}>` : `${name} <${m[2]}>`;
  return `${encodeWord(name)} <${m[2]}>`;
}

/** Builds an RFC 2822 message with a UTF-8 plain-text body (base64 transfer encoding). */
export function buildMimeMessage(m: MimeMessage): string {
  const h: string[] = [];
  if (m.from) h.push(`From: ${encodeAddress(m.from)}`);
  h.push(`To: ${m.to.map(encodeAddress).join(", ")}`);
  if (m.cc?.length) h.push(`Cc: ${m.cc.map(encodeAddress).join(", ")}`);
  if (m.bcc?.length) h.push(`Bcc: ${m.bcc.map(encodeAddress).join(", ")}`);
  h.push(`Subject: ${encodeWord(m.subject)}`);
  if (m.inReplyTo) h.push(`In-Reply-To: ${headerValue(m.inReplyTo)}`);
  const refs = [m.references, m.inReplyTo].filter(Boolean).map((r) => headerValue(r as string)).join(" ").trim();
  if (refs) h.push(`References: ${refs}`);
  h.push("MIME-Version: 1.0");
  h.push('Content-Type: text/plain; charset="UTF-8"');
  h.push("Content-Transfer-Encoding: base64");
  const body = (Buffer.from(m.body.replace(/\r?\n/g, "\r\n"), "utf8").toString("base64").match(/.{1,76}/g) ?? []).join("\r\n");
  return `${h.join("\r\n")}\r\n\r\n${body}\r\n`;
}

// ---- Formatting ----

/** Collapses whitespace to single spaces. */
export function oneLine(s: string | undefined | null): string {
  return (s ?? "").replace(/\s+/g, " ").trim();
}

/** Cuts text at max characters and says how much was left out. */
export function clip(s: string, max: number): string {
  if (s.length <= max) return s;
  return `${s.slice(0, max)}\n[cut: ${s.length - max} more characters]`;
}

export function formatSize(bytes: number | string | undefined | null): string {
  const n = Number(bytes);
  if (!Number.isFinite(n)) return "?";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

/** Formats an instant as "2026-11-26 14:30" in the given IANA time zone. */
export function formatDateTime(iso: string | number | Date | undefined | null, timeZone: string): string {
  if (iso === undefined || iso === null || iso === "") return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(d);
  const p = (t: string) => parts.find((x) => x.type === t)?.value ?? "";
  return `${p("year")}-${p("month")}-${p("day")} ${p("hour")}:${p("minute")}`;
}

/** Joins non-empty lines. */
export function lines(...parts: Array<string | number | false | null | undefined>): string {
  return parts.filter((p): p is string => typeof p === "string" && p !== "").join("\n");
}

/** Wraps text for a successful tool result. */
export function ok(text: string): { text: string } {
  return { text };
}

/** Wraps text for a failed tool result the model can read and act on. */
export function fail(text: string): { text: string; isError: true } {
  return { text, isError: true };
}

/** Google's whoAmI: the account email from the OpenID Connect userinfo endpoint. */
export async function googleWhoAmI(ctx: ConnectorContext): Promise<string> {
  const j = await requestJson<{ email?: string }>(ctx, "https://openidconnect.googleapis.com/v1/userinfo", {
    service: "Google",
  });
  if (!j?.email) throw new ConnectorApiError("Google didn't return an email address for this account.");
  return j.email;
}
