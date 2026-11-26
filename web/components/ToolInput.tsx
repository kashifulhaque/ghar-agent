import { useEffect, useMemo, useRef } from "preact/hooks";
import { diffLines, withContext } from "../lib/diff.ts";
import { str } from "../lib/format.ts";
import { highlightLines, langFromPath } from "../lib/highlight.ts";
import { esc } from "../lib/markdown.ts";
import { Hl } from "./Hl.tsx";

export function DiffView({ oldText, newText, label, lang = "" }: { oldText: string; newText: string; label?: string; lang?: string }) {
  const rows = useMemo(() => withContext(diffLines(oldText, newText)), [oldText, newText]);
  const ref = useRef<HTMLDivElement>(null);
  // Highlight the old and new text as whole documents, then fill each row from its source line.
  useEffect(() => {
    if (!lang || !ref.current) return;
    let live = true;
    void Promise.all([highlightLines(oldText, lang), highlightLines(newText, lang)]).then(([o, n]) => {
      if (!live || !ref.current || (!o && !n)) return;
      ref.current.querySelectorAll<HTMLElement>(".dt[data-o], .dt[data-n]").forEach((el) => {
        const t = el.dataset.t;
        const src = t === "-" ? o : n;
        const idx = Number(t === "-" ? el.dataset.o : el.dataset.n);
        const h = src?.[idx];
        if (h !== undefined) el.innerHTML = h || " ";
      });
    });
    return () => {
      live = false;
    };
  }, [oldText, newText, lang]);
  const added = rows.filter((r) => "t" in r && r.t === "+").length;
  const removed = rows.filter((r) => "t" in r && r.t === "-").length;
  return (
    <div class="diff" ref={ref} role="group" aria-label={label ?? "Changes"}>
      <div class="diff-head">
        <span>{label ?? "Changes"}</span>
        <span class="num">
          +{added} −{removed}
        </span>
      </div>
      <div class="diff-body">
        {rows.map((r, i) =>
          "skip" in r ? (
            <div class="dl skip" key={i}>
              <span class="dg" aria-hidden="true">
                ⋯
              </span>
              <span>{r.skip} unchanged lines</span>
            </div>
          ) : (
            <div class={`dl ${r.t === "+" ? "add" : r.t === "-" ? "del" : "ctx"}`} key={i}>
              <span class="dg" aria-hidden="true">
                {r.t === " " ? "" : r.t === "+" ? "+" : "−"}
              </span>
              <span class="sr-only">{r.t === "+" ? "added " : r.t === "-" ? "removed " : ""}</span>
              <span class="dt" data-t={r.t} data-o={r.o} data-n={r.n} dangerouslySetInnerHTML={{ __html: esc(r.s) || " " }} />
            </div>
          ),
        )}
      </div>
    </div>
  );
}

type Edit = { old_string?: unknown; new_string?: unknown };

/** The exact input of a tool call, in the form that reads best for that tool. */
export function ToolInput({ name, input }: { name: string; input: Record<string, unknown> }) {
  if (name === "Bash") {
    return (
      <div class="tin">
        {typeof input.description === "string" && <p class="tin-note">{input.description}</p>}
        <Hl code={str(input.command)} lang="bash" class="cmd" prompt="$ " />
        {input.run_in_background === true && <p class="tin-note">Runs in the background.</p>}
        {typeof input.timeout === "number" && <p class="tin-note num">Timeout {input.timeout} ms.</p>}
      </div>
    );
  }
  if (name === "Edit") {
    return (
      <div class="tin">
        <p class="tin-path mono">{str(input.file_path)}</p>
        <DiffView lang={langFromPath(str(input.file_path))} oldText={str(input.old_string)} newText={str(input.new_string)} />
        {input.replace_all === true && <p class="tin-note">Replaces every match in the file.</p>}
      </div>
    );
  }
  if (name === "MultiEdit") {
    const edits = Array.isArray(input.edits) ? (input.edits as Edit[]) : [];
    return (
      <div class="tin">
        <p class="tin-path mono">{str(input.file_path)}</p>
        {edits.map((e, i) => (
          <DiffView key={i} lang={langFromPath(str(input.file_path))} label={`Edit ${i + 1} of ${edits.length}`} oldText={str(e.old_string)} newText={str(e.new_string)} />
        ))}
      </div>
    );
  }
  if (name === "Write") {
    return (
      <div class="tin">
        <p class="tin-path mono">{str(input.file_path)}</p>
        <DiffView lang={langFromPath(str(input.file_path))} label="New file contents" oldText="" newText={str(input.content)} />
      </div>
    );
  }
  return (
    <div class="tin">
      <pre class="raw">
        <code>{JSON.stringify(input, null, 2)}</code>
      </pre>
    </div>
  );
}
