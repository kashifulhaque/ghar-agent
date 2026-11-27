import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BrowseError, Browser, MAX_BROWSE_ENTRIES, cleanName, fileKind, fileResponse } from "./browse.ts";
import { loadConfig } from "./config.ts";
import type { FolderPolicy } from "./folders.ts";
import { createApp } from "./server.ts";

const root = () => realpathSync(mkdtempSync(join(tmpdir(), "cb-browse-")));

/** A home folder that holds the repository, the data folder, and the workspace, as on the server. */
function layout() {
  const home = root();
  const repo = join(home, "claude-bot");
  const policy: FolderPolicy = {
    homeDir: home,
    repoDir: repo,
    dataDir: join(repo, "data"),
    workspaceDir: join(repo, "workspace"),
  };
  for (const d of [policy.dataDir, policy.workspaceDir, join(repo, "src"), join(home, "projects", "app"), join(home, ".ssh"), join(home, ".claude"), join(home, ".config", "claude-bot")]) {
    mkdirSync(d, { recursive: true });
  }
  writeFileSync(join(home, "projects", "app", "main.ts"), "export const a = 1;\n");
  writeFileSync(join(home, "projects", "notes.md"), "# Notes\n");
  writeFileSync(join(home, ".ssh", "id_ed25519"), "secret");
  writeFileSync(join(policy.dataDir, "bot.sqlite"), "db");
  writeFileSync(join(home, ".config", "claude-bot", "env"), "TOKEN=x");
  return { home, policy, browser: new Browser(policy) };
}

function refused(fn: () => unknown, status: number) {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(BrowseError);
    expect(Number((err as BrowseError).status)).toBe(status);
    return;
  }
  throw new Error("Expected the call to throw.");
}

async function refusedAsync(fn: () => Promise<unknown>, status: number) {
  try {
    await fn();
  } catch (err) {
    expect(err).toBeInstanceOf(BrowseError);
    expect(Number((err as BrowseError).status)).toBe(status);
    return;
  }
  throw new Error("Expected the call to throw.");
}

describe("list", () => {
  test("lists folders first, then files, with metadata", () => {
    const { home, browser } = layout();
    writeFileSync(join(home, "projects", "a.txt"), "hello");
    const listing = browser.list(join(home, "projects"));
    expect(listing.entries.map((e) => e.name)).toEqual(["app", "a.txt", "notes.md"]);
    const file = listing.entries.find((e) => e.name === "a.txt");
    expect(file).toMatchObject({ isDir: false, size: 5, hidden: false, isLink: false, path: join(home, "projects", "a.txt") });
    expect(Date.parse(file?.modifiedAt ?? "")).not.toBeNaN();
    expect(listing.parent).toBe(home);
    expect(listing.shortcuts.map((s) => s.label)).toEqual(["Home", "Workspace"]);
    expect(listing.truncated).toBe(false);
  });

  test("marks hidden entries and leaves out secrets, server folders, and Claude settings", () => {
    const { home, browser } = layout();
    writeFileSync(join(home, ".profile-notes"), "x");
    const names = browser.list(home).entries.map((e) => e.name);
    expect(names).toContain(".profile-notes");
    expect(browser.list(home).entries.find((e) => e.name === ".profile-notes")?.hidden).toBe(true);
    expect(names).toContain("projects");
    expect(names).not.toContain(".ssh");
    expect(names).not.toContain(".claude");
    expect(names).not.toContain("claude-bot");
    expect(browser.list(join(home, ".config")).entries.map((e) => e.name)).not.toContain("claude-bot");
  });

  test("shows the workspace inside the code folder but not its siblings", () => {
    const { policy, browser } = layout();
    writeFileSync(join(policy.workspaceDir, "todo.txt"), "x");
    expect(browser.list(policy.workspaceDir).entries.map((e) => e.name)).toEqual(["todo.txt"]);
    expect(browser.list(policy.workspaceDir).parent).toBeNull();
  });

  test("returns a null parent at the home folder", () => {
    const { home, browser } = layout();
    expect(browser.list(home).parent).toBeNull();
  });

  test("truncates a long listing and reports the total", () => {
    const { home, browser } = layout();
    const dir = join(home, "many");
    mkdirSync(dir);
    for (let i = 0; i < MAX_BROWSE_ENTRIES + 5; i++) writeFileSync(join(dir, `f${i}.txt`), "");
    const listing = browser.list(dir);
    expect(listing.entries.length).toBe(MAX_BROWSE_ENTRIES);
    expect(listing.total).toBe(MAX_BROWSE_ENTRIES + 5);
    expect(listing.truncated).toBe(true);
  });

  test("refuses a file, a relative path, and a missing path", () => {
    const { home, browser } = layout();
    refused(() => browser.list(join(home, "projects", "notes.md")), 400);
    refused(() => browser.list("projects"), 400);
    refused(() => browser.list(undefined), 400);
    refused(() => browser.list(join(home, "nope")), 404);
  });
});

