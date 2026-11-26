import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from "@simplewebauthn/server";
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from "@simplewebauthn/server";
import type { Config } from "../config.ts";
import type { Store } from "../db/store.ts";
import type { SessionInfo } from "../shared/protocol.ts";
import { randomToken, sha256Hex } from "./enrollment.ts";

const CHALLENGE_TTL_MS = 5 * 60 * 1000;
const MAX_CHALLENGES = 200;
// The single owner always has the same WebAuthn user handle, so every passkey belongs to one account.
const USER_HANDLE = new TextEncoder().encode("claude-bot-owner");

export class AuthError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

/** Short-lived, single-use challenges kept in memory. */
export class ChallengeStore {
  private entries = new Map<string, number>();

  constructor(private now: () => number = Date.now) {}

  add(kind: string, challenge: string, bind = ""): void {
    this.prune();
    if (this.entries.size >= MAX_CHALLENGES) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
    this.entries.set(`${kind}\u0000${bind}\u0000${challenge}`, this.now() + CHALLENGE_TTL_MS);
  }

  /** Returns true once for a known, unexpired challenge. */
  consume(kind: string, challenge: string, bind = ""): boolean {
    const key = `${kind}\u0000${bind}\u0000${challenge}`;
    const expires = this.entries.get(key);
    this.entries.delete(key);
    return expires !== undefined && expires > this.now();
  }

  private prune(): void {
    const now = this.now();
    for (const [k, exp] of this.entries) if (exp <= now) this.entries.delete(k);
  }
}

/** Limits attempts per key within a sliding window. */
export class RateLimiter {
  private hits = new Map<string, number[]>();

  constructor(
    private max = 20,
    private windowMs = 60_000,
    private now: () => number = Date.now,
  ) {}

  allow(key: string): boolean {
    const cutoff = this.now() - this.windowMs;
    const recent = (this.hits.get(key) ?? []).filter((t) => t > cutoff);
    if (recent.length >= this.max) {
      this.hits.set(key, recent);
      return false;
    }
    recent.push(this.now());
    this.hits.set(key, recent);
    return true;
  }
}

export function parseCookies(header: string | null): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (header ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

export class Auth {
  readonly challenges: ChallengeStore;

  constructor(
    private cfg: Config,
    private store: Store,
    private now: () => number = Date.now,
  ) {
    this.challenges = new ChallengeStore(now);
  }

  // ---- Sessions ----

  isAuthenticated(req: Request): boolean {
    if (this.cfg.devNoAuth) return true;
    const value = parseCookies(req.headers.get("cookie"))[this.cfg.cookieName];
    return value !== undefined && this.store.authSessionValid(sha256Hex(value), this.now());
  }

  sessionInfo(req: Request): SessionInfo {
    return {
      authenticated: this.isAuthenticated(req),
      enrollmentOpen: this.store.hasOpenEnrollmentToken(this.now()),
    };
  }

  /** Creates a session and returns the Set-Cookie header value. */
  private startSession(passkeyId: string): string {
    const id = randomToken(32);
    const maxAge = this.cfg.sessionDays * 24 * 60 * 60;
    this.store.insertAuthSession(sha256Hex(id), passkeyId, this.now() + maxAge * 1000);
    this.store.deleteExpiredAuthSessions(this.now());
    return this.cookie(id, maxAge);
  }

  logout(req: Request): string {
    const value = parseCookies(req.headers.get("cookie"))[this.cfg.cookieName];
    if (value) this.store.deleteAuthSession(sha256Hex(value));
    return this.cookie("", 0);
  }

  cookie(value: string, maxAgeSeconds: number): string {
    const parts = [`${this.cfg.cookieName}=${value}`, "Path=/", "HttpOnly", "SameSite=Strict", `Max-Age=${maxAgeSeconds}`];
    if (this.cfg.secureCookies) parts.push("Secure");
    return parts.join("; ");
  }

  // ---- Login ----

  async loginOptions() {
    const options = await generateAuthenticationOptions({
      rpID: this.cfg.rpId,
      userVerification: "required",
    });
    this.challenges.add("login", options.challenge);
    return options;
  }

  /** Verifies the assertion and returns the Set-Cookie header value. */
  async loginVerify(response: AuthenticationResponseJSON): Promise<string> {
    const passkey = this.store.getPasskey(response.id);
    if (!passkey) throw new AuthError("Sign-in failed.", 401);
    let result;
    try {
      result = await verifyAuthenticationResponse({
        response,
        expectedChallenge: (c) => this.challenges.consume("login", c),
        expectedOrigin: this.cfg.publicOrigin,
        expectedRPID: this.cfg.rpId,
        requireUserVerification: true,
        credential: {
          id: passkey.id,
          publicKey: passkey.publicKey as Uint8Array<ArrayBuffer>,
          counter: passkey.counter,
          transports: passkey.transports,
        },
      });
    } catch {
      throw new AuthError("Sign-in failed.", 401);
    }
    if (!result.verified) throw new AuthError("Sign-in failed.", 401);
    this.store.updatePasskeyCounter(passkey.id, result.authenticationInfo.newCounter);
    return this.startSession(passkey.id);
  }

  // ---- Registration ----

  async registerOptions(token: string) {
    const hash = sha256Hex(token);
    if (!this.store.enrollmentTokenValid(hash, this.now())) {
      throw new AuthError("The enrollment link is invalid or expired.", 403);
    }
    const options = await generateRegistrationOptions({
      rpName: this.cfg.rpName,
      rpID: this.cfg.rpId,
      userName: "owner",
      userDisplayName: "Owner",
      userID: USER_HANDLE,
      attestationType: "none",
      excludeCredentials: this.store.listPasskeys().map((p) => ({ id: p.id, transports: p.transports })),
      authenticatorSelection: { residentKey: "required", userVerification: "required" },
    });
    this.challenges.add("register", options.challenge, hash);
    return options;
  }

  /** Verifies the attestation, spends the token, stores the passkey, and returns the Set-Cookie value. */
  async registerVerify(token: string, label: string | undefined, response: RegistrationResponseJSON): Promise<string> {
    const hash = sha256Hex(token);
    if (!this.store.enrollmentTokenValid(hash, this.now())) {
      throw new AuthError("The enrollment link is invalid or expired.", 403);
    }
    let result;
    try {
      result = await verifyRegistrationResponse({
        response,
        expectedChallenge: (c) => this.challenges.consume("register", c, hash),
        expectedOrigin: this.cfg.publicOrigin,
        expectedRPID: this.cfg.rpId,
        requireUserVerification: true,
      });
    } catch {
      throw new AuthError("Registration failed.", 400);
    }
    if (!result.verified) throw new AuthError("Registration failed.", 400);

    // The atomic update makes the token single-use even when two requests race.
    if (!this.store.consumeEnrollmentToken(hash, this.now())) {
      throw new AuthError("The enrollment link is invalid or expired.", 403);
    }
    const { credential } = result.registrationInfo;
    this.store.insertPasskey({
      id: credential.id,
      publicKey: credential.publicKey,
      counter: credential.counter,
      transports: credential.transports ?? [],
      label: label?.slice(0, 80) ?? null,
    });
    return this.startSession(credential.id);
  }
}
