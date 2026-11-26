// Lazy renderers for math and diagrams. Nothing here loads until a message has
// a formula or a mermaid block.
import { isDark } from "./theme.ts";
import { loadKatex, loadMermaid } from "./vendor.ts";

let katexP: ReturnType<typeof loadKatex> | null = null;
let mermaidP: ReturnType<typeof loadMermaid> | null = null;
let mermaidN = 0;

// KaTeX's stylesheet and fonts are served from /katex/ (web/public/katex/). Importing the
// CSS through the bundler would inline every font into the main stylesheet.
let cssP: Promise<void> | null = null;
function katexCss(): Promise<void> {
  cssP ??= new Promise((res) => {
    const l = document.createElement("link");
    l.rel = "stylesheet";
    l.href = "/katex/katex.min.css";
    l.onload = l.onerror = () => res();
    document.head.appendChild(l);
  });
  return cssP;
}

export async function renderMath(root: HTMLElement): Promise<void> {
  const els = Array.from(root.querySelectorAll<HTMLElement>(".math:not([data-done])"));
  if (!els.length) return;
  katexP ??= Promise.all([loadKatex(), katexCss()]).then(([k]) => k);
  const katex = (await katexP).default;
  for (const el of els) {
    el.dataset.done = "1";
    try {
      katex.render(el.textContent ?? "", el, {
        displayMode: el.dataset.display === "1",
        throwOnError: false,
        trust: false,
        strict: "ignore",
        output: "htmlAndMathml",
      });
    } catch {
      /* leave the TeX source visible */
    }
  }
}

export async function renderMermaid(root: HTMLElement): Promise<void> {
  const mode = isDark() ? "dark" : "light";
  const els = Array.from(root.querySelectorAll<HTMLElement>(".mermaid-block[data-src]")).filter(
    (el) => el.dataset.done !== mode && el.dataset.failed !== "1",
  );
  if (!els.length) return;
  mermaidP ??= loadMermaid();
  const mermaid = (await mermaidP).default;
  mermaid.initialize({
    startOnLoad: false,
    securityLevel: "strict",
    theme: mode === "dark" ? "dark" : "neutral",
    fontFamily: '"Hanken Grotesk", system-ui, sans-serif',
    suppressErrorRendering: true,
  });
  for (const el of els) {
    if (!el.isConnected) continue;
    try {
      const { svg } = await mermaid.render(`mmd${++mermaidN}`, el.dataset.src ?? "");
      el.dataset.done = mode;
      el.innerHTML = `<div class="mermaid-svg" role="img" aria-label="Diagram">${svg}</div>`;
    } catch {
      el.dataset.failed = "1"; // keep the source visible
      el.insertAdjacentHTML("beforeend", '<p class="tin-note">Couldn’t draw this diagram. The source is above.</p>');
    }
  }
}
