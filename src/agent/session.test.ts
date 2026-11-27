import { describe, expect, test } from "bun:test";
import type { Options, Query, SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Publisher } from "../bus.ts";
import { type Config, loadConfig } from "../config.ts";
import { openDb } from "../db/index.ts";
import { Store } from "../db/store.ts";
import type { AccountState, BotSummary, Conversation, StoredEvent, UiEvent } from "../shared/protocol.ts";
import { AccountManager, transcriptPath } from "./accounts.ts";
import { type QueryFn, SessionManager, UserError, stringifyToolResult, truncate } from "./session.ts";

type Step = SDKMessage | number; // A number sleeps that many milliseconds.
type Script = (turn: number) => Step[] | "hang";

class Recorder implements Publisher {
  events: StoredEvent[] = [];
  deltas: string[] = [];
  deltaChannels: (string | undefined)[] = [];
  conversations: Conversation[] = [];
  accountLists: AccountState[][] = [];
  botLists: BotSummary[][] = [];
  errors: string[] = [];
  deleted: string[] = [];
  conversationDeleted(id: string) {
    this.deleted.push(id);
  }
  event(_id: string, s: StoredEvent) {
    this.events.push(s);
  }
  delta(_id: string, t: string, channel?: string) {
    this.deltas.push(t);
    this.deltaChannels.push(channel);
  }
  conversation(c: Conversation) {
    this.conversations.push(c);
  }
  accounts(a: AccountState[]) {
    this.accountLists.push(a);
  }
  bots(b: BotSummary[]) {
    this.botLists.push(b);
  }
  error(m: string) {
    this.errors.push(m);
  }
  kinds(): string[] {
    return this.events.map((e) => e.event.kind);
  }
}

const base = { uuid: "00000000-0000-0000-0000-000000000000" as const, session_id: "sess-1" };

const init = (): SDKMessage => ({ ...base, type: "system", subtype: "init" }) as unknown as SDKMessage;
const delta = (text: string): SDKMessage =>
  ({
    ...base,
    type: "stream_event",
    parent_tool_use_id: null,
    event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
  }) as unknown as SDKMessage;
const assistant = (content: unknown[], extra: Record<string, unknown> = {}): SDKMessage =>
  ({ ...base, type: "assistant", parent_tool_use_id: null, message: { id: "m1", content }, ...extra }) as unknown as SDKMessage;
const toolResult = (id: string, content: unknown, is_error = false): SDKMessage =>
  ({
    ...base,
    type: "user",
    parent_tool_use_id: null,
    message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content, is_error }] },
  }) as unknown as SDKMessage;
const rateLimit = (info: Record<string, unknown>): SDKMessage =>
  ({ ...base, type: "rate_limit_event", rate_limit_info: info }) as unknown as SDKMessage;
const result = (total: number, extra: Record<string, unknown> = {}): SDKMessage =>
  ({
    ...base,
    type: "result",
    subtype: "success",
    is_error: false,
    duration_ms: 10,
    duration_api_ms: 5,
    num_turns: 2,
    result: "ok",
    total_cost_usd: total,
    usage: { input_tokens: 7, output_tokens: 3 },
    credential_expires_at: "2026-12-23T00:00:00Z",
    ...extra,
  }) as unknown as SDKMessage;

const fullTurn = (total: number): SDKMessage[] => [
  init(),
  delta("Hel"),
  delta("lo"),
  assistant([{ type: "tool_use", id: "tu1", name: "Read", input: { file_path: "/x" } }]),
  toolResult("tu1", [{ type: "text", text: "file body" }]),
  assistant([{ type: "text", text: "Hello" }]),
  rateLimit({ status: "allowed", resetsAt: 100, rateLimitType: "five_hour", utilization: 0.1 }),
  result(total),
];

interface FakeCalls {
  flagSettings: unknown[];
  thinking: unknown[];
  options: Options[];
  setModel: string[];
  modes: string[];
  contextCalls: string[];
  interrupted: number;
  closed: number;
}

function makeFake(script: Script) {
  const flags = { autoUnavailable: false, refuseBypass: false };
  const calls: FakeCalls = { flagSettings: [], thinking: [], options: [], setModel: [], modes: [], contextCalls: [], interrupted: 0, closed: 0 };
  const queryFn: QueryFn = ({ prompt, options }) => {
    calls.options.push(options ?? {});
    let turn = 0;
    let closed = false;
    async function* gen(): AsyncGenerator<SDKMessage, void> {
      for await (const _msg of prompt as AsyncIterable<SDKUserMessage>) {
        turn += 1;
        const out = script(turn);
        if (out === "hang") {
          await new Promise(() => {});
        } else {
          for (const m of out) {
            if (typeof m === "number") await Bun.sleep(m);
            else yield m;
          }
        }
        if (closed) return;
      }
    }
    const q = gen() as unknown as Query & Record<string, unknown>;
    q.interrupt = async () => {
      calls.interrupted += 1;
      return undefined;
    };
    q.setModel = async (m?: string) => {
      calls.setModel.push(m ?? "");
    };
    q.close = () => {
      closed = true;
      calls.closed += 1;
      void q.return?.(undefined);
    };
    (q as Record<string, unknown>).setPermissionMode = async (mode: string) => {
      calls.modes.push(mode);
      if (mode === "bypassPermissions" && flags.refuseBypass) throw new Error("disabled by policy");
      return { mode: mode === "auto" && flags.autoUnavailable ? "default" : mode };
    };
    (q as Record<string, unknown>).getContextUsage = async (opts?: { detail?: string }) => {
      calls.contextCalls.push(opts?.detail ?? "full");
      return {
        categories: [
          { id: "system_prompt", name: "System prompt", tokens: 3000, color: "x", kind: "used" },
          { id: "messages", name: "Messages", tokens: 12000, color: "x", kind: "used" },
          { id: "free_space", name: "Free space", tokens: 185000, color: "x", kind: "free" },
        ],
        totalTokens: 15000,
        maxTokens: 200000,
        rawMaxTokens: 200000,
        percentage: 8,
        gridRows: [],
        model: "claude-sonnet-5-5",
        memoryFiles: [{ path: "/w/.claude/CLAUDE.md", type: "Project", tokens: 400 }],
        mcpTools: [],
      };
    };
    q.applyFlagSettings = async (settings: unknown) => {
      calls.flagSettings.push(settings);
    };
    q.setMaxThinkingTokens = async (...args: unknown[]) => {
      calls.thinking.push(args);
    };
    q.supportedCommands = async () => [
      { name: "compact", description: "Compact the conversation", argumentHint: "<focus>" },
      { name: "login", description: "Sign in", argumentHint: "" },
      { name: "clear", description: "Clear", argumentHint: "" },
      { name: "review", description: "Review code", argumentHint: "" },
    ];
    q.supportedModels = async () => [
      {
        value: "sonnet", displayName: "Sonnet", description: "Everyday", resolvedModel: "claude-sonnet-5-5",
        supportsEffort: true, supportedEffortLevels: ["low", "medium", "high"],
      },
      { value: "haiku", displayName: "Haiku", description: "", resolvedModel: "claude-haiku-4-5-20251001" },
      { value: "claude-x", displayName: "Other", description: "" },
    ];
    q.accountInfo = async () => ({ subscriptionType: "Claude Pro" });
    return q;
  };
  return { queryFn, calls, flags };
}

