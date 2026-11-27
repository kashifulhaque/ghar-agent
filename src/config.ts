import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { generateVAPIDKeys } from "web-push";
import type { Account } from "./shared/protocol.ts";

export interface VapidConfig {
  publicKey: string;
  privateKey: string;
  subject: string;
}

/** An OAuth client ID and secret for one provider. */
export interface OAuthClientConfig {
  clientId: string;
  clientSecret: string;
}

export interface Config {
  host: string;
  port: number;
  publicOrigin: string;
  rpId: string;
  rpName: string;
  /** The folder that holds the server code. The agent cannot edit it. */
  repoDir: string;
  /** The real path of the home folder, used by @ mention search. */
  homeDir: string;
  dataDir: string;
  workspaceDir: string;
  personalConfigDir: string;
  workConfigDir: string;
  defaultModel: string;
  defaultAccount: Account;
  maxLiveQueries: number;
  idleCloseMs: number;
  approvalTimeoutMs: number;
  sessionDays: number;
  devNoAuth: boolean;
  /** True when the public origin uses HTTPS, which the session cookie needs. */
  secureCookies: boolean;
  cookieName: string;
  vapid: VapidConfig;
  version: string;
  /** IANA time zone for routine schedules, for example "Asia/Kolkata". */
  timeZone: string;
  /** How often the scheduler looks for due routines. */
  schedulerTickMs: number;
  /** OAuth clients from the environment. Each is null unless both the ID and the secret are set. */
  oauth: { google: OAuthClientConfig | null; github: OAuthClientConfig | null };
  /** The web terminal. TERMINAL_ENABLED=0 turns it off. */
  terminal: { enabled: boolean; maxSessions: number; idleMs: number };
  /** Exa web search. Null when EXA_API_KEY is unset or EXA_ENABLED=0. */
  exa: { apiKey: string } | null;
  /** The on-demand desktop VM. Opt-in with COMPUTER_ENABLED=1; see docs/COMPUTER.md. */
  computer: ComputerConfig;
}

export interface ComputerConfig {
  /** The flag. The feature is also off while `disk.qcow2` is missing. */
  enabled: boolean;
  dir: string;
  unit: string;
  memoryMiB: number;
  cpus: number;
  /** User units to stop while the computer is on. */
  suspendUnits: string[];
  /** Minutes without activity before auto-off. 0 turns it off. */
  idleMinutes: number;
}

type Env = Record<string, string | undefined>;

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const repoRoot = resolve(import.meta.dir, "..");

export function isLoopbackHost(host: string): boolean {
  return LOOPBACK_HOSTS.has(host);
}

function intFrom(env: Env, key: string, fallback: number): number {
  const raw = env[key];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`${key} must be a positive number, but it is "${raw}".`);
  }
  return value;
}

/** COMPUTER_IDLE_MINUTES: a non-negative number; 0 turns auto-off off. */
function idleMinutesFrom(env: Env): number {
  const raw = env.COMPUTER_IDLE_MINUTES;
  if (raw === undefined || raw === "") return 60;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`COMPUTER_IDLE_MINUTES must be zero or a positive number, but it is "${raw}".`);
  }
  return value;
}

/** Resolves symlinks when the path exists, so the SDK and the server agree on it. */
function realIfExists(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

function ensureDir(path: string, mode?: number): string {
  mkdirSync(path, { recursive: true, ...(mode !== undefined && { mode }) });
  if (mode !== undefined) chmodSync(path, mode);
  return realpathSync(path);
}

function readVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"));
    return typeof pkg.version === "string" ? pkg.version : "0.1.0";
  } catch {
    return "0.1.0";
  }
}

function loadVapid(env: Env, dataDir: string, origin: string, rpId: string): VapidConfig {
  const subject =
    env.VAPID_SUBJECT ?? (origin.startsWith("https://") ? origin : `mailto:admin@${rpId}`);
  if (env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY) {
    return { publicKey: env.VAPID_PUBLIC_KEY, privateKey: env.VAPID_PRIVATE_KEY, subject };
  }
  const file = join(dataDir, "vapid.json");
  if (existsSync(file)) {
    const saved = JSON.parse(readFileSync(file, "utf8"));
    return { publicKey: saved.publicKey, privateKey: saved.privateKey, subject };
  }
  const keys = generateVAPIDKeys();
  writeFileSync(file, JSON.stringify(keys), { mode: 0o600 });
  chmodSync(file, 0o600);
  return { ...keys, subject };
}

function oauthFrom(env: Env, prefix: string): OAuthClientConfig | null {
  const clientId = (env[`${prefix}_OAUTH_CLIENT_ID`] ?? env[`${prefix}_CLIENT_ID`])?.trim();
  const clientSecret = (env[`${prefix}_OAUTH_CLIENT_SECRET`] ?? env[`${prefix}_CLIENT_SECRET`])?.trim();
  return clientId && clientSecret ? { clientId, clientSecret } : null;
}