describe("path checks", () => {
  test("refuses secrets, data, code, and Claude settings with a 403", () => {
    const { home, policy, browser } = layout();
    refused(() => browser.list(join(home, ".ssh")), 403);
    refused(() => browser.file(join(home, ".ssh", "id_ed25519")), 403);
    refused(() => browser.list(join(home, ".claude")), 403);
    refused(() => browser.list(policy.dataDir), 403);
    refused(() => browser.file(join(policy.dataDir, "bot.sqlite")), 403);
    refused(() => browser.list(join(home, "claude-bot", "src")), 403);
    refused(() => browser.file(join(home, ".config", "claude-bot", "env")), 403);
  });

  test("refuses paths outside home and the workspace", () => {
    const { browser } = layout();
    refused(() => browser.list("/"), 403);
    refused(() => browser.list(tmpdir()), 403);
  });

  test("refuses .. that leads out of the allowed folders", () => {
    const { home, browser } = layout();
    refused(() => browser.list(`${home}/projects/../../`), 403);
    refused(() => browser.file(`${home}/projects/../.ssh/id_ed25519`), 403);
  });

  test("refuses a link that points out of the allowed folders or at a secret", () => {
    const { home, browser } = layout();
    const outside = root();
    writeFileSync(join(outside, "passwd"), "x");
    symlinkSync(outside, join(home, "projects", "out"));
    symlinkSync(join(outside, "passwd"), join(home, "projects", "pw"));
    symlinkSync(join(home, ".ssh", "id_ed25519"), join(home, "projects", "key"));
    symlinkSync(join(home, ".ssh"), join(home, "projects", "sshdir"));
    refused(() => browser.list(join(home, "projects", "out")), 403);
    refused(() => browser.file(join(home, "projects", "pw")), 403);
    refused(() => browser.file(join(home, "projects", "key")), 403);
    refused(() => browser.list(join(home, "projects", "sshdir")), 403);
    const names = browser.list(join(home, "projects")).entries.map((e) => e.name);
    for (const hidden of ["out", "pw", "key", "sshdir"]) expect(names).not.toContain(hidden);
  });

  test("follows a link that stays inside the allowed folders", () => {
    const { home, browser } = layout();
    symlinkSync(join(home, "projects", "app"), join(home, "link-to-app"));
    const entry = browser.list(home).entries.find((e) => e.name === "link-to-app");
    expect(entry).toMatchObject({ isDir: true, isLink: true });
    expect(browser.list(join(home, "link-to-app")).path).toBe(join(home, "projects", "app"));
  });

  test("hides a broken link", () => {
    const { home, browser } = layout();
    symlinkSync(join(home, "missing"), join(home, "broken"));
    expect(browser.list(home).entries.map((e) => e.name)).not.toContain("broken");
  });
});

describe("file", () => {
  test("returns a file and refuses a folder", () => {
    const { home, browser } = layout();
    expect(browser.file(join(home, "projects", "notes.md"))).toMatchObject({ name: "notes.md", size: 8 });
    refused(() => browser.file(join(home, "projects")), 400);
  });

  test("picks types and disposition", async () => {
    expect(fileKind("a.png").mime).toBe("image/png");
    expect(fileKind("a.ts")).toMatchObject({ mime: "text/plain; charset=utf-8", inline: true });
    expect(fileKind("Makefile").inline).toBe(true);
    expect(fileKind(".gitignore").inline).toBe(true);
    expect(fileKind("a.bin")).toMatchObject({ mime: "application/octet-stream", inline: false });

    const { home, browser } = layout();
    writeFileSync(join(home, "page.html"), "<script>alert(1)</script>");
    writeFileSync(join(home, "pic.svg"), "<svg onload='alert(1)'/>");
    const html = fileResponse(browser.file(join(home, "page.html")), false);
    expect(html.headers.get("content-disposition")).toStartWith("inline");
    expect(html.headers.get("x-content-type-options")).toBe("nosniff");
    expect(html.headers.get("content-security-policy")).toContain("sandbox");
    expect(fileResponse(browser.file(join(home, "pic.svg")), false).headers.get("content-security-policy")).toContain("sandbox");
    const down = fileResponse(browser.file(join(home, "projects", "notes.md")), true);
    expect(down.headers.get("content-disposition")).toStartWith("attachment");
    expect(await down.text()).toBe("# Notes\n");
  });
});