const until = async (cond: () => boolean, ms = 1000) => {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error("Timed out waiting for the condition.");
    await Bun.sleep(2);
  }
};

function setup(script: Script, env: Record<string, string> = {}, cfgOverride: Partial<Config> = {}) {
  const dir = () => realpathSync(mkdtempSync(join(tmpdir(), "cb-sess-")));
  const cfg = { ...loadConfig({ DATA_DIR: dir(), WORKSPACE_DIR: dir(), HOME: dir(), ...env }), ...cfgOverride };
  const store = new Store(openDb(":memory:"));
  const bus = new Recorder();
  const accounts = new AccountManager(store, cfg, (l) => bus.accounts(l));
  const fake = makeFake(script);
  const sessions = new SessionManager({ cfg, store, accounts, bus, queryFn: fake.queryFn });
  return { cfg, store, bus, accounts, sessions, ...fake };
}

describe("SessionManager", () => {
  test("maps a full scripted turn to UI events", async () => {
    const t = setup(() => fullTurn(0.1));
    const conv = t.sessions.createConversation({});
    t.sessions.send(conv.id, "hi there");
    await until(() => t.bus.kinds().includes("turn_result"));

    expect(t.bus.kinds()).toEqual(["user_message", "tool_use", "tool_result", "assistant_text", "turn_result"]);
    const [user, use, res, text, turn] = t.bus.events.map((e) => e.event) as UiEvent[];
    expect(user).toMatchObject({ kind: "user_message", text: "hi there", account: "personal", model: "sonnet" });
    expect(use).toMatchObject({ kind: "tool_use", toolUseId: "tu1", name: "Read", input: { file_path: "/x" } });
    expect(res).toMatchObject({ kind: "tool_result", toolUseId: "tu1", isError: false, content: "file body", truncated: false });
    expect(text).toMatchObject({ kind: "assistant_text", text: "Hello" });
    expect(turn).toMatchObject({ kind: "turn_result", ok: true, subtype: "success", numTurns: 2 });
    expect((turn as { costUsd: number }).costUsd).toBeCloseTo(0.1);
    expect(t.bus.events.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5]);
    expect(t.bus.deltas).toEqual(["Hel", "lo"]);
    expect(t.bus.deltaChannels).toEqual(["text", "text"]);

    const stored = t.store.getConversation(conv.id)!;
    expect(stored.sessionId).toBe("sess-1");
    expect(stored.state).toBe("idle");
    expect(stored.title).toBe("hi there");
    expect(t.accounts.state("personal").windows.five_hour).toBeDefined();
    expect(t.accounts.state("personal").credentialExpiresAt).toBe("2026-12-23T00:00:00Z");
    await until(() => t.sessions.models("personal").length === 3);
    expect(t.sessions.models("personal")[0]).toMatchObject({ value: "sonnet", featured: true, label: "Sonnet 5.5", effortLevels: ["low", "medium", "high"] });
    t.sessions.shutdown();
  });

  test("records cost as the difference between cumulative totals", async () => {
    const t = setup((turn) => fullTurn(turn === 1 ? 0.1 : 0.25));
    const conv = t.sessions.createConversation({});
    t.sessions.send(conv.id, "one");
    await until(() => t.bus.kinds().filter((k) => k === "turn_result").length === 1);
    t.sessions.send(conv.id, "two");
    await until(() => t.bus.kinds().filter((k) => k === "turn_result").length === 2);
    const costs = t.bus.events.filter((e) => e.event.kind === "turn_result").map((e) => (e.event as { costUsd: number }).costUsd);
    expect(costs[0]).toBeCloseTo(0.1);
    expect(costs[1]).toBeCloseTo(0.15);
    expect(t.store.getConversation(conv.id)!.costUsd).toBeCloseTo(0.25);
    t.sessions.shutdown();
  });

  test("a resumed session does not double count the saved total", async () => {
    const t = setup(() => fullTurn(1.5));
    const conv = t.sessions.createConversation({});
    t.store.updateConversation(conv.id, { sessionId: "sess-1", lastTotalCost: 1.5 });
    t.sessions.send(conv.id, "again");
    await until(() => t.bus.kinds().includes("turn_result"));
    expect(t.calls.options[0]!.resume).toBe("sess-1");
    expect(t.store.getConversation(conv.id)!.costUsd).toBe(0);
    t.sessions.shutdown();
  });

  test("passes the documented options", async () => {
    const t = setup(() => fullTurn(0));
    const conv = t.sessions.createConversation({ account: "personal", model: "opus" });
    t.sessions.send(conv.id, "x");
    await until(() => t.bus.kinds().includes("turn_result"));
    const o = t.calls.options[0]!;
    expect(o.model).toBe("opus");
    expect(o.cwd).toBe(t.cfg.workspaceDir);
    expect(o.settingSources).toEqual(["project"]);
    expect(o.includePartialMessages).toBe(true);
    expect(o.permissionMode).toBe("default");
    expect(o.allowedTools).toEqual(expect.arrayContaining(["Read", "Grep", "Glob", "WebSearch", "Agent"]));
    expect(o.allowedTools).not.toContain("WebFetch");
    expect(o.allowedTools).not.toContain("Bash");
    for (const rule of [
      "Read(~/.ssh/**)", "Read(~/.aws/**)", "Read(~/.gnupg/**)", "Read(~/.config/gh/**)", "Read(~/.netrc)",
      "Read(~/.docker/**)", "Read(~/.kube/**)", "Read(~/.config/claude-bot/**)", "Read(~/claude-bot/data/**)",
      "Read(//etc/claude-bot/**)", "Read(~/.claude*/.credentials.json)", `Read(/${t.cfg.dataDir}/**)`,
      "Edit(**/.claude/**)", "Write(**/.claude/**)",
      "Edit(~/.bashrc)", "Edit(~/.bash_profile)", "Edit(~/.profile)", "Edit(~/.zshrc)", "Write(~/.zshrc)",
      "Edit(~/.config/systemd/**)", "Write(~/.config/systemd/**)", "Edit(~/.config/claude-bot/**)",
      `Edit(/${t.cfg.repoDir}/src/**)`, `Write(/${t.cfg.repoDir}/data/**)`, `Edit(/${t.cfg.repoDir}/package.json)`,
    ]) {
      expect(o.disallowedTools).toContain(rule);
    }
    // The working folder stays writable.
    expect(o.disallowedTools).not.toContain(`Edit(/${t.cfg.repoDir}/**)`);
    // Each "~/" rule also exists for the absolute home path.
    const home = process.env.HOME!;
    expect(o.disallowedTools).toContain(`Read(/${home}/.ssh/**)`);
    expect(o.disallowedTools).toContain(`Edit(/${home}/.bashrc)`);
    expect(o.disallowedTools).toEqual(expect.arrayContaining(["Bash(sudo *)", "Bash(rm -rf /*)", "Bash(rpm-ostree *)"]));
    expect(Object.keys(o.agents ?? {}).sort()).toEqual(["explorer", "researcher"]);
    expect(o.agents!.explorer!.model).toBe("haiku");
    expect(o.agents!.explorer!.tools).toEqual(["Read", "Grep", "Glob"]);
    expect(o.agents!.researcher!.tools).toEqual(["WebSearch", "WebFetch"]);
    expect(o.systemPrompt).toMatchObject({ type: "preset", preset: "claude_code" });
    expect(o.env!.CLAUDE_CONFIG_DIR).toBe(t.cfg.personalConfigDir);
    expect(typeof o.canUseTool).toBe("function");
    t.sessions.shutdown();
  });

  test("quota rejection marks the account and adds an error notice once", async () => {
    const t = setup(() => [
      init(),
      rateLimit({ status: "rejected", resetsAt: 4_000_000_000, rateLimitType: "five_hour" }),
      assistant([{ type: "text", text: "limit" }], { error: "rate_limit" }),
      result(0, { is_error: true, api_error_status: 429 }),
    ]);
    const conv = t.sessions.createConversation({});
    t.sessions.send(conv.id, "x");
    await until(() => t.bus.kinds().includes("turn_result"));
    expect(t.accounts.state("personal").status).toBe("rejected");
    const notices = t.bus.events.filter((e) => e.event.kind === "notice").map((e) => e.event as { text: string; level: string });
    expect(notices.length).toBe(1);
    expect(notices[0]!.level).toBe("error");
    expect(notices[0]!.text).toContain("Personal quota reached");
    expect(notices[0]!.text).toContain("work account");
    expect(t.bus.accountLists.at(-1)!.find((a) => a.account === "personal")!.status).toBe("rejected");
    t.sessions.shutdown();
  });

  test("a 429 result alone counts as quota reached", async () => {
    const t = setup(() => [init(), result(0, { is_error: true, api_error_status: 429 })]);
    const conv = t.sessions.createConversation({});
    t.sessions.send(conv.id, "x");
    await until(() => t.bus.kinds().includes("turn_result"));
    expect(t.accounts.state("personal").status).toBe("rejected");
    t.sessions.shutdown();
  });

  test("closes the least recently used idle query over the cap", async () => {
    const t = setup(() => fullTurn(0), { MAX_LIVE_QUERIES: "2" });
    const [a, b, c] = [1, 2, 3].map(() => t.sessions.createConversation({}));
    t.sessions.send(a!.id, "a");
    await until(() => t.bus.kinds().filter((k) => k === "turn_result").length === 1);
    await Bun.sleep(5);
    t.sessions.send(b!.id, "b");
    await until(() => t.bus.kinds().filter((k) => k === "turn_result").length === 2);
    t.sessions.send(c!.id, "c");
    expect(t.sessions.liveCount()).toBe(2);
    expect(t.store.getConversation(a!.id)!.live).toBe(false);
    expect(t.store.getConversation(b!.id)!.live).toBe(true);
    t.sessions.shutdown();
  });

  test("rejects a send when every live query is busy", async () => {
    const t = setup(() => "hang", { MAX_LIVE_QUERIES: "1" });
    const a = t.sessions.createConversation({});
    const b = t.sessions.createConversation({});
    t.sessions.send(a.id, "a");
    expect(() => t.sessions.send(b.id, "b")).toThrow(UserError);
    expect(t.store.listEvents(b.id).length).toBe(0);
    t.sessions.shutdown();
  });

  test("closes an idle query after the idle timeout", async () => {
    const t = setup(() => fullTurn(0), { IDLE_CLOSE_MS: "30" });
    const conv = t.sessions.createConversation({});
    t.sessions.send(conv.id, "x");
    await until(() => t.bus.kinds().includes("turn_result"));
    expect(t.sessions.liveCount()).toBe(1);
    await until(() => t.sessions.liveCount() === 0, 500);
    expect(t.calls.closed).toBe(1);
  });

  test("interrupt reaches the query", async () => {
    const t = setup(() => "hang");
    const conv = t.sessions.createConversation({});
    t.sessions.send(conv.id, "x");
    t.sessions.interrupt(conv.id);
    expect(t.calls.interrupted).toBe(1);
    expect(t.store.getConversation(conv.id)!.state).toBe("running");
    t.sessions.shutdown();
  });

  test("interrupt expires the conversation's pending approvals", async () => {
    const t = setup(() => "hang");
    const conv = t.sessions.createConversation({});
    t.sessions.send(conv.id, "x");
    const decision = t.sessions.broker.request(conv.id, "mcp__gmail__send_message", { to: "a@b.com" });
    expect(t.sessions.broker.pendingApprovals().length).toBe(1);
    t.sessions.interrupt(conv.id);
    expect((await decision).behavior).toBe("deny");
    expect(t.sessions.broker.pendingApprovals().length).toBe(0);
    t.sessions.shutdown();
  });

  test("setModel updates a live query and logs model_changed", async () => {
    const t = setup(() => fullTurn(0));
    const conv = t.sessions.createConversation({});
    t.sessions.send(conv.id, "x");
    await until(() => t.bus.kinds().includes("turn_result"));
    await t.sessions.setModel(conv.id, "haiku");
    expect(t.calls.setModel).toEqual(["haiku"]);
    expect(t.bus.events.at(-1)!.event).toEqual({ kind: "model_changed", model: "haiku" });
    expect(t.store.getConversation(conv.id)!.model).toBe("haiku");
    t.sessions.shutdown();
  });


  test("switching accounts copies the transcript and resumes on the other account", async () => {
    const t = setup(() => fullTurn(0));
    const conv = t.sessions.createConversation({ account: "personal" });
    t.sessions.send(conv.id, "x");
    await until(() => t.bus.kinds().includes("turn_result"));

    const src = transcriptPath(t.cfg.personalConfigDir, t.cfg.workspaceDir, "sess-1");
    mkdirSync(join(src, ".."), { recursive: true });
    writeFileSync(src, "history\n");

    t.sessions.switchAccount(conv.id, "work");
    expect(t.sessions.liveCount()).toBe(0);
    expect(existsSync(transcriptPath(t.cfg.workConfigDir, t.cfg.workspaceDir, "sess-1"))).toBe(true);
    expect(t.bus.events.at(-1)!.event).toEqual({ kind: "account_switched", from: "personal", to: "work" });
    expect(t.store.getConversation(conv.id)!.account).toBe("work");

    t.sessions.send(conv.id, "again");
    const o = t.calls.options.at(-1)!;
    expect(o.resume).toBe("sess-1");
    expect("CLAUDE_CONFIG_DIR" in o.env!).toBe(false);
    t.sessions.shutdown();
  });

  test("refuses to switch accounts mid-turn", () => {
    const t = setup(() => "hang");
    const conv = t.sessions.createConversation({});
    t.sessions.send(conv.id, "x");
    expect(() => t.sessions.switchAccount(conv.id, "work")).toThrow(UserError);
    t.sessions.shutdown();
  });

  test("keeps running and logging when no listener is attached", async () => {
    const t = setup(() => fullTurn(0));
    const conv = t.sessions.createConversation({});
    t.sessions.send(conv.id, "x"); // The recorder is the only listener, and it never subscribes sockets.
    await until(() => t.store.getConversation(conv.id)!.lastSeq === 5);
    t.sessions.shutdown();
  });

  test("recover resets running states and expires leftover approvals", () => {
    const t = setup(() => fullTurn(0));
    const conv = t.sessions.createConversation({});
    t.store.updateConversation(conv.id, { state: "waiting_approval" });
    t.store.insertApproval({
      id: "old", conversationId: conv.id, toolUseId: "t", tool: "Bash", input: {}, title: "x",
      status: "pending", createdAt: new Date().toISOString(),
    });
    t.sessions.recover();
    expect(t.store.getConversation(conv.id)!.state).toBe("idle");
    expect(t.store.getApprovalStatus("old")).toBe("expired");
  });
});

