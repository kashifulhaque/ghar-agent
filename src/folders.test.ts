import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UserError } from "./errors.ts";
import { type FolderPolicy, listFolders, resolveFolder } from "./folders.ts";

const root = () => realpathSync(mkdtempSync(join(tmpdir(), "cb-fold-")));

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
  for (const d of [policy.dataDir, policy.workspaceDir, join(repo, "src"), join(home, "projects", "app"), join(home, ".ssh")]) {
    mkdirSync(d, { recursive: true });
  }
  return { home, policy };
}

const refused = (fn: () => unknown, pattern: RegExp) => {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(UserError);
    expect((err as Error).message).toMatch(pattern);
    return;
  }
  throw new Error("Expected the call to throw.");
};

describe("resolveFolder", () => {
  test("accepts the home folder, a folder in it, and the workspace", () => {
    const { home, policy } = layout();
    expect(resolveFolder(policy, home)).toBe(home);
    expect(resolveFolder(policy, join(home, "projects", "app"))).toBe(join(home, "projects", "app"));
    expect(resolveFolder(policy, policy.workspaceDir)).toBe(policy.workspaceDir);
    mkdirSync(join(policy.workspaceDir, "bots"));
    expect(resolveFolder(policy, join(policy.workspaceDir, "bots"))).toBe(join(policy.workspaceDir, "bots"));
  });

  test("refuses relative paths, missing paths, and files", () => {
    const { home, policy } = layout();
    refused(() => resolveFolder(policy, "projects"), /absolute/);
    refused(() => resolveFolder(policy, join(home, "nope")), /doesn't exist/);
    writeFileSync(join(home, "note.txt"), "x");
    refused(() => resolveFolder(policy, join(home, "note.txt")), /isn't a folder/);
  });

  test("refuses the data folder and the code folder, and anything inside them", () => {
    const { policy } = layout();
    refused(() => resolveFolder(policy, policy.dataDir), /data/);
    mkdirSync(join(policy.dataDir, "uploads"));
    refused(() => resolveFolder(policy, join(policy.dataDir, "uploads")), /data/);
    refused(() => resolveFolder(policy, policy.repoDir), /code/);
    refused(() => resolveFolder(policy, join(policy.repoDir, "src")), /code/);
  });

  test("refuses folders outside the home folder, except the workspace", () => {
    const { policy } = layout();
    const outside = root();
    refused(() => resolveFolder(policy, outside), /home folder/);
    refused(() => resolveFolder(policy, "/"), /home folder/);
    // A workspace outside the home folder is still allowed.
    expect(resolveFolder({ ...policy, workspaceDir: outside }, outside)).toBe(outside);
  });

  test("refuses folders that hold secrets or Claude's settings", () => {
    const { home, policy } = layout();
    refused(() => resolveFolder(policy, join(home, ".ssh")), /secrets/);
    mkdirSync(join(home, ".claude-personal"));
    refused(() => resolveFolder(policy, join(home, ".claude-personal")), /settings/);
  });

  test("resolves links, so a symlinked home spelling is accepted", () => {
    // On Bazzite /home links to /var/home, and the config holds the real path.
    const { home, policy } = layout();
    const holder = root();
    const link = join(holder, "home-link");
    symlinkSync(home, link);
    const resolved = resolveFolder(policy, join(link, "projects", "app"));
    expect(resolved).toBe(join(home, "projects", "app"));
  });

  test("refuses a link that leads out of the allowed folders", () => {
    const { home, policy } = layout();
    const outside = root();
    symlinkSync(outside, join(home, "escape"));
    refused(() => resolveFolder(policy, join(home, "escape")), /home folder/);
    // A link into the data folder resolves to the data folder.
    symlinkSync(policy.dataDir, join(home, "to-data"));
    refused(() => resolveFolder(policy, join(home, "to-data")), /data/);
  });
});

describe("listFolders", () => {
  test("lists subfolders only, with hidden ones last, and leaves out refused ones", () => {
    const { home, policy } = layout();
    writeFileSync(join(home, "file.txt"), "x");
    mkdirSync(join(home, ".config"));
    mkdirSync(join(home, "Alpha"));
    mkdirSync(join(home, ".claude"));
    const list = listFolders(policy, home, []);
    expect(list.path).toBe(home);
    // The code folder, .ssh, and .claude are refused, so they don't show.
    expect(list.entries.map((e) => e.name)).toEqual(["Alpha", "projects", ".config"]);
    expect(list.entries.map((e) => e.hidden)).toEqual([false, false, true]);
    expect(list.parent).toBeNull();
    expect(list.shortcuts).toEqual([
      { label: "Home", path: home },
      { label: "Workspace", path: policy.workspaceDir },
    ]);
  });

  test("gives the parent when it is allowed, and drops recents that are no longer allowed", () => {
    const { home, policy } = layout();
    const app = join(home, "projects", "app");
    const list = listFolders(policy, app, [join(home, "projects"), join(home, "gone"), policy.dataDir]);
    expect(list.parent).toBe(join(home, "projects"));
    expect(list.recents).toEqual([join(home, "projects")]);
    expect(list.entries).toEqual([]);
  });

  test("refuses a folder that can't be chosen", () => {
    const { policy } = layout();
    refused(() => listFolders(policy, policy.dataDir), /data/);
  });
});
