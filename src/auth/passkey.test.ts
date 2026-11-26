import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { isoCBOR } from "@simplewebauthn/server/helpers";
import { loadConfig } from "../config.ts";
import { openDb } from "../db/index.ts";
import { Store } from "../db/store.ts";
import { createEnrollmentToken } from "./enrollment.ts";
import { Auth, AuthError, ChallengeStore, RateLimiter } from "./passkey.ts";

const ORIGIN = "http://localhost:8787";
const b64 = (b: Uint8Array | Buffer) => Buffer.from(b).toString("base64url");
const sha = (b: Uint8Array | Buffer | string) => createHash("sha256").update(b).digest();

/** A minimal software authenticator: ES256 key, "none" attestation. */
function authenticator() {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = publicKey.export({ format: "jwk" });
  const credId = crypto.getRandomValues(new Uint8Array(16));
  const rpHash = sha("localhost");
  const cose = isoCBOR.encode(
    new Map<number, number | Uint8Array>([
      [1, 2],
      [3, -7],
      [-1, 1],
      [-2, new Uint8Array(Buffer.from(jwk.x!, "base64url"))],
      [-3, new Uint8Array(Buffer.from(jwk.y!, "base64url"))],
    ]),
  );
  const counterBytes = (n: number) => {
    const b = Buffer.alloc(4);
    b.writeUInt32BE(n);
    return b;
  };

  return {
    id: b64(credId),
    register(challenge: string, origin = ORIGIN) {
      const idLen = Buffer.alloc(2);
      idLen.writeUInt16BE(credId.length);
      const authData = Buffer.concat([rpHash, Buffer.from([0x45]), counterBytes(0), Buffer.alloc(16), idLen, credId, cose]);
      const attestationObject = isoCBOR.encode(new Map<string, unknown>([["fmt", "none"], ["attStmt", new Map()], ["authData", new Uint8Array(authData)]]) as never);
      const clientData = JSON.stringify({ type: "webauthn.create", challenge, origin, crossOrigin: false });
      return {
        id: b64(credId),
        rawId: b64(credId),
        type: "public-key",
        response: { clientDataJSON: b64(Buffer.from(clientData)), attestationObject: b64(attestationObject), transports: ["internal"] },
        clientExtensionResults: {},
      } as never;
    },
    assert(challenge: string, counter: number, origin = ORIGIN) {
      const authData = Buffer.concat([rpHash, Buffer.from([0x05]), counterBytes(counter)]);
      const clientData = Buffer.from(JSON.stringify({ type: "webauthn.get", challenge, origin, crossOrigin: false }));
      const signature = sign("sha256", Buffer.concat([authData, sha(clientData)]), { key: privateKey, dsaEncoding: "der" });
      return {
        id: b64(credId),
        rawId: b64(credId),
        type: "public-key",
        response: { clientDataJSON: b64(clientData), authenticatorData: b64(authData), signature: b64(signature) },
        clientExtensionResults: {},
      } as never;
    },
  };
}

function setup() {
  const dir = () => realpathSync(mkdtempSync(join(tmpdir(), "cb-auth-")));
  const cfg = loadConfig({ DATA_DIR: dir(), WORKSPACE_DIR: dir(), HOME: dir(), PUBLIC_ORIGIN: ORIGIN, RP_ID: "localhost" });
  const store = new Store(openDb(":memory:"));
  let now = Date.now();
  const auth = new Auth(cfg, store, () => now);
  return { cfg, store, auth, advance: (ms: number) => (now += ms), now: () => now };
}

const cookieHeader = (setCookie: string) => ({ cookie: setCookie.split(";")[0]! });