describe("SessionManager robustness", () => {
  test("truncates large tool_use input in the event and audit logs", async () => {
    const big = "y".repeat(30_000);
    const t = setup(() => [init(), assistant([{ type: "tool_use", id: "tu", name: "Write", input: { file_path: "/f", content: big } }]), result(0)]);
    const conv = t.sessions.createConversation({});
    t.sessions.send(conv.id, "x");
    await until(() => t.bus.kinds().includes("turn_result"));
    const use = t.bus.events.find((e) => e.event.kind === "tool_use")!.event as { input: Record<string, unknown> };
    expect((use.input.content as string).length).toBe(20_000);
    expect(use.input._truncated).toBe(true);
    expect(t.store.listAudit(conv.id)[0]!.input.length).toBeLessThan(25_000);
    t.sessions.shutdown();
  });

  test("ignores messages that a closed query delivers late", async () => {
    const t = setup((_turn) => [init(), 40, assistant([{ type: "text", text: "late" }]), result(0)]);
    const conv = t.sessions.createConversation({});
    t.sessions.send(conv.id, "x");
    await until(() => t.calls.options.length === 1);
    t.sessions.closeLive(conv.id);
    await Bun.sleep(100);
    expect(t.bus.kinds()).toEqual(["user_message"]);
  });

  test("a stale idle timer does not close a newer query", async () => {
    const t = setup((_turn) => [init(), 30, result(0)], { IDLE_CLOSE_MS: "50" });
    const conv = t.sessions.createConversation({});
    t.sessions.send(conv.id, "one");
    t.sessions.closeLive(conv.id);
    t.sessions.send(conv.id, "two"); // A new query for the same conversation.
    await until(() => t.bus.kinds().includes("turn_result"));
    expect(t.sessions.liveCount()).toBe(1);
    t.sessions.shutdown();
  });
});

