import type { CanUseTool, PermissionResult } from "@anthropic-ai/claude-agent-sdk";
import { computerAutoAllow, computerTitle } from "../computer/approval.ts";
import type { Store } from "../db/store.ts";
import { INPUT_STRING_LIMIT, truncateInput } from "./limits.ts";
import type { Approval, ConversationState, UiEvent } from "../shared/protocol.ts";

export interface BrokerHooks {
  /** Appends the event to the conversation log and publishes it. */
  emit(conversationId: string, event: UiEvent): void;
  setState(conversationId: string, state: ConversationState): void;
  /** Called after the user decides. Optional. */
  onDecision?(approval: Approval, decision: Decision): void;
}

interface Pending {
  approval: Approval;
  resolve: (result: PermissionResult) => void;
  timer: ReturnType<typeof setTimeout>;
  cleanup: () => void;
}

export type Decision = "allow" | "deny";
export type Scope = "once" | "conversation";

type ToolTitleResolver = (tool: string, input: Record<string, unknown>) => string | null;
let toolTitleResolver: ToolTitleResolver | null = null;

/** Lets the connector manager title its tools, for example "Gmail: Send email to a@b.com". */
export function setToolTitleResolver(fn: ToolTitleResolver | null): void {
  toolTitleResolver = fn;
}

let mcpTitleResolver: ToolTitleResolver | null = null;

/** Lets the custom MCP server manager title its tools, for example "Notes: search". Connectors get the first try. */
export function setMcpTitleResolver(fn: ToolTitleResolver | null): void {
  mcpTitleResolver = fn;
}

export function approvalTitle(tool: string, input: Record<string, unknown>): string {
  if (tool === "Bash" && typeof input.command === "string") return input.command;
  if ((tool === "Edit" || tool === "Write" || tool === "MultiEdit" || tool === "NotebookEdit") && typeof input.file_path === "string") {
    return input.file_path;
  }
  if (tool === "WebFetch" && typeof input.url === "string") return input.url;
  if (tool === "mcp__bot__schedule_routine" && typeof input.name === "string") return `New routine: ${input.name} (${String(input.when ?? "")})`;
  if (tool === "ExitPlanMode") return "Approve the plan and start working";
  if (tool.startsWith("mcp__")) {
    const computer = computerTitle(tool, input);
    if (computer) return computer;
    const custom = toolTitleResolver?.(tool, input) ?? mcpTitleResolver?.(tool, input);
    if (custom) return custom;
    return tool.split("__").slice(1).join(": ");
  }
  return tool;
}

const FILE_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);

function stableJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableJson).join(",")}]`;
  if (v && typeof v === "object") {
    const entries = Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : 1));
    return `{${entries.map(([k, x]) => `${JSON.stringify(k)}:${stableJson(x)}`).join(",")}}`;
  }
  return JSON.stringify(v) ?? "null";
}

/**
 * What "allow for this conversation" remembers. It is as narrow as what the approval card shows:
 * the exact Bash command, the tool and file path for file edits, or the tool and its whole input.
 */
export function rememberKey(tool: string, input: Record<string, unknown>): string {
  if (tool === "Bash") return `Bash\u0000${String(input.command ?? "")}`;
  if (FILE_TOOLS.has(tool)) return `${tool}\u0000${String(input.file_path ?? input.notebook_path ?? "")}`;
  return `${tool}\u0000${stableJson(input)}`;
}

/**
 * Reads the abort signal and, when present, the tool use ID from the second argument of an SDK MCP
 * tool handler. The SDK types that argument as `unknown`. It carries the MCP request's `signal`; no
 * documented field carries the tool use ID, so this reads `_meta["claudecode/toolUseId"]` if Claude
 * Code sends one and otherwise leaves it unset.
 */
export function handlerRequestInfo(extra: unknown): { signal?: AbortSignal; toolUseId?: string } {
  if (typeof extra !== "object" || extra === null) return {};
  const e = extra as { signal?: unknown; _meta?: unknown };
  const out: { signal?: AbortSignal; toolUseId?: string } = {};
  if (e.signal instanceof AbortSignal) out.signal = e.signal;
  if (typeof e._meta === "object" && e._meta !== null) {
    const id = (e._meta as Record<string, unknown>)["claudecode/toolUseId"];
    if (typeof id === "string" && id) out.toolUseId = id;
  }
  return out;
}

export class PermissionBroker {
  private pending = new Map<string, Pending>();
  private remembered = new Map<string, Set<string>>();

  constructor(
    private store: Store,
    private hooks: BrokerHooks,
    private timeoutMs: number,
    private newId: () => string = () => crypto.randomUUID(),
  ) {}

  /** Returns the canUseTool callback for one conversation. */
  canUseTool(conversationId: string): CanUseTool {
    return (toolName, input, options) => {
      // Harmless computer calls skip the card. `request` itself doesn't do this, because the
      // `power` handler calls it to ask for real.
      if (computerAutoAllow(toolName, input)) {
        this.store.audit(conversationId, toolName, input, "allowed:auto");
        return Promise.resolve({ behavior: "allow", updatedInput: input });
      }
      return this.request(conversationId, toolName, input, {
        signal: options.signal,
        toolUseId: options.toolUseID,
      });
    };
  }

  request(
    conversationId: string,
    tool: string,
    input: Record<string, unknown>,
    opts: { signal?: AbortSignal; toolUseId?: string } = {},
  ): Promise<PermissionResult> {
    if (this.remembered.get(conversationId)?.has(rememberKey(tool, input))) {
      this.store.audit(conversationId, tool, input, "allowed:conversation-rule");
      return Promise.resolve({ behavior: "allow", updatedInput: input });
    }
    // A command the card would have to clip can't be reviewed in full, so it never reaches the user.
    if (tool === "Bash" && String(input.command ?? "").length > INPUT_STRING_LIMIT) {
      this.store.audit(conversationId, tool, input, "denied:too-long");
      return Promise.resolve({
        behavior: "deny",
        message: `The command is longer than ${INPUT_STRING_LIMIT} characters, so the user can't review it. Use a shorter command.`,
      });
    }
    if (opts.signal?.aborted) return Promise.resolve({ behavior: "deny", message: "The request was cancelled." });

    const approval: Approval = {
      id: this.newId(),
      conversationId,
      toolUseId: opts.toolUseId ?? "",
      tool,
      input,
      title: approvalTitle(tool, input),
      status: "pending",
      createdAt: new Date().toISOString(),
    };
    this.store.insertApproval(approval);
    // The pending approval keeps the full input. The logged event carries the clipped copy.
    this.hooks.emit(conversationId, {
      kind: "approval_request",
      approval: { ...approval, input: truncateInput(approval.input) },
    });
    this.hooks.setState(conversationId, "waiting_approval");

    return new Promise<PermissionResult>((resolve) => {
      const onAbort = () => this.expire(approval.id, "Cancelled by the agent.");
      const timer = setTimeout(() => this.expire(approval.id, "Timed out waiting for a decision."), this.timeoutMs);
      opts.signal?.addEventListener("abort", onAbort, { once: true });
      this.pending.set(approval.id, {
        approval,
        resolve,
        timer,
        cleanup: () => {
          clearTimeout(timer);
          opts.signal?.removeEventListener("abort", onAbort);
        },
      });
    });
  }

  /** Applies the user's decision. Returns false when the approval is not pending. */
  decide(approvalId: string, decision: Decision, scope: Scope = "once", note?: string): boolean {
    const p = this.take(approvalId);
    if (!p) return false;
    const { approval } = p;
    if (decision === "allow") {
      if (scope === "conversation") this.remember(approval);
      this.finish(p, "allowed", `allowed:${scope}`, scope, note);
      p.resolve({ behavior: "allow", updatedInput: approval.input });
      this.hooks.onDecision?.(approval, "allow");
    } else {
      this.finish(p, "denied", "denied", undefined, note);
      p.resolve({
        behavior: "deny",
        message: note ? `The user denied this request: ${note}` : "The user denied this request.",
      });
      this.hooks.onDecision?.(approval, "deny");
    }
    return true;
  }

  pendingApprovals(): Approval[] {
    return [...this.pending.values()].map((p) => p.approval);
  }

  /** Expires every pending approval of a conversation, for example when its query closes. */
  cancelConversation(conversationId: string, reason = "The conversation closed."): void {
    for (const p of [...this.pending.values()]) {
      if (p.approval.conversationId === conversationId) this.expire(p.approval.id, reason);
    }
  }

  forgetConversation(conversationId: string): void {
    this.remembered.delete(conversationId);
  }

  /** On startup, marks approvals left pending by a previous run as expired. */
  expireLeftover(): number {
    const leftovers = this.store.listPendingApprovals();
    for (const a of leftovers) {
      this.store.resolveApproval(a.id, "expired", "The server restarted.");
      this.store.audit(a.conversationId, a.tool, a.input, "expired");
      this.hooks.emit(a.conversationId, {
        kind: "approval_resolved",
        approvalId: a.id,
        decision: "expired",
        note: "The server restarted.",
      });
    }
    return leftovers.length;
  }

  private expire(approvalId: string, note: string): void {
    const p = this.take(approvalId);
    if (!p) return;
    this.finish(p, "expired", "expired", undefined, note);
    p.resolve({ behavior: "deny", message: note });
  }

  private take(approvalId: string): Pending | undefined {
    const p = this.pending.get(approvalId);
    if (!p) return undefined;
    this.pending.delete(approvalId);
    p.cleanup();
    return p;
  }

  private finish(p: Pending, status: "allowed" | "denied" | "expired", audit: string, scope?: Scope, note?: string) {
    const { approval } = p;
    this.store.resolveApproval(approval.id, status, note);
    this.store.audit(approval.conversationId, approval.tool, approval.input, audit);
    this.hooks.emit(approval.conversationId, {
      kind: "approval_resolved",
      approvalId: approval.id,
      decision: status,
      scope,
      note,
    });
    const stillWaiting = this.pendingApprovals().some((a) => a.conversationId === approval.conversationId);
    this.hooks.setState(approval.conversationId, stillWaiting ? "waiting_approval" : "running");
  }

  private remember(a: Approval): void {
    const set = this.remembered.get(a.conversationId) ?? new Set<string>();
    set.add(rememberKey(a.tool, a.input));
    this.remembered.set(a.conversationId, set);
  }
}
