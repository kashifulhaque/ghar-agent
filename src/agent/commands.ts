import type { SlashCommand } from "@anthropic-ai/claude-agent-sdk";
import type { CommandOption } from "../shared/protocol.ts";

export const APP_COMMANDS: CommandOption[] = [
  { name: "new", description: "Start a new chat", source: "app" },
  { name: "clear", description: "Start a new chat", source: "app" },
  { name: "model", description: "Switch the model", argumentHint: "<sonnet|opus|haiku|fable>", source: "app" },
  { name: "effort", description: "Set the effort level", argumentHint: "<low|medium|high|xhigh|max|default>", source: "app" },
  { name: "thinking", description: "Show or hide thinking summaries", argumentHint: "<show|hide>", source: "app" },
  { name: "account", description: "Switch the Claude account", argumentHint: "<personal|work>", source: "app" },
];

// Commands that need a terminal or a local login, so they make no sense in a headless session.
const SKIPPED = new Set([
  "login", "logout", "exit", "quit", "config", "theme", "vim", "terminal-setup", "ide", "doctor",
]);

/** Converts the SDK's command list to options, dropping terminal-only commands and name clashes. */
export function toClaudeCommands(commands: SlashCommand[]): CommandOption[] {
  const taken = new Set(APP_COMMANDS.map((c) => c.name));
  const out: CommandOption[] = [];
  for (const c of commands) {
    if (SKIPPED.has(c.name) || taken.has(c.name)) continue;
    taken.add(c.name);
    out.push({
      name: c.name,
      description: c.description,
      argumentHint: c.argumentHint ? c.argumentHint : undefined,
      source: "claude",
    });
  }
  return out;
}
