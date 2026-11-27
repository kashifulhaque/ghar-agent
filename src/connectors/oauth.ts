import { createHash, randomBytes } from "node:crypto";
import type { OAuthProvider } from "../shared/protocol.ts";

export interface OAuthClient {
  clientId: string;
  clientSecret: string;
}

export interface ProviderSpec {
  provider: OAuthProvider;
  label: string;
  authUrl: string;
  tokenUrl: string;
  /** Where the owner creates the OAuth client. */
  setupUrl: string;
  /** Google needs offline access and a consent screen to return a refresh token. */
  extraAuthParams: Record<string, string>;
  pkce: boolean;
}

export const PROVIDERS: Record<OAuthProvider, ProviderSpec> = {
  google: {
    provider: "google",
    label: "Google",
    authUrl: "https://accounts.google.com/o/oauth2/v2/auth",
    tokenUrl: "https://oauth2.googleapis.com/token",
    setupUrl: "https://console.cloud.google.com/apis/credentials",
    extraAuthParams: { access_type: "offline", prompt: "consent" },
    pkce: true,
  },
  github: {
    provider: "github",
    label: "GitHub",
    authUrl: "https://github.com/login/oauth/authorize",
    tokenUrl: "https://github.com/login/oauth/access_token",
    setupUrl: "https://github.com/settings/applications/new",
    extraAuthParams: {},
    pkce: false,
  },
};

export interface TokenSet {
  accessToken: string;
  refreshToken?: string;
  /** Milliseconds since the epoch. Absent for tokens that don't expire. */
  expiresAt?: number;
  /** Scopes the provider reports as granted. Absent when it doesn't say. */
  scopes?: string[];
}

/** A failed token request. `code` is the provider's error code, for example "invalid_grant". */
export class OAuthError extends Error {
  override name = "OAuthError";
  constructor(
    message: string,
    readonly code?: string,
    readonly status?: number,
  ) {
    super(message);
  }
  /** True when the refresh token or grant is no longer valid and the owner must reconnect. */
  get revoked(): boolean {
    return this.code === "invalid_grant" || this.code === "bad_refresh_token" || this.status === 401;
  }
}

const base64Url = (buf: Buffer) => buf.toString("base64url");

export function newPkce(): { verifier: string; challenge: string } {
  const verifier = base64Url(randomBytes(48));
  return { verifier, challenge: base64Url(createHash("sha256").update(verifier).digest()) };
}

export function newState(): string {
  return base64Url(randomBytes(24));
}

export function buildAuthorizeUrl(
  spec: ProviderSpec,
  client: OAuthClient,
  redirectUri: string,
  scopes: string[],
  state: string,
  challenge: string,
): string {
  const url = new URL(spec.authUrl);
  const q = url.searchParams;
  q.set("client_id", client.clientId);
  q.set("redirect_uri", redirectUri);
  q.set("response_type", "code");
  q.set("scope", scopes.join(" "));
  q.set("state", state);
  if (spec.pkce) {
    q.set("code_challenge", challenge);
    q.set("code_challenge_method", "S256");
  }
  for (const [k, v] of Object.entries(spec.extraAuthParams)) q.set(k, v);
  return url.toString();
}

function splitScopes(raw: unknown): string[] | undefined {
  if (typeof raw !== "string" || raw.trim() === "") return undefined;
  return raw.split(/[\s,]+/).filter(Boolean);
}

async function tokenRequest(
  fetchFn: typeof fetch,
  spec: ProviderSpec,
  params: Record<string, string>,
  now: number,
): Promise<TokenSet> {
  let res: Response;
  try {
    res = await fetchFn(spec.tokenUrl, {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(params).toString(),
    });
  } catch (err) {
    throw new OAuthError(`Couldn't reach ${spec.label}: ${err instanceof Error ? err.message : String(err)}`);
  }
  let body: Record<string, unknown> = {};
  try {
    body = (await res.json()) as Record<string, unknown>;
  } catch {
    // The status below reports the failure.
  }
  // GitHub reports errors with a 200 status, so check the body first.
  if (typeof body.error === "string") {
    const detail = typeof body.error_description === "string" ? `: ${body.error_description}` : "";
    throw new OAuthError(`${spec.label} refused the request (${body.error}${detail}).`, body.error, res.status);
  }
  if (!res.ok || typeof body.access_token !== "string") {
    throw new OAuthError(`${spec.label} returned an unexpected response (HTTP ${res.status}).`, undefined, res.status);
  }
  const expiresIn = typeof body.expires_in === "number" ? body.expires_in : Number(body.expires_in);
  return {
    accessToken: body.access_token,
    ...(typeof body.refresh_token === "string" && { refreshToken: body.refresh_token }),
    ...(Number.isFinite(expiresIn) && expiresIn > 0 && { expiresAt: now + expiresIn * 1000 }),
    ...(splitScopes(body.scope) && { scopes: splitScopes(body.scope) }),
  };
}

export function exchangeCode(
  fetchFn: typeof fetch,
  spec: ProviderSpec,
  client: OAuthClient,
  redirectUri: string,
  code: string,
  verifier: string,
  now = Date.now(),
): Promise<TokenSet> {
  return tokenRequest(
    fetchFn,
    spec,
    {
      grant_type: "authorization_code",
      code,
      redirect_uri: redirectUri,
      client_id: client.clientId,
      client_secret: client.clientSecret,
      ...(spec.pkce && { code_verifier: verifier }),
    },
    now,
  );
}

/** Refreshes a token. The result keeps the old refresh token when the provider doesn't return a new one. */
export async function refreshAccessToken(
  fetchFn: typeof fetch,
  spec: ProviderSpec,
  client: OAuthClient,
  refreshToken: string,
  now = Date.now(),
): Promise<TokenSet> {
  const t = await tokenRequest(
    fetchFn,
    spec,
    { grant_type: "refresh_token", refresh_token: refreshToken, client_id: client.clientId, client_secret: client.clientSecret },
    now,
  );
  return { ...t, refreshToken: t.refreshToken ?? refreshToken };
}

/** Best effort. Never throws; returns whether the provider accepted the revocation. */
export async function revokeToken(
  fetchFn: typeof fetch,
  spec: ProviderSpec,
  client: OAuthClient,
  tokens: { accessToken: string; refreshToken?: string },
): Promise<boolean> {
  try {
    if (spec.provider === "google") {
      const res = await fetchFn("https://oauth2.googleapis.com/revoke", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ token: tokens.refreshToken ?? tokens.accessToken }).toString(),
      });
      return res.ok;
    }
    const basic = Buffer.from(`${client.clientId}:${client.clientSecret}`).toString("base64");
    const res = await fetchFn(`https://api.github.com/applications/${encodeURIComponent(client.clientId)}/grant`, {
      method: "DELETE",
      headers: {
        Authorization: `Basic ${basic}`,
        Accept: "application/vnd.github+json",
        "Content-Type": "application/json",
        "User-Agent": "claude-bot",
      },
      body: JSON.stringify({ access_token: tokens.accessToken }),
    });
    return res.ok;
  } catch {
    return false;
  }
}