/** Builds the configuration from environment variables and creates the data and workspace folders. */
export function loadConfig(env: Env = process.env): Config {
  const host = env.HOST ?? "127.0.0.1";
  const publicOrigin = (env.PUBLIC_ORIGIN ?? "https://bot.ifkash.dev").replace(/\/+$/, "");
  const devNoAuth = env.DEV_NO_AUTH === "1";

  if (devNoAuth) {
    let originHost = "";
    try {
      originHost = new URL(publicOrigin).hostname;
    } catch {
      // An unparsable origin fails the check below.
    }
    const localOrigin = publicOrigin.startsWith("http://") && (originHost === "localhost" || originHost === "127.0.0.1");
    if (env.NODE_ENV === "production") {
      throw new Error("DEV_NO_AUTH=1 is not allowed when NODE_ENV=production. Unset DEV_NO_AUTH.");
    }
    if (!isLoopbackHost(host) || !localOrigin) {
      throw new Error(
        "DEV_NO_AUTH=1 is allowed only when HOST is a loopback address and PUBLIC_ORIGIN " +
          "is http://localhost or http://127.0.0.1. Unset DEV_NO_AUTH or fix HOST and PUBLIC_ORIGIN.",
      );
    }
  }

  const rpId = env.RP_ID ?? "bot.ifkash.dev";
  const home = env.HOME ?? homedir();
  const dataDir = ensureDir(env.DATA_DIR ?? join(repoRoot, "data"), 0o700);
  const workspaceDir = ensureDir(env.WORKSPACE_DIR ?? join(repoRoot, "workspace"));
  const defaultAccount = (env.DEFAULT_ACCOUNT ?? "personal") as Account;
  if (defaultAccount !== "personal" && defaultAccount !== "work") {
    throw new Error(`DEFAULT_ACCOUNT must be "personal" or "work", but it is "${defaultAccount}".`);
  }
  const secureCookies = publicOrigin.startsWith("https://");

  return {
    host,
    port: intFrom(env, "PORT", 8787),
    publicOrigin,
    rpId,
    rpName: env.RP_NAME ?? "Claude bot",
    repoDir: repoRoot,
    homeDir: realIfExists(home),
    dataDir,
    workspaceDir,
    personalConfigDir: realIfExists(env.PERSONAL_CONFIG_DIR ?? join(home, ".claude-personal")),
    workConfigDir: realIfExists(env.WORK_CONFIG_DIR ?? join(home, ".claude")),
    defaultModel: env.DEFAULT_MODEL ?? "sonnet",
    defaultAccount,
    maxLiveQueries: intFrom(env, "MAX_LIVE_QUERIES", 4),
    idleCloseMs: intFrom(env, "IDLE_CLOSE_MS", 15 * 60 * 1000),
    approvalTimeoutMs: intFrom(env, "APPROVAL_TIMEOUT_MS", 30 * 60 * 1000),
    sessionDays: intFrom(env, "SESSION_DAYS", 30),
    devNoAuth,
    secureCookies,
    cookieName: secureCookies ? "__Host-cb_session" : "cb_session",
    vapid: loadVapid(env, dataDir, publicOrigin, rpId),
    version: readVersion(),
    timeZone: env.BOT_TIME_ZONE || env.TZ || Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
    schedulerTickMs: intFrom(env, "SCHEDULER_TICK_MS", 20_000),
    oauth: { google: oauthFrom(env, "GOOGLE"), github: oauthFrom(env, "GITHUB") },
    terminal: {
      enabled: env.TERMINAL_ENABLED !== "0",
      maxSessions: Math.floor(intFrom(env, "TERMINAL_MAX_SESSIONS", 8)),
      idleMs: intFrom(env, "TERMINAL_IDLE_HOURS", 24) * 3600_000,
    },
    computer: {
      enabled: env.COMPUTER_ENABLED === "1",
      dir: env.COMPUTER_DIR?.trim() || join(home, ".local", "share", "claude-bot-computer"),
      unit: env.COMPUTER_UNIT?.trim() || "claude-computer.service",
      memoryMiB: Math.floor(intFrom(env, "COMPUTER_MEMORY_MIB", 5120)),
      cpus: Math.floor(intFrom(env, "COMPUTER_CPUS", 4)),
      suspendUnits: (env.COMPUTER_SUSPEND_UNITS ?? "llama-router.service,d1.service")
        .split(",")
        .map((u) => u.trim())
        .filter(Boolean),
      idleMinutes: idleMinutesFrom(env),
    },
    exa: env.EXA_ENABLED !== "0" && env.EXA_API_KEY?.trim() ? { apiKey: env.EXA_API_KEY.trim() } : null,
  };
}

