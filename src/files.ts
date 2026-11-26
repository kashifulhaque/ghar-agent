import { readdirSync, realpathSync } from "node:fs";
import { basename, join, relative } from "node:path";
import { SECRET_PATHS } from "./agent/prompts.ts";
import type { FileSuggestion } from "./shared/protocol.ts";

const MAX_DEPTH = 6;
const BUDGET_MS = 300;
const CACHE_MS = 60_000;
const MAX_ENTRIES = 60_000;
const SKIP_DIRS = new Set(["node_modules", ".git"]);

interface Entry {
  path: string;
  rel: string;
  isDir: boolean;
}

function globToRegex(pattern: string): RegExp {
  const body = pattern
    .replace(/[.+^${}()|[\]\\?]/g, "\\$&")
    .replace(/\*\*/g, "\u0000")
    .replace(/\*/g, "[^/]*")
    .replace(/\u0000/g, ".*");
  return new RegExp(`^${body}$`);
}

/** Turns the Read deny rules into a test for absolute paths. A folder rule also covers the folder itself. */
export function buildDeniedTest(home: string, extraDirs: string[] = []): (absPath: string) => boolean {
  const regexes: RegExp[] = [];
  const add = (abs: string) => {
    if (abs.endsWith("/**")) {
      const dir = abs.slice(0, -3);
      regexes.push(globToRegex(dir), globToRegex(`${dir}/**`));
    } else {
      regexes.push(globToRegex(abs));
    }
  };
  for (const rule of SECRET_PATHS) {
    if (rule.startsWith("~/")) add(`${home}/${rule.slice(2)}`);
    else if (rule.startsWith("//")) add(rule.slice(1));
  }
  for (const d of extraDirs) add(`${d}/**`);
  return (p) => regexes.some((r) => r.test(p));
}

function isSubsequence(needle: string, hay: string): boolean {
  let i = 0;
  for (const c of hay) if (c === needle[i] && ++i === needle.length) return true;
  return needle.length === 0;
}

export interface FileIndexOptions {
  roots: string[];
  home: string;
  denied: (absPath: string) => boolean;
  now?: () => number;
}

/** Searches files for @ mentions with a bounded walk and a short-lived cache. */
export class FileIndex {
  private cache?: { at: number; entries: Entry[] };
  private now: () => number;

  constructor(private opts: FileIndexOptions) {
    this.now = opts.now ?? Date.now;
  }

  private walk(): Entry[] {
    const start = this.now();
    const entries: Entry[] = [];
    const visited = new Set<string>();
    for (const root of this.opts.roots) {
      let realRoot: string;
      try {
        realRoot = realpathSync(root);
      } catch {
        continue;
      }
      // Breadth-first, so shallow files are found before the time budget ends.
      let level: { dir: string }[] = [{ dir: realRoot }];
      for (let depth = 0; depth <= MAX_DEPTH && level.length > 0; depth++) {
        const next: { dir: string }[] = [];
        for (const { dir } of level) {
          if (visited.has(dir)) continue;
          visited.add(dir);
          if (this.now() - start > BUDGET_MS || entries.length >= MAX_ENTRIES) return entries;
          let items;
          try {
            items = readdirSync(dir, { withFileTypes: true });
          } catch {
            continue;
          }
          for (const item of items) {
            if (item.name.startsWith(".") || item.isSymbolicLink()) continue;
            const abs = join(dir, item.name);
            if (this.opts.denied(abs)) continue;
            if (item.isDirectory()) {
              if (SKIP_DIRS.has(item.name)) continue;
              entries.push({ path: abs, rel: relative(realRoot, abs), isDir: true });
              next.push({ dir: abs });
            } else if (item.isFile()) {
              entries.push({ path: abs, rel: relative(realRoot, abs), isDir: false });
            }
          }
        }
        level = next;
      }
    }
    return entries;
  }

  private entries(): Entry[] {
    const t = this.now();
    if (!this.cache || t - this.cache.at > CACHE_MS) this.cache = { at: t, entries: this.walk() };
    return this.cache.entries;
  }

  search(query: string, limit = 50): FileSuggestion[] {
    let q = query.trim().toLowerCase();
    const absolute = q.startsWith("/");
    if (q.startsWith("~/")) q = q.slice(2);
    else if (q.startsWith("./")) q = q.slice(2);

    const scored: { e: Entry; key: [number, number] }[] = [];
    for (const e of this.entries()) {
      const target = (absolute ? e.path : e.rel).toLowerCase();
      if (!isSubsequence(q, target)) continue;
      const baseHit = q === "" || isSubsequence(q, basename(e.path).toLowerCase());
      scored.push({ e, key: [baseHit ? 0 : 1, e.rel.length] });
    }
    scored.sort((a, b) => a.key[0] - b.key[0] || a.key[1] - b.key[1] || (a.e.path < b.e.path ? -1 : 1));
    return scored.slice(0, limit).map(({ e }) => ({
      path: e.path,
      display: e.path.startsWith(`${this.opts.home}/`) ? `~/${e.path.slice(this.opts.home.length + 1)}` : e.path,
      isDir: e.isDir,
    }));
  }
}
