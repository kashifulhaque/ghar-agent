import { lstatSync, mkdirSync, readdirSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join, sep } from "node:path";
import { buildDeniedTest } from "./files.ts";
import { SECURITY_HEADERS } from "./http/security.ts";
import { isInside, type FolderPolicy } from "./folders.ts";
import { MAX_UPLOAD_BYTES } from "./uploads.ts";
import type { BrowseEntry, BrowseListing } from "./shared/protocol.ts";

/** The most entries one listing returns. */
export const MAX_BROWSE_ENTRIES = 2000;

/** The most entries a recursive delete checks before it refuses. */
const MAX_DELETE_WALK = 100_000;

/** An error with the HTTP status the route returns. */
export class BrowseError extends Error {
  constructor(
    readonly status: 400 | 403 | 404 | 409 | 413,
    message: string,
  ) {
    super(message);
  }
}

function real(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/**
 * Cleans a file or folder name from a client. Keeps the name's own characters, but drops path
 * separators, control characters, and surrounding spaces. Returns null when nothing usable is left.
 */
export function cleanName(name: string): string | null {
  const base = (name.split(/[\\/]/).pop() ?? "").replace(/[\u0000-\u001f\u007f]/g, "").trim();
  if (base === "" || base === "." || base === "..") return null;
  if (Buffer.byteLength(base) > 255) return null;
  return base;
}

const TEXT_TYPE = "text/plain; charset=utf-8";
const IMAGE_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".bmp": "image/bmp",
  ".ico": "image/x-icon",
  ".svg": "image/svg+xml",
};
const TEXT_EXTENSIONS = new Set(
  (
    "txt md markdown rst log csv tsv json jsonc json5 yaml yml toml ini cfg conf env properties xml " +
    "js mjs cjs jsx ts tsx py rb go rs java kt swift c h cc cpp hpp cs php sh bash zsh fish ps1 sql " +
    "css scss sass less lock gitignore gitattributes editorconfig dockerignore service timer"
  ).split(" "),
);
const TEXT_NAMES = new Set(["makefile", "dockerfile", "readme", "license", "changelog", "procfile", "gemfile", "caddyfile"]);

export interface FileKind {
  mime: string;
  /** False when the browser can't safely show the type in a tab, so the response is a download. */
  inline: boolean;
  pdf: boolean;
}

/** Picks a Content-Type from the file name. Text types are served as plain text so they can't run. */
export function fileKind(name: string): FileKind {
  const lower = name.toLowerCase();
  const ext = extname(lower);
  if (IMAGE_TYPES[ext]) return { mime: IMAGE_TYPES[ext], inline: true, pdf: false };
  if (ext === ".pdf") return { mime: "application/pdf", inline: true, pdf: true };
  if (ext === ".html" || ext === ".htm") return { mime: "text/html; charset=utf-8", inline: true, pdf: false };
  if (TEXT_EXTENSIONS.has(ext.slice(1)) || TEXT_NAMES.has(lower) || TEXT_EXTENSIONS.has(lower.replace(/^\./, ""))) {
    return { mime: TEXT_TYPE, inline: true, pdf: false };
  }
  return { mime: "application/octet-stream", inline: false, pdf: false };
}

