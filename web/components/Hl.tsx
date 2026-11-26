import { useEffect, useMemo, useRef } from "preact/hooks";
import { highlightIn } from "../lib/highlight.ts";
import { codeHtml } from "../lib/markdown.ts";

/** A highlighted code snippet. Lines are numbered from `start` when `numbered` is set. */
export function Hl({
  code,
  lang,
  numbered = false,
  start = 1,
  class: cls = "",
  prompt = "",
}: {
  code: string;
  lang: string;
  numbered?: boolean;
  start?: number;
  class?: string;
  prompt?: string;
}) {
  const html = useMemo(() => codeHtml(code), [code]);
  const ref = useRef<HTMLPreElement>(null);
  useEffect(() => {
    if (ref.current) void highlightIn(ref.current);
  }, [html, lang]);
  return (
    <pre ref={ref} class={`raw hl ${numbered ? "numbered" : ""} ${cls}`} style={numbered && start > 1 ? { counterReset: `line ${start - 1}` } : undefined}>
      {prompt && (
        <span class="prompt" aria-hidden="true">
          {prompt}
        </span>
      )}
      <code data-lang={lang} dangerouslySetInnerHTML={{ __html: html }} />
    </pre>
  );
}
