import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileIndex, buildDeniedTest } from "./files.ts";

function tree() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "cb-files-")));
  const w = (rel: string) => {
    const p = join(home, rel);
    mkdirSync(join(p, ".."), { recursive: true });
    writeFileSync(p, "x");
  };
  for (const f of [
    "claude-bot/workspace/notes.md",
    "projects/app/src/main.ts",
    "projects/app/src/deep/er/er/er/er/too-deep.ts",
    "projects/app/node_modules/pkg/index.js",
    "projects/app/.git/config",
    ".ssh/id_ed25519",
    ".aws/credentials",
    ".hidden/secret.txt",
    "claude-bot/data/bot.sqlite",
    "docs/main-guide.md",
    "domain/ain.txt",
    "main.ts",
    "aaa/bbb/ccc/ddd/xyz.ts",
    "x/y/zzz/q.ts",
  ]) w(f);
  symlinkSync(join(home, ".ssh"), join(home, "linked"));
  const index = new FileIndex({
    roots: [join(home, "claude-bot/workspace"), home],
    home,
    denied: buildDeniedTest(home, [join(home, "claude-bot/data")]),
  });
  return { home, index };
}

describe("file search", () => {
  test("ranks basename matches first, then shorter paths", () => {
    const { index, home } = tree();
    const hits = index.search("main.");
    expect(hits[0]!.path).toBe(join(home, "main.ts"));
    expect(hits.slice(0, 3).map((h) => h.display)).toEqual(["~/main.ts", "~/docs/main-guide.md", "~/projects/app/src/main.ts"]);
  });

  test("matches a case-insensitive subsequence of the relative path", () => {
    const { index } = tree();
    expect(index.search("PRJAPPMAIN").map((h) => h.display)).toContain("~/projects/app/src/main.ts");
    expect(index.search("zzzz")).toEqual([]);
  });

  test("a basename match beats a shorter path-only match", () => {
    const { index } = tree();
    const names = index.search("xyz").map((h) => h.display);
    expect(names.indexOf("~/aaa/bbb/ccc/ddd/xyz.ts")).toBeLessThan(names.indexOf("~/x/y/zzz/q.ts"));
    expect(names.indexOf("~/x/y/zzz/q.ts")).toBeGreaterThan(-1);
  });

  test("excludes secrets, hidden folders, node_modules, .git, symlinks, and the data folder", () => {
    const { index } = tree();
    const all = index.search("", 1000).map((h) => h.display);
    for (const bad of ["id_ed25519", "credentials", "secret.txt", "node_modules", "config", "bot.sqlite", "linked", ".ssh", ".aws"]) {
      expect(all.some((d) => d.includes(bad))).toBe(false);
    }
    expect(all).toContain("~/main.ts");
  });

  test("stops at depth 6 and marks directories", () => {
    const { index } = tree();
    const all = index.search("", 1000);
    expect(all.some((h) => h.display.includes("too-deep"))).toBe(false);
    expect(all.find((h) => h.display === "~/projects")!.isDir).toBe(true);
  });

  test("lists the workspace once even though it is inside the home folder", () => {
    const { index } = tree();
    const notes = index.search("notes.md").filter((h) => h.display.endsWith("notes.md"));
    expect(notes.length).toBe(1);
  });

  test("limits results and caches the list for 60 seconds", () => {
    const { index, home } = tree();
    expect(index.search("", 3).length).toBe(3);
    writeFileSync(join(home, "fresh.txt"), "x");
    expect(index.search("fresh")).toEqual([]);
  });

  test("an absolute query matches against the full path", () => {
    const { index, home } = tree();
    expect(index.search(`${home}/projects/app/src/ma`)[0]!.path).toBe(join(home, "projects/app/src/main.ts"));
  });

  test("shows absolute paths outside the home folder", () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "cb-h-")));
    const other = realpathSync(mkdtempSync(join(tmpdir(), "cb-o-")));
    writeFileSync(join(other, "a.txt"), "x");
    const index = new FileIndex({ roots: [other], home, denied: () => false });
    expect(index.search("a.txt")[0]!.display).toBe(join(other, "a.txt"));
  });
});

describe("denied test", () => {
  test("covers the Read deny rules", () => {
    const denied = buildDeniedTest("/home/u", ["/srv/data"]);
    for (const p of ["/home/u/.ssh", "/home/u/.ssh/id", "/home/u/.aws/x/y", "/home/u/.netrc", "/home/u/.claude-personal/.credentials.json", "/etc/claude-bot/k", "/srv/data/bot.sqlite", "/home/u/claude-bot/data/x"]) {
      expect(denied(p)).toBe(true);
    }
    for (const p of ["/home/u/projects", "/home/u/.sshfoo", "/home/u/claude-bot/workspace/a"]) expect(denied(p)).toBe(false);
  });
});
