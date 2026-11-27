/**
 * Approval rules for the `computer` MCP server. They live apart from the tools so the permission
 * broker can use them without importing the SDK.
 *
 * No `computer` tool is in `allowedTools` except `status`, so every call reaches `canUseTool` in
 * every mode but bypass. `computerAutoAllow` lets the harmless calls through there. Other calls
 * follow the mode: they ask in default mode, and bypass allows them.
 */

export const COMPUTER_SERVER_NAME = "computer";
export const COMPUTER_PREFIX = `mcp__${COMPUTER_SERVER_NAME}__`;

/**
 * True for a call that needs no approval of its own: `status`, the `screenshot` action, and
 * `power` with `on: true`, whose handler asks the user itself (in every mode, so bypass doesn't
 * skip it). Without this, power on would ask twice.
 */
export function computerAutoAllow(tool: string, input: Record<string, unknown>): boolean {
  if (!tool.startsWith(COMPUTER_PREFIX)) return false;
  const name = tool.slice(COMPUTER_PREFIX.length);
  if (name === "status") return true;
  if (name === "computer") return input.action === "screenshot";
  if (name === "power") return input.on === true;
  return false;
}

const clip = (s: string, n = 120) => (s.length > n ? `${s.slice(0, n)}...` : s);

/** The approval card's title for a computer tool, or null for any other tool. */
export function computerTitle(tool: string, input: Record<string, unknown>): string | null {
  if (!tool.startsWith(COMPUTER_PREFIX)) return null;
  const name = tool.slice(COMPUTER_PREFIX.length);
  if (name === "power") return input.on === true ? "Turn the computer on" : "Turn the computer off and save its state";
  if (name === "shell") return `Computer shell: ${String(input.command ?? "")}`;
  if (name === "computer") {
    const action = String(input.action ?? "");
    const c = input.coordinate;
    const at = Array.isArray(c) && c.length === 2 ? ` at (${c[0]}, ${c[1]})` : "";
    const text = typeof input.text === "string" ? ` "${clip(input.text)}"` : "";
    return `Computer: ${action}${at}${text}`;
  }
  return null;
}