describe("upload", () => {
  test("saves a file and returns its entry", async () => {
    const { home, browser } = layout();
    const entry = await browser.upload(join(home, "projects"), new File(["hello"], "up.txt"));
    expect(entry).toMatchObject({ name: "up.txt", size: 5, isDir: false, path: join(home, "projects", "up.txt") });
    expect(readFileSync(entry.path, "utf8")).toBe("hello");
  });

  test("refuses to overwrite unless asked", async () => {
    const { home, browser } = layout();
    await refusedAsync(() => browser.upload(join(home, "projects"), new File(["new"], "notes.md")), 409);
    expect(readFileSync(join(home, "projects", "notes.md"), "utf8")).toBe("# Notes\n");
    await browser.upload(join(home, "projects"), new File(["new"], "notes.md"), true);
    expect(readFileSync(join(home, "projects", "notes.md"), "utf8")).toBe("new");
  });

  test("keeps path pieces out of the name and never writes through a link", async () => {
    const { home, browser } = layout();
    const entry = await browser.upload(join(home, "projects"), new File(["x"], "../../evil.txt"));
    expect(entry.path).toBe(join(home, "projects", "evil.txt"));
    const outside = root();
    writeFileSync(join(outside, "target"), "keep");
    symlinkSync(join(outside, "target"), join(home, "projects", "ln"));
    await refusedAsync(() => browser.upload(join(home, "projects"), new File(["x"], "ln"), true), 409);
    expect(readFileSync(join(outside, "target"), "utf8")).toBe("keep");
  });

  test("refuses large files, bad targets, and protected places", async () => {
    const { home, policy, browser } = layout();
    await refusedAsync(() => browser.upload(join(home, "projects"), new File([new Uint8Array(25 * 1024 * 1024 + 1)], "big.bin")), 413);
    await refusedAsync(() => browser.upload(join(home, ".ssh"), new File(["x"], "authorized_keys")), 403);
    await refusedAsync(() => browser.upload(policy.dataDir, new File(["x"], "x")), 403);
    await refusedAsync(() => browser.upload(home, new File(["x"], ".bashrc"), true), 403);
    await refusedAsync(() => browser.upload(home, new File(["x"], ".zshrc")), 403);
    await refusedAsync(() => browser.upload(join(home, "projects", "notes.md"), new File(["x"], "a")), 400);
    mkdirSync(join(home, "projects", ".claude"));
    await refusedAsync(() => browser.upload(join(home, "projects", ".claude"), new File(["x"], "settings.json")), 403);
  });
});

describe("mkdir, rename, and remove", () => {
  test("creates a folder and refuses a duplicate or a missing parent", () => {
    const { home, browser } = layout();
    const entry = browser.mkdir(join(home, "projects", "new"));
    expect(entry).toMatchObject({ name: "new", isDir: true });
    expect(existsSync(entry.path)).toBe(true);
    refused(() => browser.mkdir(join(home, "projects", "new")), 409);
    refused(() => browser.mkdir(join(home, "nope", "child")), 404);
    refused(() => browser.mkdir(join(home, ".ssh", "child")), 403);
    refused(() => browser.mkdir(`${home}/projects/..`), 400);
    refused(() => browser.mkdir("relative"), 400);
  });

  test("renames inside the folder and refuses a clash or a path", () => {
    const { home, browser } = layout();
    const entry = browser.rename(join(home, "projects", "notes.md"), "ideas.md");
    expect(entry.path).toBe(join(home, "projects", "ideas.md"));
    expect(existsSync(join(home, "projects", "notes.md"))).toBe(false);
    refused(() => browser.rename(join(home, "projects", "ideas.md"), "app"), 409);
    refused(() => browser.rename(join(home, "projects", "ideas.md"), "../up.md"), 400);
    refused(() => browser.rename(join(home, "projects", "ideas.md"), ".."), 400);
  });

  test("deletes a file, an empty folder, and a link without touching its target", () => {
    const { home, browser } = layout();
    browser.remove(join(home, "projects", "notes.md"));
    expect(existsSync(join(home, "projects", "notes.md"))).toBe(false);
    browser.mkdir(join(home, "empty"));
    browser.remove(join(home, "empty"));
    expect(existsSync(join(home, "empty"))).toBe(false);
    symlinkSync(join(home, "projects", "app"), join(home, "ln"));
    browser.remove(join(home, "ln"));
    expect(existsSync(join(home, "ln"))).toBe(false);
    expect(existsSync(join(home, "projects", "app", "main.ts"))).toBe(true);
  });

  test("needs the recursive flag for a folder with files", () => {
    const { home, browser } = layout();
    refused(() => browser.remove(join(home, "projects")), 409);
    expect(existsSync(join(home, "projects", "app", "main.ts"))).toBe(true);
    browser.remove(join(home, "projects"), true);
    expect(existsSync(join(home, "projects"))).toBe(false);
  });

  test("refuses to delete roots, secrets, or a folder that holds them", () => {
    const { home, policy, browser } = layout();
    refused(() => browser.remove(home, true), 403);
    refused(() => browser.remove(policy.workspaceDir, true), 403);
    refused(() => browser.remove(join(home, ".ssh", "id_ed25519")), 403);
    refused(() => browser.remove(join(home, ".config"), true), 403);
    refused(() => browser.remove(join(home, "claude-bot"), true), 403);
    expect(existsSync(join(home, ".config", "claude-bot", "env"))).toBe(true);
    refused(() => browser.remove(join(home, "gone")), 404);
  });
});

