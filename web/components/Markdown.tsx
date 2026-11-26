import { useEffect, useMemo, useRef } from "preact/hooks";
import { highlightIn } from "../lib/highlight.ts";
import { renderMarkdown } from "../lib/markdown.ts";
import { renderMath, renderMermaid } from "../lib/rich.ts";
import { themeTick } from "../lib/theme.ts";

export function Markdown({ text, streaming = false }: { text: string; streaming?: boolean }) {
  const html = useMemo(() => renderMarkdown(text, streaming), [text, streaming]);
  const ref = useRef<HTMLDivElement>(null);
  const tick = themeTick.value;

  useEffect(() => {
    const el = ref.current;
    if (!el || streaming) return;
    void highlightIn(el);
    void renderMath(el);
    void renderMermaid(el);
  }, [html, streaming, tick]);

  const onClick = (e: MouseEvent) => {
    const t = e.target as HTMLElement;
    const copy = t.closest<HTMLElement>("[data-copy]");
    if (copy) {
      const code = copy.closest(".code")?.querySelector("code")?.textContent ?? "";
      void navigator.clipboard?.writeText(code).then(() => {
        copy.textContent = "Copied";
        setTimeout(() => (copy.textContent = "Copy"), 1500);
      });
      return;
    }
    const wrap = t.closest<HTMLElement>("[data-wrap]");
    if (wrap) {
      const box = wrap.closest(".code");
      const on = box?.classList.toggle("wrapped") ?? false;
      wrap.setAttribute("aria-pressed", String(on));
    }
  };

  return <div class="md" ref={ref} onClick={onClick} dangerouslySetInnerHTML={{ __html: html }} />;
}
