// Shiki, lazily loaded: fine-grained imports and the JavaScript regex engine.
import type { HighlighterCore } from "shiki/core";
import { loadShiki } from "./vendor.ts";

let promise: Promise<HighlighterCore> | null = null;

function load(): Promise<HighlighterCore> {
  promise ??= loadShiki().then((m) => m.create());
  return promise;
}

const ALIASES: Record<string, string> = {
  sh: "bash",
  zsh: "bash",
  shellscript: "bash",
  console: "shell",
  typescript: "ts",
  javascript: "js",
  jsx: "js",
  mjs: "js",
  py: "python",
  yml: "yaml",
  golang: "go",
  rs: "rust",
  patch: "diff",
};

/** Highlight every unhighlighted code block under root. Safe to call repeatedly. */
export async function highlightIn(root: HTMLElement): Promise<void> {
  const blocks = Array.from(root.querySelectorAll<HTMLElement>("code[data-lang]:not([data-hl])"));
  if (!blocks.length) return;
  let hl: HighlighterCore;
  try {
    hl = await load();
  } catch {
    return;
  }
  const loaded = new Set(hl.getLoadedLanguages());
  for (const el of blocks) {
    if (!el.isConnected) continue;
    const raw = (el.dataset.lang ?? "").toLowerCase();
    const lang = ALIASES[raw] ?? raw;
    el.dataset.hl = "1";
    if (!lang || !loaded.has(lang)) continue;
    try {
      const html = hl.codeToHtml(el.textContent ?? "", {
        lang,
        themes: { light: "github-light", dark: "github-dark" },
        defaultColor: false,
      });
      const tmp = document.createElement("div");
      tmp.innerHTML = html;
      const inner = tmp.querySelector("code");
      if (inner) el.innerHTML = inner.innerHTML;
    } catch {
      /* leave plain */
    }
  }
}

const EXT: Record<string, string> = {
  ts: "ts", mts: "ts", cts: "ts", tsx: "tsx", js: "js", mjs: "js", cjs: "js", jsx: "js", json: "json",
  py: "python", sh: "bash", bash: "bash", zsh: "bash", yml: "yaml", yaml: "yaml", toml: "toml",
  go: "go", rs: "rust", diff: "diff", patch: "diff",
};

export function langFromPath(path: string): string {
  const m = /\.([A-Za-z0-9]+)$/.exec(path);
  return (m && EXT[m[1]!.toLowerCase()]) || "";
}

/** Highlight code and return the inner HTML of each line, or null if the language is unknown. */
export async function highlightLines(code: string, lang: string): Promise<string[] | null> {
  const l = ALIASES[lang.toLowerCase()] ?? lang.toLowerCase();
  if (!l) return null;
  try {
    const hl = await load();
    if (!hl.getLoadedLanguages().includes(l)) return null;
    const html = hl.codeToHtml(code, { lang: l, themes: { light: "github-light", dark: "github-dark" }, defaultColor: false });
    const tmp = document.createElement("div");
    tmp.innerHTML = html;
    return Array.from(tmp.querySelectorAll(".line")).map((n) => n.innerHTML);
  } catch {
    return null;
  }
}
