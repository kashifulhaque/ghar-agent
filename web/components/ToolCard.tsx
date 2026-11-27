import { useState } from "preact/hooks";
import type { ChildBlock, ToolBlock } from "../lib/timeline.ts";
import { fmtDuration, toolSummary } from "../lib/format.ts";
import { langFromPath } from "../lib/highlight.ts";
import { Collapse } from "./Collapse.tsx";
import { Hl } from "./Hl.tsx";
import { parseConnectorTool } from "../lib/connectors.ts";
import { parseMcpTool } from "../lib/mcp.ts";
import { computerState, parseComputerTool, resultImages } from "../lib/computer.ts";
import { openComputer } from "../lib/store.ts";
import { Icon, toolIconName } from "./Icon.tsx";
import { Markdown } from "./Markdown.tsx";
import { ThinkingBlock } from "./ThinkingBlock.tsx";
import { ToolInput } from "./ToolInput.tsx";
import { useNow } from "./hooks.ts";

export interface ToolCtx {
  live: boolean; // the conversation is running or waiting
  awaiting: Set<string>; // tool use IDs with a pending approval
}

type St = "running" | "waiting" | "done" | "error" | "stopped";

function status(b: ToolBlock, ctx: ToolCtx): St {
  if (b.result) return b.result.ev.isError ? "error" : "done";
  if (ctx.awaiting.has(b.use.toolUseId)) return "waiting";
  return ctx.live ? "running" : "stopped";
}

export const STATUS_LABEL: Record<St, string> = {
  running: "Running",
  waiting: "Waiting for you",
  done: "Done",
  error: "Error",
  stopped: "No result",
};

/** Spinner while running, then a check or a cross. The word beside it is the second cue. */
export function StatusGlyph({ st }: { st: St }) {
  if (st === "running") return <span class="spin" aria-hidden="true" />;
  if (st === "done")
    return (
      <span class="glyph in" aria-hidden="true">
        <Icon name="check" size={14} />
      </span>
    );
  if (st === "error")
    return (
      <span class="glyph in" aria-hidden="true">
        <Icon name="x" size={14} />
      </span>
    );
  return <span class="dot" aria-hidden="true" />;
}

/** The Read tool returns numbered lines ("   12→text"). Split them so we can number and highlight. */
function parseNumbered(content: string): { start: number; code: string } | null {
  const lines = content.split("\n");
  const re = /^\s*(\d+)[→\t](.*)$/;
  const first = re.exec(lines[0] ?? "");
  if (!first) return null;
  const out: string[] = [];
  for (const l of lines) {
    if (l === "") continue;
    const m = re.exec(l);
    if (!m) return null;
    out.push(m[2] ?? "");
  }
  return { start: Number(first[1]), code: out.join("\n") };
}

function Result({ b }: { b: ToolBlock }) {
  const r = b.result!;
  const name = b.use.name;
  const shots = resultImages(r.ev as typeof r.ev & Record<string, unknown>);
  // A screenshot's data URL is the picture, not text to read.
  const text = shots.length ? r.ev.content
        .replace(/^!\[Image\]\(\/api\/uploads\/[\w-]+\)$/gm, "")
        .replace(/data:image\/[a-z]+;base64,[A-Za-z0-9+/=]+/g, "")
        .trim() : r.ev.content;
  const path = typeof b.use.input.file_path === "string" ? b.use.input.file_path : "";
  const numbered = name === "Read" && !r.ev.isError ? parseNumbered(r.ev.content) : null;
  return (
    <div class="tres">
      <p class="eyebrow">{r.ev.isError ? "Error output" : name === "Read" ? "File" : shots.length ? "Screen" : "Output"}</p>
      {shots.map((src) => (
        <figure class="cmp-shot" key={src.slice(0, 80) + src.length}>
          <img src={src} alt="Screenshot of the computer" loading="lazy" />
        </figure>
      ))}
      {shots.length > 0 && !text ? null : numbered ? (
        <Hl code={numbered.code} lang={langFromPath(path)} numbered start={numbered.start} />
      ) : (
        <pre class={`raw out ${r.ev.isError ? "err" : ""}`}>
          <code>{text || "(empty)"}</code>
        </pre>
      )}
      {r.ev.truncated && <p class="tin-note">Output was truncated.</p>}
    </div>
  );
}