const thinkingDelta = (text: string): SDKMessage =>
  ({
    ...base, type: "stream_event", parent_tool_use_id: null,
    event: { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: text } },
  }) as unknown as SDKMessage;

const readyTurn = (): Step[] => [init(), 15, result(0)];

describe("models, effort, and thinking", () => {
  test("starts queries with effort and the thinking display", async () => {
    const t = setup(() => readyTurn());
    const conv = t.sessions.createConversation({ effort: "high", thinkingDisplay: "omitted" });
    expect(conv).toMatchObject({ effort: "high", thinkingDisplay: "omitted" });
    t.sessions.send(conv.id, "x");
    expect(t.calls.options[0]!.effort).toBe("high");
    expect(t.calls.options[0]!.thinking).toEqual({ type: "adaptive", display: "omitted" });
    const d = t.sessions.createConversation({});
    t.sessions.send(d.id, "x");
    expect(t.calls.options[1]!.effort).toBeUndefined();
    expect(t.calls.options[1]!.thinking).toEqual({ type: "adaptive", display: "summarized" });
    t.sessions.shutdown();
  });

  test("setEffort applies flag settings on a live query and logs effort_changed", async () => {
    const t = setup(() => readyTurn());
    const conv = t.sessions.createConversation({ model: "sonnet" });
    t.sessions.send(conv.id, "x");
    await until(() => t.bus.kinds().includes("turn_result"));
    await until(() => t.sessions.models("personal").length === 3);
    await t.sessions.setEffort(conv.id, "medium");
    expect(t.calls.flagSettings).toEqual([{ effortLevel: "medium" }]);
    expect(t.store.getConversation(conv.id)!.effort).toBe("medium");
    expect(t.bus.events.at(-1)!.event).toEqual({ kind: "effort_changed", effort: "medium" });
    await t.sessions.setEffort(conv.id, null);
    expect(t.calls.flagSettings.at(-1)).toEqual({ effortLevel: null });
    expect(t.store.getConversation(conv.id)!.effort).toBeNull();
    t.sessions.shutdown();
  });

  test("setEffort clamps to the nearest supported level and says so", async () => {
    const t = setup(() => readyTurn());
    const conv = t.sessions.createConversation({ model: "sonnet" });
    t.sessions.send(conv.id, "x");
    await until(() => t.sessions.models("personal").length === 3);
    await t.sessions.setEffort(conv.id, "max");
    expect(t.calls.flagSettings).toEqual([{ effortLevel: "high" }]);
    const notice = t.bus.events.find((e) => e.event.kind === "notice")!.event as { text: string };
    expect(notice.text).toContain("max");
    expect(notice.text).toContain("high");
    expect(t.store.getConversation(conv.id)!.effort).toBe("high");
    t.sessions.shutdown();
  });

  test("setEffort on a model without effort control changes nothing", async () => {
    const t = setup(() => readyTurn());
    const conv = t.sessions.createConversation({ model: "haiku" });
    t.sessions.send(conv.id, "x");
    await until(() => t.sessions.models("personal").length === 3);
    await t.sessions.setEffort(conv.id, "low");
    expect(t.calls.flagSettings).toEqual([]);
    expect(t.store.getConversation(conv.id)!.effort).toBeNull();
    expect(t.bus.kinds().filter((k) => k === "effort_changed").length).toBe(0);
    t.sessions.shutdown();
  });


  test("changing to a model that lacks the stored effort clamps it", async () => {
    const t = setup(() => readyTurn());
    const conv = t.sessions.createConversation({ model: "sonnet", effort: "high" });
    t.sessions.send(conv.id, "x");
    await until(() => t.sessions.models("personal").length === 3);
    await t.sessions.setModel(conv.id, "haiku");
    expect(t.store.getConversation(conv.id)!.effort).toBeNull();
    t.sessions.shutdown();
  });


  test("maps thinking blocks to events and thinking deltas to their own channel", async () => {
    const t = setup(() => [
      init(),
      thinkingDelta("hm"),
      delta("A"),
      assistant([{ type: "thinking", thinking: "Considering options", signature: "s" }]),
      assistant([{ type: "thinking", thinking: "  ", signature: "s" }]),
      assistant([{ type: "thinking", thinking: "From a subagent" }], { parent_tool_use_id: "tool-1" }),
      assistant([{ type: "text", text: "Answer" }]),
      result(0),
    ]);
    const conv = t.sessions.createConversation({});
    t.sessions.send(conv.id, "x");
    await until(() => t.bus.kinds().includes("turn_result"));
    expect(t.bus.deltas).toEqual(["hm", "A"]);
    expect(t.bus.deltaChannels).toEqual(["thinking", "text"]);
    const thinking = t.bus.events.filter((e) => e.event.kind === "thinking").map((e) => e.event);
    expect(thinking).toMatchObject([
      { kind: "thinking", text: "Considering options" },
      { kind: "thinking", text: "From a subagent", parentToolUseId: "tool-1" },
    ]);
    expect(t.bus.kinds()).toEqual(["user_message", "thinking", "thinking", "assistant_text", "turn_result"]);
    t.sessions.shutdown();
  });
});

