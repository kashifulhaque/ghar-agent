// Milestone 0 spike runner. Runs one turn on a chosen account and logs what
// the Claude bot needs to know: account info, models, rate-limit events, and
// the result message.
//
// Usage: bun run.ts <personal|work> "<prompt>" [--resume <sessionId>] [--model <m>]
import { query, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";

const [account, prompt, ...rest] = process.argv.slice(2);
const flag = (name: string) => {
  const i = rest.indexOf(name);
  return i >= 0 ? rest[i + 1] : undefined;
};
const resume = flag("--resume");
const model = flag("--model") ?? "sonnet";
const tools = flag("--tools")?.split(",") ?? ["Read", "Glob", "Grep"];

if (account !== "personal" && account !== "work") {
  throw new Error("Account must be personal or work.");
}
if (!prompt) throw new Error("Pass a prompt.");

const base: Record<string, string | undefined> = { ...process.env };
delete base.ANTHROPIC_API_KEY;
delete base.ANTHROPIC_AUTH_TOKEN;
delete base.CLAUDE_CODE_OAUTH_TOKEN;
delete base.CLAUDE_CONFIG_DIR;
const env =
  account === "personal"
    ? { ...base, CLAUDE_CONFIG_DIR: `${process.env.HOME}/.claude-personal` }
    : base;

let finish!: () => void;
const done = new Promise<void>((r) => (finish = r));
async function* input(): AsyncGenerator<SDKUserMessage> {
  yield {
    type: "user",
    message: { role: "user", content: prompt as string },
    parent_tool_use_id: null,
  };
  await done; // keep input open until the result arrives
}

const log = (label: string, value: unknown) =>
  console.log(`${label} ${JSON.stringify(value)}`);

const q = query({
  prompt: input(),
  options: {
    env,
    model,
    resume,
    cwd: `${process.env.HOME}/claude-bot-spike/workspace`,
    settingSources: ["project"],
    allowedTools: tools,
    permissionMode: "default",
    canUseTool: async (name) => ({
      behavior: "deny",
      message: `Spike denies ${name}.`,
    }),
  },
});

const started = Date.now();
for await (const m of q) {
  if (m.type === "system" && m.subtype === "init") {
    log("INIT", {
      session_id: m.session_id,
      model: m.model,
      apiKeySource: m.apiKeySource,
      version: m.claude_code_version,
    });
    log("ACCOUNT", await q.accountInfo());
    const models = await q.supportedModels();
    log("MODELS", models.map((x) => ({ value: x.value, resolved: x.resolvedModel })));
  } else if (m.type === "rate_limit_event") {
    log("RATE_LIMIT", m);
  } else if (m.type === "assistant") {
    if (m.error) log("ASSISTANT_ERROR", m.error);
    for (const b of m.message.content) {
      if (b.type === "text") log("TEXT", b.text.slice(0, 300));
      if (b.type === "tool_use") log("TOOL", { name: b.name, input: b.input });
    }
  } else if (m.type === "system") {
    log(`SYSTEM:${m.subtype}`, m);
  } else if (m.type === "result") {
    log("RESULT", {
      subtype: m.subtype,
      is_error: m.is_error,
      session_id: m.session_id,
      num_turns: m.num_turns,
      total_cost_usd: m.total_cost_usd,
      api_error_status: (m as any).api_error_status,
      terminal_reason: (m as any).terminal_reason,
      credential_expires_at: (m as any).credential_expires_at,
      models: Object.keys(m.modelUsage ?? {}),
      seconds: (Date.now() - started) / 1000,
    });
    finish();
    q.close();
  }
}
