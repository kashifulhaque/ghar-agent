import type { Approval, StoredEvent, UiEvent } from "../../src/shared/protocol.ts";
import { tildePath } from "./folders.ts";

type Of<K extends UiEvent["kind"]> = Extract<UiEvent, { kind: K }>;

export interface ToolBlock {
  kind: "tool";
  seq: number;
  at: string;
  use: Of<"tool_use">;
  result?: { ev: Of<"tool_result">; at: string };
  children: ChildBlock[];
}
export type ChildBlock =
  | ToolBlock
  | { kind: "text"; seq: number; ev: Of<"assistant_text"> }
  | { kind: "thinking"; seq: number; ev: Of<"thinking"> };

export type Block =
  | { kind: "user"; seq: number; at: string; ev: Of<"user_message"> }
  | { kind: "text"; seq: number; ev: Of<"assistant_text"> }
  | { kind: "thinking"; seq: number; ev: Of<"thinking"> }
  | ToolBlock
  | {
      kind: "approval";
      seq: number;
      approval: Approval;
      resolved?: Of<"approval_resolved">;
    }
  | { kind: "result"; seq: number; at: string; ev: Of<"turn_result">; model: string; effort: string | null }
  | { kind: "notice"; seq: number; ev: Of<"notice"> }
  | { kind: "report"; seq: number; at: string; ev: Of<"bot_report"> }
  | { kind: "divider"; seq: number; text: string; keepCase?: boolean; link?: { label: string; conversationId: string } };

const MODE_LABEL: Record<string, string> = {
  default: "Manual",
  acceptEdits: "Accept edits",
  auto: "Auto",
  plan: "Plan",
  bypassPermissions: "Bypass",
};

const EFFORT_LABEL: Record<string, string> = { low: "Low", medium: "Medium", high: "High", xhigh: "X-high", max: "Max" };
export const effortLabel = (e: string | null | undefined) => (e ? (EFFORT_LABEL[e] ?? e) : "Default");

export function buildBlocks(events: StoredEvent[], labels: Record<string, string> = {}): Block[] {
  let curModel = "";
  let curEffort: string | null = null;
  const out: Block[] = [];
  const tools = new Map<string, ToolBlock>();
  const approvals = new Map<string, Extract<Block, { kind: "approval" }>>();
  const orphans = new Map<string, ChildBlock[]>(); // children seen before their parent

  for (const { seq, at, event: ev } of events) {
    switch (ev.kind) {
      case "user_message":
        curModel = ev.model;
        out.push({ kind: "user", seq, at, ev });
        break;
      case "assistant_text": {
        const text: ChildBlock = { kind: "text", seq, ev };
        if (ev.parentToolUseId) {
          const p = tools.get(ev.parentToolUseId);
          if (p) p.children.push(text);
          else (orphans.get(ev.parentToolUseId) ?? orphans.set(ev.parentToolUseId, []).get(ev.parentToolUseId)!).push(text);
        } else out.push(text);
        break;
      }
      case "thinking": {
        const th: ChildBlock = { kind: "thinking", seq, ev };
        if (ev.parentToolUseId) {
          const p = tools.get(ev.parentToolUseId);
          if (p) p.children.push(th);
        } else out.push(th);
        break;
      }
      case "tool_use": {
        const b: ToolBlock = { kind: "tool", seq, at, use: ev, children: orphans.get(ev.toolUseId) ?? [] };
        orphans.delete(ev.toolUseId);
        tools.set(ev.toolUseId, b);
        if (ev.parentToolUseId) {
          const p = tools.get(ev.parentToolUseId);
          if (p) p.children.push(b);
          else (orphans.get(ev.parentToolUseId) ?? orphans.set(ev.parentToolUseId, []).get(ev.parentToolUseId)!).push(b);
        } else out.push(b);
        break;
      }
      case "tool_result": {
        const b = tools.get(ev.toolUseId);
        if (b) b.result = { ev, at };
        break;
      }
      case "approval_request": {
        const b = { kind: "approval" as const, seq, approval: ev.approval };
        approvals.set(ev.approval.id, b);
        out.push(b);
        break;
      }
      case "approval_resolved": {
        const b = approvals.get(ev.approvalId);
        if (b) b.resolved = ev;
        break;
      }
      case "turn_result":
        out.push({ kind: "result", seq, at, ev, model: labels[curModel] ?? curModel, effort: curEffort });
        break;
      case "notice":
        out.push({ kind: "notice", seq, ev });
        break;
      case "effort_changed":
        curEffort = ev.effort;
        out.push({ kind: "divider", seq, text: ev.effort ? `Effort set to ${effortLabel(ev.effort).toLowerCase()}` : "Effort back to the model default" });
        break;
      case "thinking_display_changed":
        out.push({ kind: "divider", seq, text: ev.display === "summarized" ? "Thinking summaries shown" : "Thinking summaries hidden" });
        break;
      case "model_changed":
        curModel = ev.model;
        out.push({ kind: "divider", seq, text: `Model changed to ${labels[ev.model] ?? ev.model}` });
        break;
      case "permission_mode_changed":
        out.push({
          kind: "divider",
          seq,
          text: `Permissions: ${MODE_LABEL[ev.mode] ?? ev.mode}${ev.requested && ev.requested !== ev.mode ? ` (${MODE_LABEL[ev.requested] ?? ev.requested} isn’t available)` : ""}`,
        });
        break;
      case "session_reset":
        out.push({ kind: "divider", seq, text: "Fresh session. Claude doesn’t see the messages above" });
        break;
      case "routine_started":
        out.push({
          kind: "divider",
          seq,
          text: `Routine “${ev.name}” started`,
          ...(ev.runConversationId && { link: { label: "Open run", conversationId: ev.runConversationId } }),
        });
        break;
      case "bot_report":
        out.push({ kind: "report", seq, at, ev });
        break;
      case "cwd_changed":
        // Paths are case-sensitive, so this divider keeps its case.
        out.push({ kind: "divider", seq, text: `Working folder: ${tildePath(ev.to)}`, keepCase: true });
        break;
      case "account_switched":
        out.push({
          kind: "divider",
          seq,
          text: `Switched from the ${ev.from} account to the ${ev.to} account`,
        });
        break;
    }
  }
  // Children whose parent never arrived show at the top level.
  for (const list of orphans.values()) for (const c of list) out.push(c);
  return out;
}