describe("attachments", () => {
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("rest")]);

  test("sends images as base64 blocks and files as a path trailer", async () => {
    const t = setup(() => readyTurn());
    const conv = t.sessions.createConversation({});
    const image = await t.sessions.uploads.save(conv.id, new File([png], "shot.png", { type: "image/png" }));
    const doc = await t.sessions.uploads.save(conv.id, new File(["hello"], "notes.txt", { type: "text/plain" }));
    const sent: SDKUserMessage[] = [];
    const spy: QueryFn = (p) => {
      (async () => { for await (const m of p.prompt) sent.push(m); })();
      return t.queryFn(p);
    };
    const sessions = new SessionManager({ cfg: t.cfg, store: t.store, accounts: t.accounts, bus: t.bus, queryFn: spy });
    sessions.send(conv.id, "look", [image.id, doc.id, image.id]);
    await until(() => sent.length === 1);
    const content = sent[0]!.message.content as { type: string; text?: string; source?: { data: string; media_type: string } }[];
    expect(content[0]).toMatchObject({ type: "image", source: { type: "base64", media_type: "image/png", data: png.toString("base64") } });
    expect(content[1]!.type).toBe("text");
    expect(content[1]!.text).toBe(`look\n\nAttached files:\n- ${doc.path} (notes.txt, 5 B)`);
    expect(content.length).toBe(2);
    const stored = t.bus.events.find((e) => e.event.kind === "user_message")!.event as { attachments: unknown[]; text: string };
    expect(stored.text).toBe("look");
    expect(stored.attachments).toEqual([image, doc]);
    sessions.shutdown();
  });

  test("rejects another conversation's attachment and leaves no trace", async () => {
    const t = setup(() => readyTurn());
    const a = t.sessions.createConversation({});
    const b = t.sessions.createConversation({});
    const doc = await t.sessions.uploads.save(a.id, new File(["x"], "a.txt"));
    expect(() => t.sessions.send(b.id, "hi", [doc.id])).toThrow(UserError);
    expect(() => t.sessions.send(b.id, "hi", ["missing"])).toThrow(UserError);
    expect(t.store.listEvents(b.id).length).toBe(0);
    expect(t.sessions.liveCount()).toBe(0);
  });

  test("allows an attachment with no text, and rejects an empty message", async () => {
    const t = setup(() => readyTurn());
    const conv = t.sessions.createConversation({});
    expect(() => t.sessions.send(conv.id, "  ")).toThrow(UserError);
    const doc = await t.sessions.uploads.save(conv.id, new File(["x"], "a.txt"));
    t.sessions.send(conv.id, "", [doc.id]);
    expect(t.store.getConversation(conv.id)!.title).toBe("a.txt");
    t.sessions.shutdown();
  });
});

describe("commands list", () => {
  test("lists app commands, then Claude commands without terminal-only or duplicate ones", async () => {
    const t = setup(() => readyTurn());
    const conv = t.sessions.createConversation({});
    expect(t.sessions.commands(conv.id).every((c) => c.source === "app")).toBe(true);
    t.sessions.send(conv.id, "x");
    await until(() => t.sessions.commands(conv.id).some((c) => c.source === "claude"));
    const list = t.sessions.commands(conv.id);
    expect(list.filter((c) => c.source === "app").map((c) => c.name)).toEqual(["new", "clear", "model", "effort", "thinking", "account"]);
    const claude = list.filter((c) => c.source === "claude");
    expect(claude.map((c) => c.name)).toEqual(["compact", "review"]);
    expect(claude[0]).toEqual({ name: "compact", description: "Compact the conversation", argumentHint: "<focus>", source: "claude" });
    // After the query closes, the account's last list still serves.
    t.sessions.closeLive(conv.id);
    expect(t.sessions.commands(conv.id).some((c) => c.name === "compact")).toBe(true);
    expect(t.sessions.commands().every((c) => c.source === "app")).toBe(true);
  });
});

describe("tool result text", () => {
  test("flattens blocks", () => {
    expect(stringifyToolResult("plain")).toBe("plain");
    expect(stringifyToolResult([{ type: "text", text: "a" }, { type: "image" }])).toBe("a\n[image content]");
    expect(stringifyToolResult(undefined)).toBe("");
  });

  test("truncates at 20,000 characters", () => {
    expect(truncate("x".repeat(20_000)).truncated).toBe(false);
    const t = truncate("x".repeat(20_001));
    expect(t.truncated).toBe(true);
    expect(t.text.length).toBe(20_000);
  });
});

const initMode = (mode: string): SDKMessage =>
  ({ ...base, type: "system", subtype: "init", permissionMode: mode }) as unknown as SDKMessage;

describe("permission modes", () => {
  test("a new query starts in the conversation's mode, with bypass allowed", async () => {
    const t = setup(() => [init(), result(0)]);
    const conv = t.sessions.createConversation({ permissionMode: "auto" });
    t.sessions.send(conv.id, "hi");
    await until(() => t.bus.kinds().includes("turn_result"));
    expect(t.calls.options[0]).toMatchObject({ permissionMode: "auto", allowDangerouslySkipPermissions: true });
    t.sessions.shutdown();
  });

  test("changing the mode of a closed conversation stores it for the next query", async () => {
    const t = setup(() => [init(), result(0)]);
    const conv = t.sessions.createConversation({});
    await t.sessions.setPermissionMode(conv.id, "acceptEdits");
    expect(t.store.getConversation(conv.id)!.permissionMode).toBe("acceptEdits");
    expect(t.bus.events.at(-1)!.event).toEqual({ kind: "permission_mode_changed", mode: "acceptEdits" });
    expect(t.calls.modes).toEqual([]);
  });

  test("a live query records the mode Claude Code reports", async () => {
    const t = setup(() => [init(), result(0)]);
    t.flags.autoUnavailable = true;
    const conv = t.sessions.createConversation({});
    t.sessions.send(conv.id, "hi");
    await until(() => t.bus.kinds().includes("turn_result"));
    await t.sessions.setPermissionMode(conv.id, "auto");
    expect(t.calls.modes).toEqual(["auto"]);
    expect(t.store.getConversation(conv.id)!.permissionMode).toBe("default");
    expect(t.bus.events.at(-1)!.event).toEqual({ kind: "permission_mode_changed", mode: "default", requested: "auto" });
    t.sessions.shutdown();
  });

  test("a refused mode leaves the mode unchanged and says so", async () => {
    const t = setup(() => [init(), result(0)]);
    t.flags.refuseBypass = true;
    const conv = t.sessions.createConversation({});
    t.sessions.send(conv.id, "hi");
    await until(() => t.bus.kinds().includes("turn_result"));
    await t.sessions.setPermissionMode(conv.id, "bypassPermissions");
    expect(t.store.getConversation(conv.id)!.permissionMode).toBe("default");
    expect(t.bus.events.at(-1)!.event).toMatchObject({ kind: "notice", level: "warning" });
    t.sessions.shutdown();
  });

  test("a different mode in the init message replaces the stored one", async () => {
    const t = setup(() => [initMode("default"), result(0)]);
    const conv = t.sessions.createConversation({ permissionMode: "auto" });
    t.sessions.send(conv.id, "hi");
    await until(() => t.bus.kinds().includes("turn_result"));
    expect(t.store.getConversation(conv.id)!.permissionMode).toBe("default");
    expect(t.bus.kinds()).toContain("permission_mode_changed");
    t.sessions.shutdown();
  });

  test("approving a plan returns to the mode used before planning", async () => {
    const t = setup(() => [init(), result(0)]);
    const conv = t.sessions.createConversation({ permissionMode: "acceptEdits" });
    t.sessions.send(conv.id, "hi");
    await until(() => t.bus.kinds().includes("turn_result"));
    await t.sessions.setPermissionMode(conv.id, "plan");
    const decision = t.sessions.broker.request(conv.id, "ExitPlanMode", { plan: "1. Do it" });
    const approval = t.sessions.broker.pendingApprovals()[0]!;
    expect(approval.title).toBe("Approve the plan and start working");
    t.sessions.broker.decide(approval.id, "allow");
    expect((await decision).behavior).toBe("allow");
    await until(() => t.store.getConversation(conv.id)!.permissionMode === "acceptEdits");
    expect(t.calls.modes).toEqual(["plan", "acceptEdits"]);
    t.sessions.shutdown();
  });
});