export function ToolCard({ block, ctx, nested = false }: { block: ToolBlock; ctx: ToolCtx; nested?: boolean }) {
  const [open, setOpen] = useState(false);
  const st = status(block, ctx);
  const now = useNow(st === "running" || st === "waiting");
  const { use } = block;
  const isSub = use.name === "Task" || use.name === "Agent" || block.children.length > 0;
  const summary = toolSummary(use.name, use.input);
  const started = Date.parse(block.at);
  const dur = block.result
    ? Date.parse(block.result.at) - started
    : st === "running" || st === "waiting"
      ? now - started
      : NaN;
  const steps = block.children.filter((c) => c.kind === "tool").length;
  const conn = parseConnectorTool(use.name) ?? parseMcpTool(use.name);
  const comp = parseComputerTool(use.name, use.input);
  const subType = typeof use.input.subagent_type === "string" ? use.input.subagent_type : "";

  return (
    <div class={`tool ${st} ${nested ? "nested" : ""}`}>
      <button
        type="button"
        class="tool-head"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        aria-label={`${comp ? `Computer, ${comp.label}` : conn ? `${conn.label}, ${conn.action}` : use.name}${!comp && summary ? `: ${summary}` : ""}. ${STATUS_LABEL[st]}.`}
      >
        <span class="tool-ico">
          <Icon name={comp?.icon ?? conn?.icon ?? toolIconName(use.name)} size={17} />
        </span>
        <span class="tool-name mono">
          {comp ? "Computer" : isSub && subType ? subType : conn ? `${conn.label} · ${conn.action}` : use.name.replace(/^mcp__/, "").replace(/__/g, " · ")}
        </span>
        {isSub && <span class="tag">Haiku</span>}
        <span class="tool-sum">{comp ? comp.label : summary}</span>
        <span class="tool-meta">
          {isSub && steps > 0 && (
            <span class="num">
              {steps} step{steps === 1 ? "" : "s"}
            </span>
          )}
          <span class={`stat ${st}`}>
            <StatusGlyph st={st} />
            <span class="stat-t">{STATUS_LABEL[st]}</span>
          </span>
          {Number.isFinite(dur) && <span class="num">{fmtDuration(dur)}</span>}
        </span>
        <span class={`chev ${open ? "open" : ""}`}>
          <Icon name="right" size={16} />
        </span>
      </button>
      <Collapse open={open}>
        <div class="tool-body">
          {comp && computerState.value?.enabled && (
            <p class="cmp-open">
              <button type="button" class="btn small" onClick={() => openComputer()}>
                <Icon name="monitor" size={14} /> Open computer
              </button>
            </p>
          )}
          <ToolInput name={use.name} input={use.input} />
          {block.children.length > 0 && (
            <div class="sub" role="group" aria-label="Subagent activity">
              {block.children.map((c) => (
                <Child key={c.seq} c={c} ctx={ctx} />
              ))}
            </div>
          )}
          {block.result && <Result b={block} />}
          {!block.result && st !== "running" && st !== "waiting" && <p class="tin-note">No result was recorded.</p>}
        </div>
      </Collapse>
    </div>
  );
}

function Child({ c, ctx }: { c: ChildBlock; ctx: ToolCtx }) {
  if (c.kind === "tool") return <ToolCard block={c} ctx={ctx} nested />;
  if (c.kind === "thinking") return <ThinkingBlock text={c.ev.text} />;
  return (
    <div class="sub-text">
      <Markdown text={c.ev.text} />
    </div>
  );
}