describe("cleanName", () => {
  test("keeps ordinary names and rejects unusable ones", () => {
    expect(cleanName("report final.pdf")).toBe("report final.pdf");
    expect(cleanName("näme.txt")).toBe("näme.txt");
    expect(cleanName("a/b\\c.txt")).toBe("c.txt");
    expect(cleanName("  spaced ")).toBe("spaced");
    expect(cleanName("..")).toBeNull();
    expect(cleanName(".")).toBeNull();
    expect(cleanName("")).toBeNull();
    expect(cleanName("a".repeat(300))).toBeNull();
  });
});

describe("browse routes over HTTP", () => {
  const ORIGIN = "http://localhost:8787";
  const home = root();
  mkdirSync(join(home, ".ssh"));
  writeFileSync(join(home, ".ssh", "id"), "secret");
  writeFileSync(join(home, "hello.txt"), "hi");
  const appPromise = createApp(
    { ...loadConfig({ DATA_DIR: root(), WORKSPACE_DIR: root(), HOME: home, PUBLIC_ORIGIN: ORIGIN, DEV_NO_AUTH: "1", HOST: "127.0.0.1" }), port: 0 },
    { ui: () => new Response("ui"), scheduler: false },
  );
  afterAll(async () => (await appPromise).stop());
  const q = (p: string) => encodeURIComponent(p);

  test("lists, serves, uploads, makes folders, and deletes", async () => {
    const app = await appPromise;
    const base = `http://127.0.0.1:${app.server.port}`;
    const post = { origin: ORIGIN };

    const listing = (await (await fetch(`${base}/api/browse?path=${q(home)}`)).json()) as { entries: { name: string }[] };
    expect(listing.entries.map((e) => e.name)).toEqual(["hello.txt"]);

    const file = await fetch(`${base}/api/browse/file?path=${q(join(home, "hello.txt"))}`);
    expect(file.headers.get("content-type")).toContain("text/plain");
    expect(file.headers.get("content-disposition")).toStartWith("inline");
    expect(await file.text()).toBe("hi");
    const down = await fetch(`${base}/api/browse/file?path=${q(join(home, "hello.txt"))}&download=1`);
    expect(down.headers.get("content-disposition")).toStartWith("attachment");

    const form = new FormData();
    form.set("file", new File(["x"], "up.txt"));
    const up = await fetch(`${base}/api/browse/upload?path=${q(home)}`, { method: "POST", headers: post, body: form });
    expect(up.status).toBe(200);
    const again = await fetch(`${base}/api/browse/upload?path=${q(home)}`, { method: "POST", headers: post, body: form });
    expect(again.status).toBe(409);

    const mk = await fetch(`${base}/api/browse/mkdir`, { method: "POST", headers: { ...post, "content-type": "application/json" }, body: JSON.stringify({ path: join(home, "d") }) });
    expect(mk.status).toBe(201);
    const del = await fetch(`${base}/api/browse?path=${q(join(home, "d"))}`, { method: "DELETE", headers: post });
    expect(del.status).toBe(200);
    expect(existsSync(join(home, "d"))).toBe(false);
  });

  test("answers 403 for secrets, 404 for missing paths, and 403 for a cross-origin write", async () => {
    const app = await appPromise;
    const base = `http://127.0.0.1:${app.server.port}`;
    expect((await fetch(`${base}/api/browse?path=${q(join(home, ".ssh"))}`)).status).toBe(403);
    expect((await fetch(`${base}/api/browse/file?path=${q(join(home, ".ssh", "id"))}`)).status).toBe(403);
    expect((await fetch(`${base}/api/browse?path=${q(join(home, "nope"))}`)).status).toBe(404);
    expect((await fetch(`${base}/api/browse?path=${q(join(home, "hello.txt"))}`, { method: "DELETE", headers: { origin: "http://evil.example" } })).status).toBe(403);
    expect(existsSync(join(home, "hello.txt"))).toBe(true);
    const del = await fetch(`${base}/api/browse?path=${q(join(home, ".ssh", "id"))}`, { method: "DELETE", headers: { origin: ORIGIN } });
    expect(del.status).toBe(403);
  });
});