describe("context usage", () => {
  test("each turn stores a summary snapshot", async () => {
    const t = setup(() => [init(), result(0)]);
    const conv = t.sessions.createConversation({});
    t.sessions.send(conv.id, "hi");
    await until(() => t.store.getConversation(conv.id)!.context !== null);
    const ctx = t.store.getConversation(conv.id)!.context!;
    expect(ctx).toMatchObject({ totalTokens: 15000, maxTokens: 200000, percentage: 8, detail: "summary" });
    expect(ctx.categories.map((c) => c.kind)).toEqual(["used", "used", "free"]);
    expect(ctx.memoryFiles).toEqual([{ path: "/w/.claude/CLAUDE.md", tokens: 400 }]);
    expect(t.calls.contextCalls).toEqual(["summary"]);
    expect(t.bus.conversations.at(-1)!.context?.totalTokens).toBe(15000);
    t.sessions.shutdown();
  });

  test("a full count needs a live session", async () => {
    const t = setup(() => [init(), result(0)]);
    const conv = t.sessions.createConversation({});
    await expect(t.sessions.refreshContext(conv.id, "full")).rejects.toBeInstanceOf(UserError);
  });

  test("resetting a session clears its ID and context", async () => {
    const t = setup(() => [init(), result(0)]);
    const conv = t.sessions.createConversation({});
    t.sessions.send(conv.id, "hi");
    await until(() => t.store.getConversation(conv.id)!.context !== null);
    t.sessions.resetSession(conv.id);
    const after = t.store.getConversation(conv.id)!;
    expect(after.sessionId).toBeNull();
    expect(after.context).toBeNull();
    expect(after.live).toBe(false);
    expect(t.bus.kinds().at(-1)).toBe("session_reset");
  });
});

describe("working folder", () => {
  const folder = (t: ReturnType<typeof setup>, name: string) => {
    const path = join(t.cfg.homeDir, name);
    mkdirSync(path, { recursive: true });
    return path;
  };
  const appendOf = (o: Options) => (o.systemPrompt as { append: string }).append;

  test("a new chat works in the workspace, and the query gets that folder", () => {
    const t = setup(() => fullTurn(0));
    const conv = t.sessions.createConversation({});
    expect(conv.cwd).toBe(t.cfg.workspaceDir);
    t.sessions.send(conv.id, "x");
    expect(t.calls.options[0]!.cwd).toBe(t.cfg.workspaceDir);
    t.sessions.shutdown();
  });

  test("a chosen folder is validated, stored, and used by the query", () => {
    const t = setup(() => fullTurn(0));
    const app = folder(t, "app");
    const conv = t.sessions.createConversation({ cwd: app });
    expect(conv.cwd).toBe(app);
    t.sessions.send(conv.id, "x");
    expect(t.calls.options[0]!.cwd).toBe(app);
    expect(() => t.sessions.createConversation({ cwd: t.cfg.dataDir })).toThrow(UserError);
    expect(() => t.sessions.createConversation({ cwd: t.cfg.repoDir })).toThrow(UserError);
    expect(() => t.sessions.createConversation({ cwd: "relative" })).toThrow(UserError);
    t.sessions.shutdown();
  });

  test("a new chat starts in the folder the last chat used", () => {
    const t = setup(() => fullTurn(0));
    const app = folder(t, "app");
    const first = t.sessions.createConversation({});
    t.sessions.setCwd(first.id, app);
    expect(t.sessions.createConversation({}).cwd).toBe(app);
    // A folder that went away falls back to the workspace.
    rmSync(app, { recursive: true });
    expect(t.sessions.createConversation({}).cwd).toBe(t.cfg.workspaceDir);
  });

  test("changing the folder copies the transcript, closes the query, and resumes there", async () => {
    const t = setup(() => fullTurn(0));
    const app = folder(t, "app");
    const conv = t.sessions.createConversation({});
    t.sessions.send(conv.id, "x");
    await until(() => t.bus.kinds().includes("turn_result"));

    const src = transcriptPath(t.cfg.personalConfigDir, t.cfg.workspaceDir, "sess-1");
    mkdirSync(join(src, ".."), { recursive: true });
    writeFileSync(src, "history\n");

    t.sessions.setCwd(conv.id, app);
    expect(t.sessions.liveCount()).toBe(0);
    const dst = transcriptPath(t.cfg.personalConfigDir, app, "sess-1");
    expect(readFileSync(dst, "utf8")).toBe("history\n");
    expect(t.bus.events.at(-1)!.event).toEqual({ kind: "cwd_changed", from: t.cfg.workspaceDir, to: app });
    expect(t.store.getConversation(conv.id)).toMatchObject({ cwd: app, sessionId: "sess-1" });
    expect(t.bus.conversations.at(-1)).toMatchObject({ id: conv.id, cwd: app });

    t.sessions.send(conv.id, "again");
    const o = t.calls.options.at(-1)!;
    expect(o.cwd).toBe(app);
    expect(o.resume).toBe("sess-1");
    t.sessions.shutdown();
  });

  test("without a transcript, the session starts fresh and says so", async () => {
    const t = setup(() => fullTurn(0));
    const app = folder(t, "app");
    const conv = t.sessions.createConversation({});
    t.sessions.send(conv.id, "x");
    await until(() => t.bus.kinds().includes("turn_result"));
    t.sessions.setCwd(conv.id, app);
    expect(t.store.getConversation(conv.id)!.sessionId).toBeNull();
    expect(t.bus.events.map((e) => e.event.kind).slice(-2)).toEqual(["notice", "cwd_changed"]);
    t.sessions.shutdown();
  });

  test("refuses to change the folder mid-turn, and refuses folders that aren't allowed", () => {
    const t = setup(() => "hang");
    const app = folder(t, "app");
    const conv = t.sessions.createConversation({});
    t.sessions.send(conv.id, "x");
    expect(() => t.sessions.setCwd(conv.id, app)).toThrow(/Stop the running turn/);
    expect(() => t.sessions.setCwd(conv.id, t.cfg.dataDir)).toThrow(UserError);
    expect(t.store.getConversation(conv.id)!.cwd).toBe(t.cfg.workspaceDir);
    t.sessions.shutdown();
  });

  test("PATCH applies the folder, and a refused folder leaves the other fields alone", () => {
    const t = setup(() => fullTurn(0));
    const app = folder(t, "app");
    const conv = t.sessions.createConversation({});
    expect(t.sessions.patchConversation(conv.id, { cwd: app, title: "In app" })).toMatchObject({ cwd: app, title: "In app" });
    expect(() => t.sessions.patchConversation(conv.id, { cwd: t.cfg.dataDir, title: "Nope" })).toThrow(UserError);
    expect(t.store.getConversation(conv.id)!.title).toBe("In app");
  });

  test("the prompt carries the workspace instructions outside the workspace only", () => {
    const t = setup(() => fullTurn(0));
    mkdirSync(join(t.cfg.workspaceDir, ".claude"));
    writeFileSync(join(t.cfg.workspaceDir, ".claude", "CLAUDE.md"), "Always answer in haiku.\n");
    const app = folder(t, "app");

    const inWorkspace = t.sessions.createConversation({});
    t.sessions.send(inWorkspace.id, "x");
    expect(appendOf(t.calls.options[0]!)).not.toContain("Always answer in haiku.");
    // Project settings load from the folder, so the project's own CLAUDE.md loads there too.
    expect(t.calls.options[0]!.settingSources).toEqual(["project"]);

    const elsewhere = t.sessions.createConversation({ cwd: app });
    t.sessions.send(elsewhere.id, "x");
    const o = t.calls.options[1]!;
    expect(appendOf(o)).toContain("# Standing instructions");
    expect(appendOf(o)).toContain("Always answer in haiku.");
    expect(o.settingSources).toEqual(["project"]);
    t.sessions.shutdown();
  });

  test("the deny rules hold in any folder", () => {
    const t = setup(() => fullTurn(0));
    const conv = t.sessions.createConversation({ cwd: folder(t, "app") });
    t.sessions.send(conv.id, "x");
    const o = t.calls.options[0]!;
    expect(o.disallowedTools).toContain("Bash(sudo *)");
    expect(o.disallowedTools).toContain(`Read(/${t.cfg.dataDir}/**)`);
    t.sessions.shutdown();
  });

  test("a deleted folder falls back to the workspace at the next query", () => {
    const t = setup(() => fullTurn(0));
    const app = folder(t, "app");
    const conv = t.sessions.createConversation({ cwd: app });
    rmSync(app, { recursive: true });
    t.sessions.send(conv.id, "x");
    expect(t.calls.options[0]!.cwd).toBe(t.cfg.workspaceDir);
    expect(t.store.getConversation(conv.id)!.cwd).toBe(t.cfg.workspaceDir);
    expect(t.bus.kinds()).toContain("cwd_changed");
    t.sessions.shutdown();
  });

  test("an account switch copies the transcript of the conversation's own folder", async () => {
    const t = setup(() => fullTurn(0));
    const app = folder(t, "app");
    const conv = t.sessions.createConversation({ cwd: app });
    t.sessions.send(conv.id, "x");
    await until(() => t.bus.kinds().includes("turn_result"));
    const src = transcriptPath(t.cfg.personalConfigDir, app, "sess-1");
    mkdirSync(join(src, ".."), { recursive: true });
    writeFileSync(src, "history\n");
    t.sessions.switchAccount(conv.id, "work");
    expect(existsSync(transcriptPath(t.cfg.workConfigDir, app, "sess-1"))).toBe(true);
    t.sessions.shutdown();
  });
});

