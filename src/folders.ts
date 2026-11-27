import { readdirSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, sep } from "node:path";
import { UserError } from "./errors.ts";
import { buildDeniedTest } from "./files.ts";
import type { Config } from "./config.ts";
import type { FolderListing } from "./shared/protocol.ts";

/** The folders a working folder can come from. */
export type FolderPolicy = Pick<Config, "homeDir" | "workspaceDir" | "dataDir" | "repoDir">;

const MAX_ENTRIES = 500;

function real(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/** True when `path` is `dir` or inside it. Both must be real paths. */
export function isInside(path: string, dir: string): boolean {
  return path === dir || path.startsWith(dir.endsWith(sep) ? dir : `${dir}${sep}`);
}

/**
 * Checks that a folder can be a working folder and returns its real path. The path must be
 * absolute and an existing folder, and its real path (after links such as /home to /var/home) must be
 * in the home folder or the workspace. The server's data folder and code folder, and anything inside
 * them, are refused, except for the workspace, which lives inside the code folder by default.
 * Folders that hold secrets and the Claude configuration folders are refused too.
 * Throws a UserError that says what is wrong.
 */
export function resolveFolder(policy: FolderPolicy, input: string): string {
  if (typeof input !== "string" || !input.startsWith("/") || input.includes("\0")) {
    throw new UserError("Choose an absolute folder path.");
  }
  let path: string;
  try {
    path = realpathSync(input);
  } catch {
    throw new UserError(`The folder ${input} doesn't exist.`);
  }
  try {
    if (!statSync(path).isDirectory()) throw new UserError(`${input} isn't a folder.`);
  } catch (err) {
    if (err instanceof UserError) throw err;
    throw new UserError(`The folder ${input} can't be read.`);
  }

  const home = real(policy.homeDir);
  const workspace = real(policy.workspaceDir);
  const data = real(policy.dataDir);
  const repo = real(policy.repoDir);

  if (isInside(path, data) && !isInside(path, workspace)) {
    throw new UserError("That folder holds the server's data. Choose another folder.");
  }
  if (isInside(path, workspace)) {
    // The workspace is the one place inside the code folder that the agent works in.
  } else if (isInside(path, repo)) {
    throw new UserError("That folder holds the server's code. Choose another folder.");
  } else if (!isInside(path, home)) {
    throw new UserError("Choose a folder in your home folder or the workspace.");
  }
  if (buildDeniedTest(home, [data])(path)) throw new UserError("That folder holds secrets. Choose another folder.");
  // The agent can't change ~/.claude*, and a working folder there would expose its settings.
  const first = isInside(path, home) ? (path.slice(home.length + 1).split(sep)[0] ?? "") : "";
  if (first.startsWith(".claude")) throw new UserError("That folder holds Claude's settings. Choose another folder.");
  return path;
}

/** Like resolveFolder, but returns null instead of throwing. */
export function tryResolveFolder(policy: FolderPolicy, input: string): string | null {
  try {
    return resolveFolder(policy, input);
  } catch (err) {
    if (err instanceof UserError) return null;
    throw err;
  }
}

/**
 * Lists the subfolders of a folder the agent could work in. Folders that couldn't be chosen are left
 * out. Hidden folders (names that start with ".") come last.
 */
export function listFolders(policy: FolderPolicy, input: string, recents: string[] = []): FolderListing {
  const path = resolveFolder(policy, input);
  const entries: FolderListing["entries"] = [];
  let truncated = false;
  let items: string[] = [];
  try {
    items = readdirSync(path);
  } catch {
    throw new UserError("That folder can't be read.");
  }
  for (const name of items.sort((a, b) => a.localeCompare(b))) {
    const child = join(path, name);
    let target: string | null = null;
    try {
      if (!statSync(child).isDirectory()) continue;
      target = tryResolveFolder(policy, child);
    } catch {
      continue;
    }
    if (!target) continue;
    if (entries.length >= MAX_ENTRIES) {
      truncated = true;
      break;
    }
    entries.push({ name, path: target, hidden: name.startsWith(".") });
  }
  entries.sort((a, b) => Number(a.hidden) - Number(b.hidden));

  const parent = dirname(path);
  const parentOk = parent !== path ? tryResolveFolder(policy, parent) : null;
  const home = real(policy.homeDir);
  const workspace = real(policy.workspaceDir);
  return {
    path,
    name: basename(path) || path,
    parent: parentOk,
    entries,
    truncated,
    shortcuts: [
      { label: "Home", path: home },
      { label: "Workspace", path: workspace },
    ],
    recents: recents.map((p) => tryResolveFolder(policy, p)).filter((p): p is string => p !== null),
  };
}
