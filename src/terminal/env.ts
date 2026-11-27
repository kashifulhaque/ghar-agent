type Env = Record<string, string | undefined>;

// Variables that carry the server's secrets or settings. A shell opened from the browser must not inherit them.
const SECRET_PATTERN = /OAUTH|SECRET|TOKEN|VAPID|API_KEY|PASSWORD|PASSPHRASE/i;
const SERVER_VARS = new Set([
  "CLAUDE_CONFIG_DIR",
  "DEV_NO_AUTH",
  "DATA_DIR",
  "WORKSPACE_DIR",
  "PERSONAL_CONFIG_DIR",
  "WORK_CONFIG_DIR",
  "PUBLIC_ORIGIN",
  "RP_ID",
  "RP_NAME",
  "DEFAULT_ACCOUNT",
  "DEFAULT_MODEL",
  // The server's own port and bind address would leak into dev servers started from the shell.
  "PORT",
  "HOST",
  // Set by systemd for the service, not for the owner's shell.
  "INVOCATION_ID",
  "JOURNAL_STREAM",
  "NOTIFY_SOCKET",
  "MANAGERPID",
]);

/** True when the server's own process uses the variable, so the shell must not receive it. */
export function isServerVar(name: string): boolean {
  return (
    SECRET_PATTERN.test(name) ||
    SERVER_VARS.has(name) ||
    name.startsWith("ANTHROPIC_") ||
    name.startsWith("CLAUDE_CODE_") ||
    name.startsWith("TERMINAL_") ||
    name.startsWith("BOT_") ||
    name.startsWith("MCP_")
  );
}

/** Builds the environment for a login shell from the server's environment. */
export function buildShellEnv(base: Env = process.env, platform: string = process.platform): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(base)) {
    if (value !== undefined && !isServerVar(key)) env[key] = value;
  }
  env.TERM = "xterm-256color";
  env.COLORTERM = "truecolor";
  // A service often has no locale. Without a UTF-8 one, the shell mangles non-ASCII input.
  if (!env.LANG) env.LANG = platform === "darwin" ? "en_US.UTF-8" : "C.UTF-8";
  return env;
}