describe("deleting a conversation", () => {
  const put = (path: string, text = "x") => {
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, text);
  };

  test("removes the rows, uploaded files, and transcripts of both accounts", async () => {
    const t = setup(() => fullTurn(0));
    const conv = t.sessions.createConversation({});
    const upload = await t.sessions.uploads.save(conv.id, new File(["hello"], "notes.txt", { type: "text/plain" }));
    t.sessions.send(conv.id, "x", [upload.id]);
    await until(() => t.bus.kinds().includes("turn_result"));
    const other = t.sessions.createConversation({});

    // The transcript sits in the workspace folder of both accounts, and in a folder the chat used before.
    const mine = [
      transcriptPath(t.cfg.personalConfigDir, t.cfg.workspaceDir, "sess-1"),
      transcriptPath(t.cfg.workConfigDir, t.cfg.workspaceDir, "sess-1"),
      join(t.cfg.personalConfigDir, "projects", "-var-home-old-folder", "sess-1.jsonl"),
      join(t.cfg.personalConfigDir, "projects", "-var-home-old-folder", "sess-1", "subagents", "a.jsonl"),
    ];
    const keep = join(t.cfg.personalConfigDir, "projects", "-var-home-old-folder", "sess-2.jsonl");
    for (const path of mine) put(path);
    put(keep);

    t.sessions.deleteConversation(conv.id);

    expect(t.store.getConversation(conv.id)).toBeNull();
    expect(t.store.listEvents(conv.id, 0)).toEqual([]);
    expect(t.store.getUpload(upload.id)).toBeNull();
    expect(existsSync(upload.path)).toBe(false);
    expect(existsSync(join(t.sessions.uploads.root, conv.id))).toBe(false);
    for (const path of mine) expect(existsSync(path)).toBe(false);
    expect(existsSync(keep)).toBe(true);
    expect(t.sessions.liveCount()).toBe(0);
    expect(t.bus.deleted).toEqual([conv.id]);
    expect(t.store.getConversation(other.id)).not.toBeNull();
    t.sessions.shutdown();
  });

  test("a conversation with no files or session deletes without error", () => {
    const t = setup(() => fullTurn(0));
    const conv = t.sessions.createConversation({});
    t.sessions.deleteConversation(conv.id);
    expect(t.store.getConversation(conv.id)).toBeNull();
    expect(() => t.sessions.deleteConversation(conv.id)).toThrow(UserError);
  });

  test("stops a running turn, expires its approval, and closes the query", async () => {
    const t = setup(() => "hang");
    const conv = t.sessions.createConversation({});
    t.sessions.send(conv.id, "x");
    const decision = t.sessions.broker.request(conv.id, "Bash", { command: "ls" });
    expect(t.store.listPendingApprovals()).toHaveLength(1);

    t.sessions.deleteConversation(conv.id);

    expect(t.calls.interrupted).toBe(1);
    expect(t.calls.closed).toBe(1);
    expect(await decision).toMatchObject({ behavior: "deny" });
    expect(t.store.listPendingApprovals()).toEqual([]);
    expect(t.store.getConversation(conv.id)).toBeNull();
    expect(t.sessions.liveCount()).toBe(0);
    // Nothing from the stopped query lands on the deleted conversation.
    await Bun.sleep(20);
    expect(t.bus.errors).toEqual([]);
  });

  test("a bot's main thread can't be deleted, but a run can", () => {
    const t = setup(() => fullTurn(0));
    const thread = t.sessions.createConversation({ kind: "bot", botId: "b1", title: "Bot" });
    const run = t.sessions.createConversation({ kind: "run", botId: "b1", title: "Run" });
    expect(() => t.sessions.deleteConversation(thread.id)).toThrow(/main thread/);
    expect(t.store.getConversation(thread.id)).not.toBeNull();
    t.sessions.deleteConversation(run.id);
    expect(t.store.getConversation(run.id)).toBeNull();
    expect(t.bus.deleted).toEqual([run.id]);
  });

  test("an archived chat can be deleted", () => {
    const t = setup(() => fullTurn(0));
    const conv = t.sessions.createConversation({});
    t.sessions.patchConversation(conv.id, { archived: true });
    t.sessions.deleteConversation(conv.id);
    expect(t.sessions.list(true)).toEqual([]);
  });
});

