import { Marked, type Tokens, type TokenizerAndRendererExtension } from "marked";
import remend from "remend";

// Model output is untrusted. Raw HTML is escaped, links are limited to a few
// protocols, and images are never fetched (they would leak a request).

export function esc(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function safeHref(href: string): string | null {
  try {
    const u = new URL(href);
    return ["http:", "https:", "mailto:"].includes(u.protocol) ? u.href : null;
  } catch {
    return null;
  }
}

/** Code as one span per line, so lines can be numbered whether or not Shiki runs. */
export function codeHtml(text: string): string {
  return text
    .split("\n")
    .map((l) => `<span class="line">${esc(l)}</span>`)
    .join("\n");
}

// Math: $...$ inline and $$...$$ blocks. The TeX stays as escaped text until KaTeX
// renders it (lazily, with trust off); nothing from the model reaches innerHTML raw.
const mathBlock: TokenizerAndRendererExtension = {
  name: "mathBlock",
  level: "block",
  start: (src) => {
    const i = src.indexOf("$$");
    return i < 0 ? undefined : i;
  },
  tokenizer(src) {
    const m = /^\$\$\n?([\s\S]+?)\n?\$\$(?:\n|$)/.exec(src);
    if (m) return { type: "mathBlock", raw: m[0], text: m[1]!.trim() };
    return undefined;
  },
  renderer: (t) => `<div class="math-block"><span class="math" data-display="1">${esc(String(t.text))}</span></div>`,
};
const mathInline: TokenizerAndRendererExtension = {
  name: "mathInline",
  level: "inline",
  start: (src) => {
    const i = src.indexOf("$");
    return i < 0 ? undefined : i;
  },
  tokenizer(src) {
    let m = /^\$\$([^\n]+?)\$\$/.exec(src);
    if (m) return { type: "mathInline", raw: m[0], text: m[1]!.trim(), display: true };
    m = /^\$(?!\s)((?:\\.|[^$\\\n])+?)(?<!\s)\$(?!\d)/.exec(src);
    if (m) return { type: "mathInline", raw: m[0], text: m[1]!, display: false };
    return undefined;
  },
  renderer: (t) => `<span class="math" data-display="${t.display ? "1" : "0"}">${esc(String(t.text))}</span>`,
};

const marked = new Marked({ gfm: true, breaks: false, async: false });

marked.use({
  extensions: [mathBlock, mathInline],
  renderer: {
    html({ text }: Tokens.HTML | Tokens.Tag) {
      return esc(text);
    },
    code({ text, lang }: Tokens.Code) {
      const l = (lang ?? "").trim().split(/\s+/)[0] ?? "";
      const label = l.replace(/[^\w+#.-]/g, "").slice(0, 24);
      if (label.toLowerCase() === "mermaid") {
        return (
          `<div class="mermaid-block" data-src="${esc(text)}"><div class="code"><div class="code-bar"><span>mermaid</span></div>` +
          `<pre><code>${codeHtml(text)}</code></pre></div></div>`
        );
      }
      const long = text.split("\n").length > 12;
      return (
        `<div class="code${long ? " numbered" : ""}"><div class="code-bar"><span>${esc(label || "text")}</span>` +
        `<span class="code-tools"><button type="button" class="code-btn" data-wrap aria-pressed="false">Wrap</button>` +
        `<button type="button" class="code-btn" data-copy>Copy</button></span></div>` +
        `<pre><code data-lang="${esc(label)}">${codeHtml(text)}</code></pre></div>`
      );
    },
    link(this: { parser: { parseInline(t: Tokens.Generic[]): string } }, { href, title, tokens }: Tokens.Link) {
      const inner = this.parser.parseInline(tokens);
      const safe = safeHref(href);
      if (!safe) return inner;
      const t = title ? ` title="${esc(title)}"` : "";
      return `<a href="${esc(safe)}"${t} target="_blank" rel="noopener noreferrer nofollow">${inner}</a>`;
    },
    image({ text, href }: Tokens.Image) {
      const safe = safeHref(href);
      const label = esc(text || "image");
      return safe
        ? `<a href="${esc(safe)}" target="_blank" rel="noopener noreferrer nofollow">[image: ${label}]</a>`
        : `[image: ${label}]`;
    },
  },
});

export function renderMarkdown(text: string, streaming = false): string {
  const src = streaming ? remend(text, { linkMode: "text-only" }) : text;
  return marked.parse(src) as string;
}
