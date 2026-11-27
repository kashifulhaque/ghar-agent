import { describe, expect, test } from "bun:test";
import { openDb } from "../db/index.ts";
import { Store } from "../db/store.ts";
import type { ConversationState, UiEvent } from "../shared/protocol.ts";
import { PermissionBroker, approvalTitle, handlerRequestInfo, rememberKey } from "./permissions.ts";

function setup(timeoutMs = 60_000) {
  const store = new Store(openDb(":memory:"));
  store.createConversation({ id: "c1", title: "t", account: "personal", model: "sonnet" });
  const events: UiEvent[] = [];
  const states: ConversationState[] = [];
  let n = 0;
  const broker = new PermissionBroker(
    store,
    { emit: (_id, e) => events.push(e), setState: (_id, s) => states.push(s) },
    timeoutMs,
    () => `a${++n}`,
  );
  return { store, broker, events, states };
}

const bash = (command: string) => ({ command });

describe("permission broker", () => {
  test("titles come from the command or file path", () => {
    expect(approvalTitle("Bash", bash("ls -la"))).toBe("ls -la");
    expect(approvalTitle("Edit", { file_path: "/x/y" })).toBe("/x/y");
    expect(approvalTitle("Other", {})).toBe("Other");
  });

  test("allow once", async () => {
    const { broker, events, states, store } = setup();
    const p = broker.request("c1", "Bash", bash("ls"), { toolUseId: "t1" });
    expect(events[0]).toMatchObject({ kind: "approval_request", approval: { id: "a1", title: "ls", status: "pending" } });
    expect(states).toEqual(["waiting_approval"]);
    expect(store.listPendingApprovals().length).toBe(1);

    expect(broker.decide("a1", "allow")).toBe(true);
    expect(await p).toEqual({ behavior: "allow", updatedInput: bash("ls"), updatedPermissions: undefined });
    expect(events[1]).toMatchObject({ kind: "approval_resolved", decision: "allowed", scope: "once" });
    expect(states.at(-1)).toBe("running");
    expect(store.listPendingApprovals().length).toBe(0);
    expect(store.listAudit("c1").map((a) => a.decision)).toEqual(["allowed:once"]);
    expect(broker.decide("a1", "allow")).toBe(false);
  });

  test("deny with a note", async () => {
    const { broker, events } = setup();
    const p = broker.request("c1", "Bash", bash("rm x"));
    broker.decide("a1", "deny", "once", "too risky");
    const r = await p;
    expect(r.behavior).toBe("deny");
    expect((r as { message: string }).message).toContain("too risky");
    expect(events[1]).toMatchObject({ kind: "approval_resolved", decision: "denied", note: "too risky" });
  });

  test("conversation scope never forwards SDK permission suggestions", async () => {
    const { broker } = setup();
    const p = broker.request("c1", "Bash", bash("git status"), { toolUseId: "t1" });
    broker.decide("a1", "allow", "conversation");
    const r = (await p) as { updatedPermissions?: unknown };
    expect(r.updatedPermissions).toBeUndefined();
  });

  test("remember keys are as narrow as the approval card", () => {
    expect(rememberKey("Bash", { command: "ls" })).not.toBe(rememberKey("Bash", { command: "ls " }));
    expect(rememberKey("Edit", { file_path: "/a", old_string: "x" })).toBe(rememberKey("Edit", { file_path: "/a", old_string: "y" }));
    expect(rememberKey("Edit", { file_path: "/a" })).not.toBe(rememberKey("Edit", { file_path: "/b" }));
    expect(rememberKey("Edit", { file_path: "/a" })).not.toBe(rememberKey("Write", { file_path: "/a" }));
    expect(rememberKey("NotebookEdit", { notebook_path: "/n.ipynb" })).toContain("/n.ipynb");
    expect(rememberKey("WebFetch", { url: "https://a", prompt: "p" })).toBe(rememberKey("WebFetch", { prompt: "p", url: "https://a" }));
    expect(rememberKey("WebFetch", { url: "https://a" })).not.toBe(rememberKey("WebFetch", { url: "https://b" }));
  });

  test("a remembered file edit covers only that path", async () => {
    const { broker, events } = setup();
    const p = broker.request("c1", "Edit", { file_path: "/a.txt", old_string: "x", new_string: "y" });
    broker.decide("a1", "allow", "conversation");
    await p;
    const n = events.length;
    expect(await broker.request("c1", "Edit", { file_path: "/a.txt", old_string: "p", new_string: "q" })).toMatchObject({ behavior: "allow" });
    expect(events.length).toBe(n);
    const other = broker.request("c1", "Edit", { file_path: "/b.txt" });
    expect(events.length).toBe(n + 1);
    broker.decide("a2", "deny");
    await other;
  });

  test("clips the logged input but keeps the full input while pending", async () => {
    const { broker, events, store } = setup();
    const big = "x".repeat(50_000);
    const p = broker.request("c1", "Write", { file_path: "/f", content: big });
    const logged = (events[0] as unknown as { approval: { input: { content: string; _truncated?: boolean } } }).approval.input;
    expect(logged.content.length).toBe(20_000);
    expect(logged._truncated).toBe(true);
    expect((broker.pendingApprovals()[0]!.input as { content: string }).content.length).toBe(50_000);
    expect(store.listPendingApprovals()[0]!.input).toHaveProperty("content", big);
    broker.decide("a1", "deny");
    await p;
    const row = store.db.query("SELECT input FROM approvals WHERE id = 'a1'").get() as { input: string };
    expect(row.input.length).toBeLessThan(25_000);
    expect(store.listAudit("c1")[0]!.input.length).toBeLessThan(25_000);
  });

  test("denies a Bash command too long to review", async () => {
    const { broker, events } = setup();
    const r = await broker.request("c1", "Bash", bash("echo " + "a".repeat(20_001)));
    expect(r.behavior).toBe("deny");
    expect(events.length).toBe(0);
  });

  test("conversation scope remembers only the exact Bash command", async () => {
    const { broker, events } = setup();
    const p = broker.request("c1", "Bash", bash("uptime"));
    broker.decide("a1", "allow", "conversation");
    await p;
    const count = events.length;
    expect(await broker.request("c1", "Bash", bash("uptime"))).toMatchObject({ behavior: "allow" });
    expect(events.length).toBe(count); // no new approval card
    const other = broker.request("c1", "Bash", bash("uptime; rm -rf ~"));
    expect(events.length).toBe(count + 1);
    broker.decide("a2", "deny");
    await other;
  });

  test("times out as expired", async () => {
    const { broker, events, store } = setup(20);
    const r = await broker.request("c1", "Bash", bash("sleep 1"));
    expect(r.behavior).toBe("deny");
    expect(events.at(-1)).toMatchObject({ kind: "approval_resolved", decision: "expired" });
    expect(store.getApprovalStatus("a1")).toBe("expired");
    expect(store.listAudit("c1").map((a) => a.decision)).toEqual(["expired"]);
  });

  test("abort signal expires the approval", async () => {
    const { broker, events } = setup();
    const ctl = new AbortController();
    const p = broker.request("c1", "Bash", bash("x"), { signal: ctl.signal });
    ctl.abort();
    expect((await p).behavior).toBe("deny");
    expect(events.at(-1)).toMatchObject({ decision: "expired" });
    expect(broker.pendingApprovals().length).toBe(0);
  });

  test("an already aborted signal denies without a card", async () => {
    const { broker, events } = setup();
    const ctl = new AbortController();
    ctl.abort();
    expect((await broker.request("c1", "Bash", bash("x"), { signal: ctl.signal })).behavior).toBe("deny");
    expect(events.length).toBe(0);
  });

  test("leftover pending approvals expire on restart", () => {
    const { broker, store, events } = setup();
    store.insertApproval({
      id: "old",
      conversationId: "c1",
      toolUseId: "t",
      tool: "Bash",
      input: { command: "x" },
      title: "x",
      status: "pending",
      createdAt: new Date().toISOString(),
    });
    expect(broker.expireLeftover()).toBe(1);
    expect(store.getApprovalStatus("old")).toBe("expired");
    expect(events[0]).toMatchObject({ kind: "approval_resolved", approvalId: "old", decision: "expired" });
  });

  test("cancelling a conversation expires its approvals", async () => {
    const { broker } = setup();
    const p = broker.request("c1", "Bash", bash("x"));
    broker.cancelConversation("c1");
    expect((await p).behavior).toBe("deny");
  });
});