function contentDisposition(disposition: "inline" | "attachment", name: string): string {
  const ascii = name.replace(/[^\x20-\x7e]|["\\]/g, "_");
  return `${disposition}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

/** What `fileResponse` needs to know about a file that passed the checks. */
export interface BrowseFile {
  path: string;
  name: string;
  size: number;
}

/**
 * Builds the response for a file. With `download`, the browser saves it. Otherwise types that are safe
 * to show open in the tab. A CSP sandbox, plus nosniff, keeps HTML and SVG from running script in the
 * app's origin. PDFs can't be sandboxed (the viewer breaks), so they get only a same-origin frame rule.
 */
export function fileResponse(file: BrowseFile, download: boolean): Response {
  const kind = fileKind(file.name);
  const attachment = download || !kind.inline;
  const headers: Record<string, string> = {
    ...SECURITY_HEADERS,
    "Content-Type": kind.mime,
    "Content-Disposition": contentDisposition(attachment ? "attachment" : "inline", file.name),
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "private, no-store",
  };
  if (kind.pdf) {
    headers["Content-Security-Policy"] = "frame-ancestors 'self'";
    headers["X-Frame-Options"] = "SAMEORIGIN";
  } else {
    headers["Content-Security-Policy"] = "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:";
  }
  return new Response(Bun.file(file.path), { headers });
}

/** The home-relative files the agent can't change either, because changing them persists code. */
const PROTECTED_HOME_FILES = [".bashrc", ".bash_profile", ".profile", ".zshrc"];

/**
 * Browses, reads, and changes files on the server for the owner. Every path is resolved with
 * realpath first, so links and `..` can't lead out of the allowed folders. Secrets, the server's data
 * and code folders, and the Claude configuration folders are hidden from listings and refused with a
 * 403 when asked for by name. Writes are refused in places the agent can't change either.
 */
export class Browser {
  private home: string;
  private workspace: string;
  private data: string;
  private repo: string;
  private denied: (abs: string) => boolean;

  constructor(policy: FolderPolicy) {
    this.home = real(policy.homeDir);
    this.workspace = real(policy.workspaceDir);
    this.data = real(policy.dataDir);
    this.repo = real(policy.repoDir);
    this.denied = buildDeniedTest(this.home, [this.data]);
  }

  /** Returns why a real path can't be browsed, or null when it can. */
  private refusal(path: string): string | null {
    const inWorkspace = isInside(path, this.workspace);
    if (isInside(path, this.data) && !inWorkspace) return "That path holds the server's data.";
    if (!inWorkspace) {
      if (isInside(path, this.repo)) return "That path holds the server's code.";
      if (!isInside(path, this.home)) return "That path is outside your home folder and the workspace.";
    }
    if (this.denied(path)) return "That path holds secrets.";
    if (isInside(path, this.home)) {
      const first = path.slice(this.home.length + 1).split(sep)[0] ?? "";
      if (first.startsWith(".claude")) return "That path holds Claude's settings.";
    }
    return null;
  }

  /** Returns why a real path can't be changed, or null when it can. */
  private writeRefusal(path: string): string | null {
    const refused = this.refusal(path);
    if (refused) return refused;
    if (isInside(path, this.home)) {
      const rel = path.slice(this.home.length + 1);
      if (PROTECTED_HOME_FILES.includes(rel) || isInside(rel, ".config/systemd")) return "That location is protected. Change it from the terminal.";
    }
    if (path.split(sep).includes(".claude")) return "That location is protected. Change it from the terminal.";
    return null;
  }

  private checkInput(input: unknown): string {
    if (typeof input !== "string" || !input.startsWith("/") || input.includes("\0")) {
      throw new BrowseError(400, "The path must be absolute.");
    }
    return input;
  }

  /** Resolves a path to its real path and checks it. Throws 400, 403, or 404. */
  resolve(input: unknown): string {
    const raw = this.checkInput(input);
    let path: string;
    try {
      path = realpathSync(raw);
    } catch {
      throw new BrowseError(404, "That path doesn't exist.");
    }
    const refused = this.refusal(path);
    if (refused) throw new BrowseError(403, refused);
    return path;
  }

  private resolveDir(input: unknown): string {
    const path = this.resolve(input);
    if (!statSync(path).isDirectory()) throw new BrowseError(400, "That path isn't a folder.");
    return path;
  }

  /**
   * Resolves the folder that holds an entry and returns the entry's own path in it. A link is not
   * followed, so deleting or renaming a link changes the link and not its target.
   */
  private resolveEntry(input: unknown): { parent: string; path: string; name: string } {
    const raw = this.checkInput(input);
    const name = basename(raw);
    if (name === "" || name === "." || name === "..") throw new BrowseError(400, "That path isn't a file or folder.");
    const parent = this.resolveDir(dirname(raw));
    const path = join(parent, name);
    try {
      lstatSync(path);
    } catch {
      throw new BrowseError(404, "That path doesn't exist.");
    }
    const refused = this.refusal(path);
    if (refused) throw new BrowseError(403, refused);
    return { parent, path, name };
  }

  private toEntry(name: string, path: string, isLink: boolean, st: { isDirectory(): boolean; size: number; mtime: Date }): BrowseEntry {
    return {
      name,
      path,
      isDir: st.isDirectory(),
      size: st.isDirectory() ? 0 : st.size,
      modifiedAt: st.mtime.toISOString(),
      hidden: name.startsWith("."),
      isLink,
    };
  }

  /** Lists a folder: folders first, then files, each sorted by name. Entries that can't be browsed are left out. */
  list(input: unknown): BrowseListing {
    const path = this.resolveDir(input);
    let items;
    try {
      items = readdirSync(path, { withFileTypes: true });
    } catch {
      throw new BrowseError(403, "That folder can't be read.");
    }
    const kept: { name: string; child: string; isLink: boolean; isDir: boolean }[] = [];
    for (const item of items) {
      const child = join(path, item.name);
      if (this.refusal(child)) continue;
      if (item.isSymbolicLink()) {
        try {
          const target = realpathSync(child);
          if (this.refusal(target)) continue;
          kept.push({ name: item.name, child, isLink: true, isDir: statSync(target).isDirectory() });
        } catch {
          continue; // a broken link
        }
      } else if (item.isDirectory() || item.isFile()) {
        kept.push({ name: item.name, child, isLink: false, isDir: item.isDirectory() });
      }
    }
    kept.sort((a, b) => Number(b.isDir) - Number(a.isDir) || a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" }));
    const entries: BrowseEntry[] = [];
    for (const k of kept.slice(0, MAX_BROWSE_ENTRIES)) {
      try {
        entries.push(this.toEntry(k.name, k.child, k.isLink, statSync(k.child)));
      } catch {
        // The entry vanished or can't be read since the folder was listed.
      }
    }
    const parentPath = dirname(path);
    return {
      path,
      name: basename(path) || path,
      parent: parentPath !== path && !this.refusal(parentPath) ? parentPath : null,
      entries,
      total: kept.length,
      truncated: kept.length > MAX_BROWSE_ENTRIES,
      shortcuts: [
        { label: "Home", path: this.home },
        { label: "Workspace", path: this.workspace },
      ],
    };
  }

  /** Checks that a path is a regular file the owner can read and returns what the file route needs. */
  file(input: unknown): BrowseFile {
    const path = this.resolve(input);
    const st = statSync(path);
    if (!st.isFile()) throw new BrowseError(400, "That path isn't a file.");
    return { path, name: basename(path), size: st.size };
  }

  /** Saves an uploaded file in a folder. Without `overwrite`, an existing name is a 409. */
  async upload(dirInput: unknown, file: File, overwrite = false): Promise<BrowseEntry> {
    const dir = this.resolveDir(dirInput);
    const refused = this.writeRefusal(dir);
    if (refused) throw new BrowseError(403, refused);
    if (file.size > MAX_UPLOAD_BYTES) throw new BrowseError(413, "The file is larger than 25 MB.");
    const name = cleanName(file.name);
    if (!name) throw new BrowseError(400, "The file needs a name.");
    const path = join(dir, name);
    const refusedFile = this.writeRefusal(path);
    if (refusedFile) throw new BrowseError(403, refusedFile);
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (bytes.length > MAX_UPLOAD_BYTES) throw new BrowseError(413, "The file is larger than 25 MB.");
    try {
      const existing = lstatSync(path);
      if (!overwrite) throw new BrowseError(409, `"${name}" already exists here.`);
      // Writing through a link would change a file that was never listed here.
      if (!existing.isFile()) throw new BrowseError(409, `"${name}" exists and isn't a regular file.`);
    } catch (err) {
      if (err instanceof BrowseError) throw err;
    }
    try {
      writeFileSync(path, bytes, { flag: overwrite ? "w" : "wx", mode: 0o644 });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") throw new BrowseError(409, `"${name}" already exists here.`);
      throw new BrowseError(403, "The file can't be written here.");
    }
    return this.toEntry(name, path, false, statSync(path));
  }

  /** Creates one new folder. The parent must exist. */
  mkdir(input: unknown): BrowseEntry {
    const raw = this.checkInput(input);
    const name = cleanName(basename(raw));
    if (!name || name !== basename(raw)) throw new BrowseError(400, "The folder needs a valid name.");
    const parent = this.resolveDir(dirname(raw));
    const path = join(parent, name);
    const refused = this.writeRefusal(path);
    if (refused) throw new BrowseError(403, refused);
    try {
      mkdirSync(path, { mode: 0o755 });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") throw new BrowseError(409, `"${name}" already exists here.`);
      throw new BrowseError(403, "The folder can't be created here.");
    }
    return this.toEntry(name, path, false, statSync(path));
  }

  /** Renames a file or folder inside its own folder. */
  rename(input: unknown, newName: string): BrowseEntry {
    const entry = this.resolveEntry(input);
    const name = cleanName(newName);
    if (!name || name !== newName.trim()) throw new BrowseError(400, "The new name isn't valid.");
    const refused = this.writeRefusal(entry.path);
    if (refused) throw new BrowseError(403, refused);
    const target = join(entry.parent, name);
    const refusedTarget = this.writeRefusal(target);
    if (refusedTarget) throw new BrowseError(403, refusedTarget);
    try {
      lstatSync(target);
      throw new BrowseError(409, `"${name}" already exists here.`);
    } catch (err) {
      if (err instanceof BrowseError) throw err;
    }
    try {
      renameSync(entry.path, target);
    } catch {
      throw new BrowseError(403, "The entry can't be renamed.");
    }
    const st = lstatSync(target);
    return this.toEntry(name, target, st.isSymbolicLink(), statSync(target));
  }

  /** True when a folder holds anything this class refuses to touch. Stops at a limit. */
  private holdsRestricted(dir: string): boolean {
    let seen = 0;
    const stack = [dir];
    while (stack.length > 0) {
      const current = stack.pop() as string;
      let items;
      try {
        items = readdirSync(current, { withFileTypes: true });
      } catch {
        return true;
      }
      for (const item of items) {
        const child = join(current, item.name);
        if (++seen > MAX_DELETE_WALK || this.writeRefusal(child)) return true;
        // A link is deleted as a link, so its target doesn't matter.
        if (item.isDirectory()) stack.push(child);
      }
    }
    return false;
  }

  /**
   * Deletes a file, a link, or a folder. A folder must be empty unless `recursive` is set. Deleting
   * the home folder, the workspace, or a folder that holds either is refused, as is a recursive delete
   * of a folder that holds anything protected.
   */
  remove(input: unknown, recursive = false): void {
    const entry = this.resolveEntry(input);
    const refused = this.writeRefusal(entry.path);
    if (refused) throw new BrowseError(403, refused);
    const st = lstatSync(entry.path);
    if (!st.isDirectory()) {
      try {
        unlinkSync(entry.path);
      } catch {
        throw new BrowseError(403, "The file can't be deleted.");
      }
      return;
    }
    if (isInside(this.home, entry.path) || isInside(this.workspace, entry.path)) {
      throw new BrowseError(403, "That folder can't be deleted.");
    }
    if (readdirSync(entry.path).length > 0) {
      if (!recursive) throw new BrowseError(409, "The folder isn't empty.");
      if (this.holdsRestricted(entry.path)) throw new BrowseError(403, "That folder holds protected files, so it can't be deleted here.");
    }
    try {
      rmSync(entry.path, { recursive: true });
    } catch {
      throw new BrowseError(403, "The folder can't be deleted.");
    }
  }
}
