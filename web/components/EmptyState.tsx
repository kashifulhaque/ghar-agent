import { sendOrStart } from "../lib/store.ts";

const PROMPTS = [
  "What is using the most disk space on the server?",
  "Check which services failed since the last boot.",
  "Summarize the biggest files in my projects folder.",
  "Help me write a shell script to rotate logs.",
];

/** A small ink drawing: a ring that closes, a dot that settles. Draws once. */
export function Mark({ size = 96 }: { size?: number }) {
  return (
    <svg class="mark" viewBox="0 0 120 120" width={size} height={size} aria-hidden="true" focusable="false">
      <circle class="mark-ring r3" cx="60" cy="60" r="54" pathLength="1" />
      <circle class="mark-ring r2" cx="60" cy="60" r="40" pathLength="1" />
      <circle class="mark-ring r1" cx="60" cy="60" r="26" pathLength="1" />
      <circle class="mark-dot" cx="60" cy="60" r="7" />
    </svg>
  );
}

export function EmptyState({ title = "Nothing here", accent = "yet." }: { title?: string; accent?: string }) {
  return (
    <div class="empty">
      <Mark />
      <p class="eyebrow">Claude bot</p>
      <h2 class="serif-title">
        {title} <em>{accent}</em>
      </h2>
      <p class="empty-lede">Ask a question, or tell Claude what to do on the server. It asks before it changes anything.</p>
      <ul class="prompts" aria-label="Suggested prompts">
        {PROMPTS.map((p, i) => (
          <li key={p} style={{ animationDelay: `${300 + i * 90}ms` }}>
            <button type="button" class="prompt-row" onClick={() => void sendOrStart(p)}>
              <span>{p}</span>
              <span class="prompt-go mono" aria-hidden="true">
                Send
              </span>
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}
