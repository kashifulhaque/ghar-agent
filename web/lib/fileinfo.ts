// Pure helpers for the file browser: file types, sizes, and breadcrumbs. No state, so tests can import it.

/** The largest file the preview loads. Larger files offer a download. */
export const PREVIEW_MAX_BYTES = 1024 * 1024;

/** Above this size the preview skips syntax highlighting. */
export const HIGHLIGHT_MAX_BYTES = 200 * 1024;

export type PreviewKind = "image" | "pdf" | "markdown" | "text" | "none";

const IMAGES = new Set(["png", "jpg", "jpeg", "gif", "webp", "avif", "bmp", "ico", "svg"]);
const MARKDOWN = new Set(["md", "markdown"]);
// Types that are never text, so the preview doesn't fetch them to check.
const BINARY = new Set([
  "zip", "gz", "tgz", "bz2", "xz", "zst", "7z", "rar", "tar", "iso", "dmg", "pkg", "deb", "rpm", "exe", "dll", "so", "dylib", "bin", "o", "a",
  "mp3", "m4a", "wav", "flac", "ogg", "mp4", "mov", "mkv", "avi", "webm", "heic", "tiff", "psd", "sqlite", "db", "woff", "woff2", "ttf", "otf",
  "doc", "docx", "xls", "xlsx", "ppt", "pptx", "odt", "ods", "epub", "class", "jar", "wasm", "pyc",
]);
const LANGS: Record<string, string> = {
  ts: "ts", mts: "ts", cts: "ts", tsx: "tsx", js: "js", mjs: "js", cjs: "js", jsx: "js", json: "json", jsonc: "json",
  py: "python", sh: "bash", bash: "bash", zsh: "bash", yml: "yaml", yaml: "yaml", toml: "toml", go: "go", rs: "rust",
  diff: "diff", patch: "diff",
};
const NAME_LANGS: Record<string, string> = { ".bashrc": "bash", ".zshrc": "bash", ".profile": "bash", ".bash_profile": "bash" };

/** The lowercase extension without the dot, or "" when the name has none (dotfiles have none). */
export function extOf(name: string): string {
  const i = name.lastIndexOf(".");
  return i > 0 ? name.slice(i + 1).toLowerCase() : "";
}

/**
 * How the preview shows a file, decided from its name alone. "text" covers code and anything not known
 * to be binary; the preview still checks the bytes. "none" shows only details and Download.
 */
export function previewKind(name: string): PreviewKind {
  const ext = extOf(name);
  if (IMAGES.has(ext)) return "image";
  if (ext === "pdf") return "pdf";
  if (MARKDOWN.has(ext)) return "markdown";
  if (BINARY.has(ext)) return "none";
  return "text";
}

/** The Shiki language for a file name, or "" when it has no highlighting. */
export function langFor(name: string): string {
  return NAME_LANGS[name.toLowerCase()] ?? LANGS[extOf(name)] ?? "";
}

/** Formats a byte count, for example "1.5 MB". */
export function fmtSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10240 ? 1 : 0)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(bytes < 10 * 1024 * 1024 ? 1 : 0)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(1)} GB`;
}

/** True when the bytes look like text: valid UTF-8 with no NUL bytes. */
export function looksLikeText(bytes: Uint8Array): boolean {
  if (bytes.includes(0)) return false;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return true;
  } catch {
    return false;
  }
}

export interface Crumb {
  label: string;
  path: string;
  /** False for folders above the shortcut root, which the server may refuse. */
  link: boolean;
}

/**
 * Breadcrumbs for a folder. They start at the longest shortcut root that contains the path (Home or
 * Workspace), so every linked crumb is a folder the server allows.
 */
export function crumbsFor(path: string, shortcuts: { label: string; path: string }[]): Crumb[] {
  const inside = (p: string, root: string) => p === root || p.startsWith(root.endsWith("/") ? root : `${root}/`);
  const root = [...shortcuts].sort((a, b) => b.path.length - a.path.length).find((s) => inside(path, s.path));
  if (!root) return [{ label: path, path, link: false }];
  const crumbs: Crumb[] = [{ label: root.label, path: root.path, link: true }];
  let at = root.path;
  for (const part of path.slice(root.path.length).split("/").filter(Boolean)) {
    at = `${at === "/" ? "" : at}/${part}`;
    crumbs.push({ label: part, path: at, link: true });
  }
  return crumbs;
}

/** The URL of a file on the server. With `download`, the browser saves it. */
export function fileUrl(path: string, download = false): string {
  return `/api/browse/file?path=${encodeURIComponent(path)}${download ? "&download=1" : ""}`;
}