describe("passkey registration and login", () => {
  test("registers with a single-use token, then signs in", async () => {
    const t = setup();
    const device = authenticator();
    const token = createEnrollmentToken(t.store, t.now());

    const regOptions = await t.auth.registerOptions(token);
    expect(regOptions.authenticatorSelection).toMatchObject({ residentKey: "required", userVerification: "required" });
    const setCookie = await t.auth.registerVerify(token, "test device", device.register(regOptions.challenge));
    expect(t.store.listPasskeys().length).toBe(1);
    expect(t.store.getPasskey(device.id)!.label).toBe("test device");

    // The session cookie has the expected attributes and authenticates.
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=Strict");
    expect(setCookie).toContain("Path=/");
    expect(setCookie).toContain(`Max-Age=${30 * 24 * 3600}`);
    const req = new Request(ORIGIN, { headers: cookieHeader(setCookie) });
    expect(t.auth.isAuthenticated(req)).toBe(true);
    expect(t.auth.isAuthenticated(new Request(ORIGIN))).toBe(false);

    // The token cannot enroll a second passkey.
    await expect(t.auth.registerOptions(token)).rejects.toBeInstanceOf(AuthError);
    const second = authenticator();
    await expect(t.auth.registerVerify(token, undefined, second.register(regOptions.challenge))).rejects.toBeInstanceOf(AuthError);
    expect(t.store.listPasskeys().length).toBe(1);

    // Login with the discoverable credential.
    const loginOptions = await t.auth.loginOptions();
    expect(loginOptions.userVerification).toBe("required");
    const loginCookie = await t.auth.loginVerify(device.assert(loginOptions.challenge, 1));
    expect(t.auth.isAuthenticated(new Request(ORIGIN, { headers: cookieHeader(loginCookie) }))).toBe(true);
    expect(t.store.getPasskey(device.id)!.counter).toBe(1);

    // A challenge works once.
    await expect(t.auth.loginVerify(device.assert(loginOptions.challenge, 2))).rejects.toBeInstanceOf(AuthError);

    // Logout ends the session.
    const logoutCookie = t.auth.logout(new Request(ORIGIN, { headers: cookieHeader(loginCookie) }));
    expect(logoutCookie).toContain("Max-Age=0");
    expect(t.auth.isAuthenticated(new Request(ORIGIN, { headers: cookieHeader(loginCookie) }))).toBe(false);
  });

  test("stores the session ID only as a hash", async () => {
    const t = setup();
    const device = authenticator();
    const token = createEnrollmentToken(t.store, t.now());
    const opts = await t.auth.registerOptions(token);
    const cookie = await t.auth.registerVerify(token, undefined, device.register(opts.challenge));
    const value = cookie.split(";")[0]!.split("=")[1]!;
    const rows = t.store.db.query("SELECT id_hash FROM auth_sessions").all() as { id_hash: string }[];
    expect(rows.length).toBe(1);
    expect(rows[0]!.id_hash).not.toBe(value);
    expect(value.length).toBeGreaterThanOrEqual(43);
  });

  test("rejects an expired token", async () => {
    const t = setup();
    const token = createEnrollmentToken(t.store, t.now());
    t.advance(11 * 60_000);
    await expect(t.auth.registerOptions(token)).rejects.toBeInstanceOf(AuthError);
  });

  test("rejects an attestation from another origin", async () => {
    const t = setup();
    const token = createEnrollmentToken(t.store, t.now());
    const opts = await t.auth.registerOptions(token);
    await expect(t.auth.registerVerify(token, undefined, authenticator().register(opts.challenge, "http://evil.example"))).rejects.toBeInstanceOf(AuthError);
    expect(t.store.hasOpenEnrollmentToken(t.now())).toBe(true); // A failed attempt doesn't spend the token.
  });

  test("rejects a login from an unknown passkey or with an unissued challenge", async () => {
    const t = setup();
    const stranger = authenticator();
    const opts = await t.auth.loginOptions();
    await expect(t.auth.loginVerify(stranger.assert(opts.challenge, 1))).rejects.toBeInstanceOf(AuthError);

    const device = authenticator();
    const token = createEnrollmentToken(t.store, t.now());
    await t.auth.registerVerify(token, undefined, device.register((await t.auth.registerOptions(token)).challenge));
    await expect(t.auth.loginVerify(device.assert("c29tZS1jaGFsbGVuZ2U", 1))).rejects.toBeInstanceOf(AuthError);
  });

  test("expires sessions after the configured days", async () => {
    const t = setup();
    const device = authenticator();
    const token = createEnrollmentToken(t.store, t.now());
    const cookie = await t.auth.registerVerify(token, undefined, device.register((await t.auth.registerOptions(token)).challenge));
    const req = new Request(ORIGIN, { headers: cookieHeader(cookie) });
    t.advance(29 * 24 * 3600_000);
    expect(t.auth.isAuthenticated(req)).toBe(true);
    t.advance(2 * 24 * 3600_000);
    expect(t.auth.isAuthenticated(req)).toBe(false);
  });
});

describe("helpers", () => {
  test("challenges are single use and expire", () => {
    let now = 0;
    const store = new ChallengeStore(() => now);
    store.add("login", "c1");
    expect(store.consume("login", "c1")).toBe(true);
    expect(store.consume("login", "c1")).toBe(false);
    store.add("login", "c2");
    now = 6 * 60_000;
    expect(store.consume("login", "c2")).toBe(false);
    store.add("register", "c3", "tokenA");
    expect(store.consume("register", "c3", "tokenB")).toBe(false);
  });

  test("rate limiter blocks after the maximum", () => {
    let now = 0;
    const rl = new RateLimiter(2, 1000, () => now);
    expect([rl.allow("k"), rl.allow("k"), rl.allow("k")]).toEqual([true, true, false]);
    now = 1500;
    expect(rl.allow("k")).toBe(true);
  });
});
