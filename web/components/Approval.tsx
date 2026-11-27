import { useState } from "preact/hooks";
import type { Approval, UiEvent } from "../../src/shared/protocol.ts";
import { decide, deciding, pendingForActive } from "../lib/store.ts";
import { parseConnectorTool } from "../lib/connectors.ts";
import { parseMcpTool } from "../lib/mcp.ts";
import { Icon, toolIconName } from "./Icon.tsx";
import { Collapse } from "./Collapse.tsx";
import { ToolInput } from "./ToolInput.tsx";
import { StatusGlyph } from "./ToolCard.tsx";
import { Markdown } from "./Markdown.tsx";

type Resolved = Extract<UiEvent, { kind: "approval_resolved" }>;

function outcome(r: Resolved): string {
  if (r.decision === "allowed") return r.scope === "conversation" ? "Allowed for this conversation" : "Allowed once";
  if (r.decision === "denied") return r.note ? `Denied. “${r.note}”` : "Denied";
  return "Expired without an answer";
}

/** The record in the stream. Pending ones point to the panel above the input. */
export function ApprovalRecord({ approval, resolved }: { approval: Approval; resolved?: Resolved }) {
  const [open, setOpen] = useState(false);
  const conn = parseConnectorTool(approval.tool) ?? parseMcpTool(approval.tool);
  const state = resolved ? resolved.decision : approval.status === "pending" ? "pending" : approval.status;
  return (
    <div class={`appr-rec ${state}`}>
      <button type="button" class="tool-head" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span class="tool-ico">
          <Icon name="shield" size={17} />
        </span>
        <span class="tool-name mono">Approval</span>
        <span class="tool-sum">{conn ? `${conn.label} · ${conn.action}` : approval.tool}: {approval.title}</span>
        <span class="tool-meta">
          <span class={`stat ${state === "allowed" ? "done" : state === "pending" ? "waiting" : state === "denied" ? "error" : "stopped"}`}>
            <StatusGlyph st={state === "allowed" ? "done" : state === "pending" ? "waiting" : state === "denied" ? "error" : "stopped"} />
            <span class="stat-t">{resolved ? outcome(resolved) : approval.status === "pending" ? "Waiting for you" : approval.status}</span>
          </span>
        </span>
        <span class={`chev ${open ? "open" : ""}`}>
          <Icon name="right" size={16} />
        </span>
      </button>
      <Collapse open={open}>
        <div class="tool-body">
          <ToolInput name={approval.tool} input={approval.input} />
        </div>
      </Collapse>
    </div>
  );
}

/** Pinned above the input until decided. A bottom sheet on narrow screens. */
export function ApprovalPanel() {
  const list = pendingForActive.value;
  const a = list[0];
  const [denying, setDenying] = useState<string | null>(null);
  const [note, setNote] = useState("");
  if (!a) return null;
  const busy = !!deciding.value[a.id];
  const isDeny = denying === a.id;
  const plan = a.tool === "ExitPlanMode" ? String(a.input.plan ?? "") : null;
  const routine = a.tool === "mcp__bot__schedule_routine";
  const conn = parseConnectorTool(a.tool) ?? parseMcpTool(a.tool);

  return (
    <section class="appr-panel" aria-labelledby="appr-title">
      <div class="appr-top">
        <p class="eyebrow" id="appr-title">
          <Icon name={plan !== null ? "list" : routine ? "clock" : (conn?.icon ?? toolIconName(a.tool))} size={15} />{" "}
          {plan !== null ? "Plan ready for review" : routine ? "The bot wants a new routine" : `${conn ? `${conn.label} · ${conn.action}` : a.tool} needs approval`}
          {list.length > 1 && <span class="num"> · 1 of {list.length}</span>}
        </p>
      </div>
      <div class="appr-scroll" id="appr-input" tabIndex={0} aria-label={plan !== null ? "The plan" : "Exact tool input"}>
        {plan !== null ? (
          <div class="appr-plan">
            <Markdown text={plan || "(The plan is empty.)"} />
          </div>
        ) : routine ? (
          <dl class="appr-routine">
            <dt class="eyebrow">Name</dt>
            <dd>{String(a.input.name ?? "")}</dd>
            <dt class="eyebrow">When</dt>
            <dd class="mono">{String(a.input.when ?? "")}</dd>
            <dt class="eyebrow">Each run does</dt>
            <dd>
              <Markdown text={String(a.input.prompt ?? "")} />
            </dd>
          </dl>
        ) : (
          <ToolInput name={a.tool} input={a.input} />
        )}
        <details class="appr-json">
          <summary>Full input as JSON</summary>
          <pre class="raw">
            <code>{JSON.stringify(a.input, null, 2)}</code>
          </pre>
        </details>
      </div>
      {isDeny ? (
        <form
          class="appr-deny"
          onSubmit={(e) => {
            e.preventDefault();
            decide(a.id, "deny", undefined, note.trim());
            setDenying(null);
            setNote("");
          }}
        >
          <label class="eyebrow" for="deny-note">
            {plan !== null ? "What to change in the plan, optional" : "Reason for Claude, optional"}
          </label>
          <input
            id="deny-note"
            type="text"
            class="field"
            value={note}
            onInput={(e) => setNote((e.target as HTMLInputElement).value)}
            placeholder="For example, use a read-only command"
            autoFocus
            enterkeyhint="send"
          />
          <div class="appr-btns">
            <button type="submit" class={plan !== null ? "btn primary" : "btn danger"} disabled={busy}>
              {plan !== null ? "Send back" : "Deny"}
            </button>
            <button type="button" class="btn" onClick={() => setDenying(null)}>
              Back
            </button>
          </div>
        </form>
      ) : plan !== null || routine ? (
        <div class="appr-btns">
          <button type="button" class="btn primary" disabled={busy} onClick={() => decide(a.id, "allow", "once")}>
            {plan !== null ? "Approve plan" : "Create routine"}
          </button>
          <button type="button" class="btn" disabled={busy} onClick={() => setDenying(a.id)}>
            {plan !== null ? "Keep planning" : "Decline"}
          </button>
        </div>
      ) : (
        <div class="appr-btns">
          <button type="button" class="btn primary" disabled={busy} onClick={() => decide(a.id, "allow", "once")}>
            Allow once
          </button>
          <button type="button" class="btn" disabled={busy} onClick={() => decide(a.id, "allow", "conversation")}>
            Allow for this conversation
          </button>
          <button type="button" class="btn danger-text" disabled={busy} onClick={() => setDenying(a.id)}>
            Deny
          </button>
        </div>
      )}
    </section>
  );
}
