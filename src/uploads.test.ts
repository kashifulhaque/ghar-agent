import { describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UserError } from "./errors.ts";
import { openDb } from "./db/index.ts";
import { Store } from "./db/store.ts";
import { DISALLOWED_TOOLS } from "./agent/prompts.ts";
import { MAX_IMAGE_BYTES, MAX_UPLOAD_BYTES, UploadService, formatSize, sanitizeName, sniffImage } from "./uploads.ts";

const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const JPG = [0xff, 0xd8, 0xff, 0xe0];
const GIF = [0x47, 0x49, 0x46, 0x38, 0x39, 0x61];
const WEBP = [0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50];
const bytes = (sig: number[], extra = 10) => new Uint8Array([...sig, ...new Array(extra).fill(1)]);

function setup() {
  const workspaceDir = realpathSync(mkdtempSync(join(tmpdir(), "cb-up-")));
  const store = new Store(openDb(":memory:"));
  store.createConversation({ id: "c1", title: "t", account: "personal", model: "sonnet" });
  store.createConversation({ id: "c2", title: "t", account: "personal", model: "sonnet" });
  return { workspaceDir, store, uploads: new UploadService({ workspaceDir }, store) };
}

describe("image sniffing", () => {
  test("recognizes the four formats by magic bytes", () => {
    expect(sniffImage(bytes(PNG))).toBe("image/png");
    expect(sniffImage(bytes(JPG))).toBe("image/jpeg");
    expect(sniffImage(bytes(GIF))).toBe("image/gif");
    expect(sniffImage(bytes(WEBP))).toBe("image/webp");
    expect(sniffImage(new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'/>"))).toBeNull();
    expect(sniffImage(bytes([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x41, 0x56, 0x45]))).toBeNull();
    expect(sniffImage(new Uint8Array())).toBeNull();
  });
});

describe("names and sizes", () => {
  test("sanitizes file names", () => {
    expect(sanitizeName("../../etc/passwd")).toBe("passwd");
    expect(sanitizeName("C:\\temp\\a b.png")).toBe("a b.png");
    expect(sanitizeName(".bashrc")).toBe("bashrc");
    expect(sanitizeName("we ird/näme$.txt")).toBe("n_me_.txt");
    expect(sanitizeName("")).toBe("file");
    expect(sanitizeName("a".repeat(300)).length).toBe(100);
    expect(formatSize(5)).toBe("5 B");
    expect(formatSize(2048)).toBe("2.0 KB");
    expect(formatSize(3 * 1024 * 1024)).toBe("3.0 MB");
  });
});

describe("UploadService.save", () => {
  test("stores an image by its bytes, ignoring the claimed type", async () => {
    const t = setup();
    const a = await t.uploads.save("c1", new File([bytes(PNG)], "pic.jpg", { type: "image/jpeg" }));
    expect(a).toMatchObject({ kind: "image", mime: "image/png", name: "pic.jpg" });
    expect(a.path.startsWith(join(t.workspaceDir, "uploads", "c1") + "/")).toBe(true);
    expect(a.path.endsWith(`${a.id}-pic.jpg`)).toBe(true);
    expect(t.store.getUpload(a.id)).toMatchObject({ conversationId: "c1", kind: "image" });
  });

  test("a fake image becomes a plain file", async () => {
    const t = setup();
    const a = await t.uploads.save("c1", new File(["<html>not an image</html>"], "x.png", { type: "image/png" }));
    expect(a).toMatchObject({ kind: "file", mime: "application/octet-stream" });
  });

  test("keeps a safe claimed type for non-images", async () => {
    const t = setup();
    expect((await t.uploads.save("c1", new File(["a,b"], "d.csv", { type: "text/csv" }))).mime).toBe("text/csv");
    expect((await t.uploads.save("c1", new File(["a"], "d", { type: "bad type" }))).mime).toBe("application/octet-stream");
  });

  test("uses private modes", async () => {
    const t = setup();
    const a = await t.uploads.save("c1", new File(["x"], "a.txt"));
    expect(statSync(a.path).mode & 0o777).toBe(0o600);
    expect(statSync(join(t.workspaceDir, "uploads")).mode & 0o777).toBe(0o700);
    expect(statSync(join(t.workspaceDir, "uploads", "c1")).mode & 0o777).toBe(0o700);
  });

  test("rejects files over 25 MB and unknown conversations", async () => {
    const t = setup();
    await expect(t.uploads.save("c1", new File([new Uint8Array(MAX_UPLOAD_BYTES + 1)], "big.bin"))).rejects.toBeInstanceOf(UserError);
    await expect(t.uploads.save("nope", new File(["x"], "a.txt"))).rejects.toBeInstanceOf(UserError);
    expect((await t.uploads.save("c1", new File([new Uint8Array(MAX_UPLOAD_BYTES)], "ok.bin"))).size).toBe(MAX_UPLOAD_BYTES);
  });

  test("keeps a hostile name inside the conversation folder", async () => {
    const t = setup();
    const a = await t.uploads.save("c1", new File(["x"], "../../../evil.sh"));
    expect(a.path.startsWith(join(t.workspaceDir, "uploads", "c1") + "/")).toBe(true);
    expect(a.path.endsWith("-evil.sh")).toBe(true);
  });

  test("the uploads folder isn't under a denied path", () => {
    const t = setup();
    const dataDir = "/home/ifkash/claude-bot/data";
    expect(t.uploads.root.startsWith(dataDir)).toBe(false);
    const reads = DISALLOWED_TOOLS.filter((r) => r.startsWith("Read("));
    expect(reads.some((r) => r.includes("workspace") || r.includes("uploads"))).toBe(false);
  });
});

describe("UploadService.find and resolve", () => {
  test("checks ownership", async () => {
    const t = setup();
    const a = await t.uploads.save("c1", new File(["x"], "a.txt"));
    expect(t.uploads.resolve("c1", [a.id, a.id])).toEqual([a]);
    expect(() => t.uploads.resolve("c2", [a.id])).toThrow(UserError);
    expect(() => t.uploads.resolve("c1", ["nope"])).toThrow(UserError);
  });

  test("refuses a record whose path points outside the uploads folder", async () => {
    const t = setup();
    const outside = join(t.workspaceDir, "secret.txt");
    writeFileSync(outside, "s");
    t.store.insertUpload("c1", { id: "evil", name: "s", mime: "text/plain", size: 1, kind: "file", path: outside });
    expect(t.uploads.find("evil")).toBeNull();
    const a = await t.uploads.save("c1", new File(["x"], "a.txt"));
    symlinkSync(outside, join(t.workspaceDir, "uploads", "c1", "link"));
    t.store.insertUpload("c1", { id: "link", name: "l", mime: "text/plain", size: 1, kind: "file", path: join(t.workspaceDir, "uploads", "c1", "link") });
    expect(t.uploads.find("link")).toBeNull();
    expect(t.uploads.find(a.id)).not.toBeNull();
  });
});

describe("UploadService.buildContent", () => {
  test("returns plain text without attachments", () => {
    expect(setup().uploads.buildContent("hi", [])).toBe("hi");
  });

  test("puts images first as base64 blocks, then the text with a file trailer", async () => {
    const t = setup();
    const img = await t.uploads.save("c1", new File([bytes(JPG)], "a.jpg"));
    const doc = await t.uploads.save("c1", new File(["12345"], "n.txt"));
    const content = t.uploads.buildContent("hello", [doc, img]) as { type: string; text?: string; source?: { data: string } }[];
    expect(content[0]).toMatchObject({ type: "image", source: { media_type: "image/jpeg", data: Buffer.from(bytes(JPG)).toString("base64") } });
    expect(content[1]!.text).toBe(`hello\n\nAttached files:\n- ${doc.path} (n.txt, 5 B)`);
  });

  test("an image with no text has no text block", async () => {
    const t = setup();
    const img = await t.uploads.save("c1", new File([bytes(PNG)], "a.png"));
    expect(t.uploads.buildContent("", [img])).toHaveLength(1);
  });

  test("rejects more than 5 images and any image over 5 MB", async () => {
    const t = setup();
    const imgs: Awaited<ReturnType<UploadService["save"]>>[] = [];
    for (let i = 0; i < 6; i++) imgs.push(await t.uploads.save("c1", new File([bytes(PNG)], `${i}.png`)));
    expect(() => t.uploads.buildContent("x", imgs)).toThrow(/at most 5/);
    expect(t.uploads.buildContent("x", imgs.slice(0, 5))).toHaveLength(6);
    const big = await t.uploads.save("c1", new File([bytes(PNG, MAX_IMAGE_BYTES)], "big.png"));
    expect(() => t.uploads.buildContent("x", [big])).toThrow(/larger than 5 MB/);
  });
});
