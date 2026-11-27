import { describe, expect, test } from "bun:test";
import { mkdtempSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decrypt, encrypt, loadConnectorKey } from "./crypto.ts";

const dir = () => mkdtempSync(join(tmpdir(), "cb-key-"));

describe("connector encryption", () => {
  test("creates a 0600 key once and reuses it", () => {
    const d = dir();
    const a = loadConnectorKey(d);
    expect(a.length).toBe(32);
    expect(statSync(join(d, "connectors.key")).mode & 0o777).toBe(0o600);
    expect(loadConnectorKey(d).equals(a)).toBe(true);
  });

  test("rejects a key file of the wrong size", () => {
    const d = dir();
    writeFileSync(join(d, "connectors.key"), "c2hvcnQ=");
    expect(() => loadConnectorKey(d)).toThrow("32-byte");
  });

  test("round-trips text, with a fresh IV each time", () => {
    const key = loadConnectorKey(dir());
    const a = encrypt(key, '{"access_token":"ya29.secret"}');
    const b = encrypt(key, '{"access_token":"ya29.secret"}');
    expect(a).not.toBe(b);
    expect(a).not.toContain("ya29");
    expect(decrypt(key, a)).toBe('{"access_token":"ya29.secret"}');
    expect(decrypt(key, encrypt(key, ""))).toBe("");
  });

  test("fails on a wrong key, tampering, or an unknown format", () => {
    const key = loadConnectorKey(dir());
    const other = loadConnectorKey(dir());
    const text = encrypt(key, "hello");
    expect(() => decrypt(other, text)).toThrow();
    const raw = Buffer.from(text.slice(3), "base64");
    raw[raw.length - 1] = raw[raw.length - 1]! ^ 1;
    expect(() => decrypt(key, `v1:${raw.toString("base64")}`)).toThrow();
    expect(() => decrypt(key, "plain")).toThrow();
  });
});
