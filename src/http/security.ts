import type { Config } from "../config.ts";

/** The origin must equal PUBLIC_ORIGIN exactly. A missing origin fails. */
export function originAllowed(origin: string | null, cfg: Pick<Config, "publicOrigin">): boolean {
  return origin !== null && origin === cfg.publicOrigin;
}

/** State-changing requests (anything but GET, HEAD, and OPTIONS) need a matching Origin header. */
export function requestOriginOk(req: Request, cfg: Pick<Config, "publicOrigin">): boolean {
  if (req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS") return true;
  return originAllowed(req.headers.get("origin"), cfg);
}

export const SECURITY_HEADERS: Record<string, string> = {
  "Content-Security-Policy":
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; " +
    "connect-src 'self'; manifest-src 'self'; worker-src 'self'; base-uri 'none'; form-action 'self'; " +
    "frame-ancestors 'none'",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Cache-Control": "no-store",
};

export function json(data: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", ...SECURITY_HEADERS, ...headers },
  });
}

const LOOPBACK_PEERS = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

/**
 * Picks the rate-limit key for a client. The server sits behind a proxy on loopback, so the first
 * X-Forwarded-For address counts only when the socket peer is loopback.
 */
export function clientIp(peer: string | undefined, forwardedFor: string | null): string {
  if (peer && LOOPBACK_PEERS.has(peer)) {
    const first = forwardedFor?.split(",")[0]?.trim();
    if (first) return first;
  }
  return peer ?? "unknown";
}

const PUSH_HOSTS = new Set([
  "web.push.apple.com",
  "fcm.googleapis.com",
  "android.googleapis.com",
  "updates.push.services.mozilla.com",
]);

/** Accepts only HTTPS endpoints that belong to a known push service. */
export function isAllowedPushEndpoint(endpoint: string): boolean {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" || url.username || url.password) return false;
  const host = url.hostname.toLowerCase();
  return PUSH_HOSTS.has(host) || host.endsWith(".notify.windows.com");
}
