import type { Store } from "../db/store.ts";

export const ENROLLMENT_TTL_MS = 10 * 60 * 1000;

export function sha256Hex(value: string): string {
  return new Bun.CryptoHasher("sha256").update(value).digest("hex");
}

export function randomToken(bytes = 32): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(bytes))).toString("base64url");
}

/** Creates a single-use enrollment token. Only its SHA-256 hash is stored. */
export function createEnrollmentToken(store: Store, now = Date.now(), ttlMs = ENROLLMENT_TTL_MS): string {
  const token = randomToken();
  store.insertEnrollmentToken(sha256Hex(token), now + ttlMs);
  return token;
}
