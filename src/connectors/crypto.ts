import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const PREFIX = "v1:";

/**
 * Reads the 32-byte key that encrypts connector tokens and saved client secrets, or creates it.
 * The file is `connectors.key` in the data folder, base64 text, readable by the owner only.
 */
export function loadConnectorKey(dataDir: string): Buffer {
  const file = join(dataDir, "connectors.key");
  if (existsSync(file)) {
    const key = Buffer.from(readFileSync(file, "utf8").trim(), "base64");
    if (key.length !== KEY_BYTES) {
      throw new Error(`${file} must hold a base64-encoded ${KEY_BYTES}-byte key. Delete it to make a new one, then reconnect your connectors.`);
    }
    return key;
  }
  const key = randomBytes(KEY_BYTES);
  writeFileSync(file, key.toString("base64"), { mode: 0o600 });
  chmodSync(file, 0o600);
  return key;
}

/** Encrypts text with AES-256-GCM. The result is `v1:` plus base64 of the IV, the tag, and the ciphertext. */
export function encrypt(key: Buffer, plaintext: string): string {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const body = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return PREFIX + Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64");
}

/** Reverses encrypt. Throws when the key is wrong or the text was changed. */
export function decrypt(key: Buffer, encoded: string): string {
  if (!encoded.startsWith(PREFIX)) throw new Error("The stored value isn't in a known encrypted format.");
  const raw = Buffer.from(encoded.slice(PREFIX.length), "base64");
  if (raw.length < IV_BYTES + TAG_BYTES) throw new Error("The stored value is too short.");
  const decipher = createDecipheriv("aes-256-gcm", key, raw.subarray(0, IV_BYTES));
  decipher.setAuthTag(raw.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
  return Buffer.concat([decipher.update(raw.subarray(IV_BYTES + TAG_BYTES)), decipher.final()]).toString("utf8");
}
