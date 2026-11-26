import { useState } from "preact/hooks";
import { Collapse } from "./Collapse.tsx";
import { Icon } from "./Icon.tsx";
import { Markdown } from "./Markdown.tsx";

function preview(text: string): string {
  const first = text.replace(/[#*_`>]/g, "").trim().split("\n")[0] ?? "";
  return first.length > 120 ? `${first.slice(0, 117)}…` : first;
}

/** Claude's thinking summary. Open and shimmering while it streams, then collapsed. */
export function ThinkingBlock({ text, live = false }: { text: string; live?: boolean }) {
  const [open, setOpen] = useState(false);
  const show = live || open;
  return (
    <div class={`think ${live ? "live" : ""}`}>
      <button type="button" class="think-head" aria-expanded={show} onClick={() => setOpen(!open)} disabled={live && !text}>
        <span class="think-ico">
          <Icon name="spark" size={16} />
        </span>
        <span class="think-label mono">{live ? "Thinking" : "Thought"}</span>
        {!show && <span class="think-prev">{preview(text)}</span>}
        <span class={`chev ${show ? "open" : ""}`}>
          <Icon name="right" size={16} />
        </span>
      </button>
      <Collapse open={show}>
        <div class="think-body">
          <Markdown text={text} streaming={live} />
        </div>
      </Collapse>
    </div>
  );
}
