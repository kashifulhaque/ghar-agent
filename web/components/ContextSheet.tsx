import { useState } from "preact/hooks";
import type { Conversation } from "../../src/shared/protocol.ts";
import { relTime } from "../lib/format.ts";
import { contextOpen, refreshContext, sendText } from "../lib/store.ts";
import { fmtTokens } from "./Header.tsx";
import { Sheet } from "./Sheet.tsx";

// One tone per row kind, from the Almanac pigments. Used rows step through ink shades.
const USED_TONES = ["var(--ink)", "var(--plum)", "var(--sage)", "var(--ochre)", "var(--ink2)", "var(--oxblood)"];

/** The context window of the open conversation, by category. */
export function ContextSheet({ conv }: { conv: Conversation }) {
  const c = conv.context;
  const [counting, setCounting] = useState(false);
  const close = () => (contextOpen.value = false);

  const count = () => {
    setCounting(true);
    refreshContext("full");
    setTimeout(() => setCounting(false), 4000);
  };

  if (!c) {
    return (
      <Sheet title="Context" onClose={close}>
        <section class="set">
          <p class="quiet">The breakdown appears after the first reply in this conversation.</p>
        </section>
      </Sheet>
    );
  }

  const used = c.categories.filter((x) => x.kind === "used" && x.tokens > 0).sort((a, b) => b.tokens - a.tokens);
  const buffer = c.categories.filter((x) => x.kind === "buffer" && x.tokens > 0);
  const free = c.categories.find((x) => x.kind === "free");
  const deferred = c.categories.filter((x) => x.kind === "deferred" && x.tokens > 0);
  const max = Math.max(1, c.maxTokens);
  const tone = (i: number) => USED_TONES[i % USED_TONES.length]!;
  const pctOf = (n: number) => `${((n / max) * 100).toFixed(n / max < 0.01 ? 1 : 0)}%`;
  const p = Math.round(c.percentage);

  return (
    <Sheet title="Context" onClose={close}>
      <section class="set ctx">
        <p class="ctx-total">
          <span class="serif-num num">{fmtTokens(c.totalTokens)}</span>
          <span class="muted"> of {fmtTokens(c.maxTokens)} tokens · {p}%</span>
        </p>
        <div class="ctx-bar" role="img" aria-label={`${p}% of the context window in use`}>
          {used.map((x, i) => (
            <i key={x.name} style={{ width: `${(x.tokens / max) * 100}%`, background: tone(i) }} />
          ))}
          {buffer.map((x) => (
            <i key={x.name} class="ctx-buffer" style={{ width: `${(x.tokens / max) * 100}%` }} />
          ))}
        </div>
        <table class="ctx-table">
          <caption class="sr-only">Tokens by category</caption>
          <thead>
            <tr>
              <th scope="col">Category</th>
              <th scope="col" class="num">Tokens</th>
              <th scope="col" class="num">Share</th>
            </tr>
          </thead>
          <tbody>
            {used.map((x, i) => (
              <tr key={x.name}>
                <th scope="row">
                  <span class="ctx-key" style={{ background: tone(i) }} aria-hidden="true" />
                  {x.name}
                </th>
                <td class="num mono">{x.tokens.toLocaleString()}</td>
                <td class="num mono">{pctOf(x.tokens)}</td>
              </tr>
            ))}
            {buffer.map((x) => (
              <tr key={x.name} class="muted">
                <th scope="row">
                  <span class="ctx-key ctx-buffer" aria-hidden="true" />
                  {x.name}
                </th>
                <td class="num mono">{x.tokens.toLocaleString()}</td>
                <td class="num mono">{pctOf(x.tokens)}</td>
              </tr>
            ))}
            {free && (
              <tr class="muted">
                <th scope="row">
                  <span class="ctx-key ctx-free" aria-hidden="true" />
                  {free.name}
                </th>
                <td class="num mono">{free.tokens.toLocaleString()}</td>
                <td class="num mono">{pctOf(free.tokens)}</td>
              </tr>
            )}
          </tbody>
        </table>
        {deferred.length > 0 && (
          <p class="set-s">
            Not loaded until needed: {deferred.map((x) => `${x.name} (${fmtTokens(x.tokens)})`).join(", ")}.
          </p>
        )}
        {c.memoryFiles.length > 0 && (
          <div class="ctx-mem">
            <p class="eyebrow">Memory files</p>
            <ul>
              {c.memoryFiles.map((f) => (
                <li key={f.path}>
                  <span class="mono ctx-path">{f.path}</span>
                  <span class="mono num muted">{fmtTokens(f.tokens)}</span>
                </li>
              ))}
            </ul>
          </div>
        )}
        <p class="set-s">
          {c.detail === "full" ? "Counted" : "Estimated"} {relTime(c.at)} for {c.model}. Claude Code compacts the conversation
          on its own near the limit.
        </p>
        <div class="ctx-actions">
          <button type="button" class="btn small" disabled={counting || !conv.live} onClick={count}>
            {counting ? "Counting" : "Count precisely"}
          </button>
          <button
            type="button"
            class="btn small"
            disabled={conv.state !== "idle"}
            onClick={() => {
              if (sendText("/compact")) close();
            }}
          >
            Compact now
          </button>
        </div>
        {!conv.live && <p class="set-s">The session is asleep. Precise counts work while it’s open.</p>}
      </section>
    </Sheet>
  );
}