describe("handlerRequestInfo", () => {
  test("reads the signal and a tool use ID from _meta, and ignores anything else", () => {
    const signal = new AbortController().signal;
    expect(handlerRequestInfo({ signal, _meta: { "claudecode/toolUseId": "tu1" } })).toEqual({ signal, toolUseId: "tu1" });
    expect(handlerRequestInfo({ signal })).toEqual({ signal });
    expect(handlerRequestInfo(undefined)).toEqual({});
    expect(handlerRequestInfo({ signal: "x", _meta: { "claudecode/toolUseId": 5 } })).toEqual({});
  });

  test("an aborted signal expires the approval", async () => {
    const { broker } = setup();
    const ac = new AbortController();
    const p = broker.request("c1", "mcp__gmail__send_message", {}, handlerRequestInfo({ signal: ac.signal }));
    ac.abort();
    expect((await p).behavior).toBe("deny");
  });
});

describe("computer tools in canUseTool", () => {
  const opts = { signal: new AbortController().signal, toolUseID: "t1" } as never;

  test("screenshot, status, and power on pass without a card", async () => {
    const { broker, events, store } = setup();
    const can = broker.canUseTool("c1");
    expect(await can("mcp__computer__computer", { action: "screenshot" }, opts)).toMatchObject({ behavior: "allow" });
    expect(await can("mcp__computer__status", {}, opts)).toMatchObject({ behavior: "allow" });
    expect(await can("mcp__computer__power", { on: true }, opts)).toMatchObject({ behavior: "allow" });
    expect(events).toEqual([]);
    expect(store.listAudit("c1").map((a) => a.decision)).toEqual(["allowed:auto", "allowed:auto", "allowed:auto"]);
  });

  test("other actions, shell, and power off ask", async () => {
    const { broker, events } = setup();
    const can = broker.canUseTool("c1");
    const calls = [
      can("mcp__computer__computer", { action: "left_click", coordinate: [1, 2] }, opts),
      can("mcp__computer__shell", { command: "ls" }, opts),
      can("mcp__computer__power", { on: false }, opts),
    ];
    expect(events.map((e) => (e.kind === "approval_request" ? e.approval.title : ""))).toEqual([
      "Computer: left_click at (1, 2)",
      "Computer shell: ls",
      "Turn the computer off and save its state",
    ]);
    for (const a of broker.pendingApprovals()) broker.decide(a.id, "deny");
    await Promise.all(calls);
  });

  test("request itself always asks, so the power handler can ask in bypass mode", async () => {
    const { broker, events } = setup();
    const p = broker.request("c1", "mcp__computer__power", { on: true });
    expect(events[0]).toMatchObject({ kind: "approval_request", approval: { title: "Turn the computer on" } });
    broker.decide(broker.pendingApprovals()[0]!.id, "allow");
    expect(await p).toMatchObject({ behavior: "allow" });
  });
});