describe("per-chat tool selection", () => {
  const server = (t: ReturnType<typeof setup>, id: string) =>
    t.store.insertMcpServer({
      id,
      name: id,
      label: id,
      transport: "stdio",
      url: null,
      command: "x",
      args: [],
      auth: "none",
      headersEnc: null,
      envEnc: null,
      oauthEnc: null,
      enabledInChats: true,
      enabled: true,
      status: "ok",
      error: null,
      tools: [],
      checkedAt: null,
      createdAt: "x",
      updatedAt: "x",
    } as never);

  test("a new chat follows the defaults", () => {
    const t = setup(() => fullTurn(0));
    expect(t.sessions.createConversation({})).toMatchObject({ mcpServers: null, connectors: null });
  });

  test("saves a selection and passes it to the next query, and null resets it", async () => {
    const t = setup(() => fullTurn(0));
    server(t, "s1");
    const conv = t.sessions.createConversation({});
    const seen: unknown[] = [];
    t.sessions.mcpRuntime = { optionsFor: (c) => (seen.push([c.mcpServers, c.connectors]), null) };
    t.sessions.connectorRuntime = { optionsFor: () => null };

    const patched = t.sessions.patchConversation(conv.id, { mcpServers: ["s1", "s1"], connectors: ["gmail"] });
    expect(patched).toMatchObject({ mcpServers: ["s1"], connectors: ["gmail"] });
    expect(t.bus.conversations.at(-1)).toMatchObject({ mcpServers: ["s1"], connectors: ["gmail"] });

    t.sessions.send(conv.id, "x");
    await until(() => t.bus.kinds().includes("turn_result"));
    expect(seen.at(-1)).toEqual([["s1"], ["gmail"]]);

    t.sessions.patchConversation(conv.id, { mcpServers: null, connectors: null });
    expect(t.store.getConversation(conv.id)).toMatchObject({ mcpServers: null, connectors: null });
    t.sessions.shutdown();
  });

  test("closes the idle query so the next turn resumes with the new set", async () => {
    const t = setup(() => fullTurn(0));
    server(t, "s1");
    const conv = t.sessions.createConversation({});
    t.sessions.send(conv.id, "x");
    await until(() => t.bus.kinds().includes("turn_result"));
    expect(t.sessions.liveCount()).toBe(1);

    t.sessions.patchConversation(conv.id, { mcpServers: ["s1"] });
    expect(t.sessions.liveCount()).toBe(0);
    t.sessions.send(conv.id, "again");
    expect(t.calls.options).toHaveLength(2);
    expect(t.calls.options[1]!.resume).toBe("sess-1");
    t.sessions.shutdown();
  });

  test("an unchanged selection keeps the query", async () => {
    const t = setup(() => fullTurn(0));
    const conv = t.sessions.createConversation({});
    t.sessions.send(conv.id, "x");
    await until(() => t.bus.kinds().includes("turn_result"));
    t.sessions.patchConversation(conv.id, { mcpServers: null, connectors: null });
    expect(t.sessions.liveCount()).toBe(1);
    t.sessions.shutdown();
  });

  test("refuses while a turn runs", () => {
    const t = setup(() => "hang");
    server(t, "s1");
    const conv = t.sessions.createConversation({});
    t.sessions.send(conv.id, "x");
    expect(() => t.sessions.patchConversation(conv.id, { mcpServers: ["s1"] })).toThrow("Stop the current turn first.");
    expect(t.store.getConversation(conv.id)!.mcpServers).toBeNull();
    t.sessions.shutdown();
  });

  test("refuses unknown servers, and bot threads and runs, and leaves other fields alone", () => {
    const t = setup(() => fullTurn(0));
    server(t, "s1");
    const conv = t.sessions.createConversation({});
    expect(() => t.sessions.patchConversation(conv.id, { mcpServers: ["nope"], title: "Nope" })).toThrow(/doesn't exist/);
    expect(t.store.getConversation(conv.id)!.title).toBe("New chat");
    const thread = t.sessions.createConversation({ kind: "bot", botId: "b1", title: "Bot" });
    const run = t.sessions.createConversation({ kind: "run", botId: "b1", title: "Run" });
    for (const c of [thread, run]) {
      expect(() => t.sessions.patchConversation(c.id, { mcpServers: ["s1"] })).toThrow(/bot's tools/);
      expect(() => t.sessions.patchConversation(c.id, { connectors: [] })).toThrow(UserError);
    }
    // A no-op patch on a bot thread still works.
    expect(t.sessions.patchConversation(thread.id, { mcpServers: null, title: "Renamed" }).title).toBe("Renamed");
  });

  test("saves image blocks of a tool result as uploads and references them in the event text", async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
    const t = setup(() => [
      init(),
      assistant([{ type: "tool_use", id: "tu1", name: "mcp__computer__computer", input: { action: "screenshot" } }]),
      toolResult("tu1", [
        { type: "text", text: "Done: left_click." },
        { type: "image", source: { type: "base64", media_type: "image/png", data: png.toString("base64") } },
      ]),
      assistant([{ type: "text", text: "ok" }]),
      result(0),
    ]);
    const conv = t.sessions.createConversation({});
    t.sessions.send(conv.id, "look");
    await until(() => t.bus.kinds().includes("turn_result"));
    const res = t.bus.events.map((e) => e.event).find((e) => e.kind === "tool_result") as Extract<UiEvent, { kind: "tool_result" }>;
    const m = /^Done: left_click\.\n\n!\[Image\]\(\/api\/uploads\/([\w-]+)\)$/.exec(res.content);
    expect(m).not.toBeNull();
    const upload = t.sessions.uploads.find(m![1]!)!;
    expect(upload).toMatchObject({ kind: "image", mime: "image/png", conversationId: conv.id });
    expect(Array.from(readFileSync(upload.path))).toEqual(Array.from(png));
  });

  test("loads the computer MCP server only when the computer is enabled", async () => {
    const { ComputerManager } = await import("../computer/manager.ts");
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "cb-cmp-")));
    writeFileSync(join(dir, "disk.qcow2"), "");
    for (const [enabled, expectLoaded] of [[true, true], [false, false]] as const) {
      const t = setup(() => fullTurn(0), { COMPUTER_DIR: dir, ...(enabled ? { COMPUTER_ENABLED: "1" } : {}) });
      t.sessions.computer = new ComputerManager({ cfg: t.cfg.computer });
      const conv = t.sessions.createConversation({});
      t.sessions.send(conv.id, "x");
      await until(() => t.bus.kinds().includes("turn_result"));
      const o = t.calls.options[0]!;
      expect(Object.keys(o.mcpServers ?? {}).includes("computer")).toBe(expectLoaded);
      expect(o.allowedTools?.includes("mcp__computer__status")).toBe(expectLoaded);
      expect(o.allowedTools).not.toContain("mcp__computer__shell");
      expect(o.allowedTools).not.toContain("mcp__computer__computer");
      expect(o.allowedTools).not.toContain("mcp__computer__power");
      expect(JSON.stringify(o.systemPrompt).includes("mcp__computer__power")).toBe(expectLoaded);
    }
  });
});
