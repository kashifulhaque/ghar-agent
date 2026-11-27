import { copyFileSync, existsSync, mkdirSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Config } from "../config.ts";
import type { Store } from "../db/store.ts";
import type { Account, AccountState, QuotaWindow } from "../shared/protocol.ts";

export const ACCOUNTS: readonly Account[] = ["personal", "work"];
const LABELS: Record<Account, string> = { personal: "Personal", work: "Work" };

// The first four variables would override the subscription login. The rest are server secrets that
// only in-process code uses. None of them reach Claude Code or the agent's Bash.
const STRIPPED_ENV = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CLAUDE_CONFIG_DIR",
  "EXA_API_KEY",
];

// Server secrets by name pattern: OAuth client secrets, VAPID keys, and any other key or token.
const SECRET_ENV = /(^|_)(SECRET|PRIVATE_KEY|API_KEY|TOKEN)(_|$)|^(GOOGLE|GITHUB)_OAUTH_|^VAPID_/;

type Env = Record<string, string | undefined>;

export function configDirFor(account: Account, cfg: Pick<Config, "personalConfigDir" | "workConfigDir">): string {
  return account === "personal" ? cfg.personalConfigDir : cfg.workConfigDir;
}

/** Builds the environment for one account. Only the personal account sets CLAUDE_CONFIG_DIR. */
export function buildEnv(
  account: Account,
  cfg: Pick<Config, "personalConfigDir">,
  base: Env = process.env,
): Env {
  const env: Env = { ...base };
  for (const key of STRIPPED_ENV) delete env[key];
  for (const key of Object.keys(env)) if (SECRET_ENV.test(key)) delete env[key];
  if (account === "personal") env.CLAUDE_CONFIG_DIR = cfg.personalConfigDir;
  return env;
}

/** Claude Code names a project folder after the real working directory, with every non-alphanumeric character as "-". */
export function encodeCwd(cwd: string): string {
  let real = cwd;
  try {
    real = realpathSync(cwd);
  } catch {
    // The folder doesn't exist, so encode the path as given.
  }
  return real.replace(/[^a-zA-Z0-9]/g, "-");
}

export function transcriptPath(configDir: string, cwd: string, sessionId: string): string {
  return join(configDir, "projects", encodeCwd(cwd), `${sessionId}.jsonl`);
}

/**
 * Copies a session transcript between accounts, between working folders, or both. Claude Code keeps a
 * transcript in a project folder named after the working folder, so a session resumes only where its
 * transcript is. The folders default to the workspace. Returns false when the source doesn't exist.
 */
export function copyTranscript(
  cfg: Pick<Config, "personalConfigDir" | "workConfigDir" | "workspaceDir">,
  from: Account,
  to: Account,
  sessionId: string,
  fromCwd: string = cfg.workspaceDir,
  toCwd: string = fromCwd,
): boolean {
  const source = transcriptPath(configDirFor(from, cfg), fromCwd, sessionId);
  const target = transcriptPath(configDirFor(to, cfg), toCwd, sessionId);
  if (!existsSync(source)) return false;
  if (source === target) return true;
  mkdirSync(dirname(target), { recursive: true });
  copyFileSync(source, target);
  return true;
}

/**
 * Deletes a session's transcript (and its subagent folder) from every project folder of both accounts.
 * Searching by session ID covers copies left by account or folder switches, and the /home and /var/home
 * spellings of one folder. Missing files are fine. Returns the number of files and folders removed.
 */
export function deleteTranscripts(
  cfg: Pick<Config, "personalConfigDir" | "workConfigDir">,
  sessionId: string,
): number {
  // A session ID is a UUID. Refuse anything that could leave the projects folder.
  if (!/^[A-Za-z0-9-]{1,100}$/.test(sessionId)) return 0;
  let removed = 0;
  for (const account of ACCOUNTS) {
    const projects = join(configDirFor(account, cfg), "projects");
    let folders: string[];
    try {
      folders = readdirSync(projects);
    } catch {
      continue; // The account has no projects folder.
    }
    for (const folder of folders) {
      for (const name of [`${sessionId}.jsonl`, sessionId]) {
        const target = join(projects, folder, name);
        if (!existsSync(target)) continue;
        try {
          rmSync(target, { recursive: true, force: true });
          removed += 1;
        } catch {
          // Leave it; the next delete or a manual clean-up can remove it.
        }
      }
    }
  }
  return removed;
}

export function isLoggedIn(account: Account, cfg: Pick<Config, "personalConfigDir" | "workConfigDir">): boolean {
  return existsSync(join(configDirFor(account, cfg), ".credentials.json"));
}

// ---- Quota ----

export interface QuotaUpdate {
  status: AccountState["status"];
  rateLimitType?: string;
  resetsAt?: number;
  utilization?: number;
  windows: Record<string, QuotaWindow>;
}

const STATUSES = new Set(["allowed", "allowed_warning", "rejected"]);

function asStatus(value: unknown): QuotaWindow["status"] | undefined {
  return typeof value === "string" && STATUSES.has(value) ? (value as QuotaWindow["status"]) : undefined;
}

function asFraction(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  // The CLI reports 0..1. Treat larger values as percentages.
  return value > 1 ? value / 100 : Math.max(0, value);
}

function asSeconds(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/**
 * Reads a rate_limit_event's rate_limit_info. The unifiedWindows field is not in the SDK types,
 * so every field is checked before use.
 */
export function parseRateLimitInfo(info: unknown): QuotaUpdate | null {
  if (typeof info !== "object" || info === null) return null;
  const i = info as Record<string, unknown>;
  const status = asStatus(i.status);
  if (!status) return null;

  const windows: Record<string, QuotaWindow> = {};
  if (typeof i.unifiedWindows === "object" && i.unifiedWindows !== null) {
    for (const [key, raw] of Object.entries(i.unifiedWindows as Record<string, unknown>)) {
      if (typeof raw !== "object" || raw === null) continue;
      const w = raw as Record<string, unknown>;
      windows[key] = {
        utilization: asFraction(w.utilization) ?? 0,
        resetsAt: asSeconds(w.resetsAt),
        status: asStatus(w.status) ?? "allowed",
      };
    }
  }

  const rateLimitType = typeof i.rateLimitType === "string" ? i.rateLimitType : undefined;
  const resetsAt = asSeconds(i.resetsAt);
  const utilization = asFraction(i.utilization);
  // Fall back to the top-level fields when the window map is missing.
  if (Object.keys(windows).length === 0 && rateLimitType) {
    windows[rateLimitType] = { utilization: utilization ?? 0, resetsAt, status };
  }
  return { status, rateLimitType, resetsAt, utilization, windows };
}

/** Cost of one turn. The SDK reports a cumulative total, so subtract the previous total. */
export function turnCost(previousTotal: number, total: number): number {
  if (!Number.isFinite(total)) return 0;
  // A total below the previous one means the SDK reset its counter (for example after /clear).
  return total >= previousTotal ? total - previousTotal : total;
}

/** Holds quota, plan, and credential state for both accounts, backed by the accounts table. */
export class AccountManager {
  constructor(
    private store: Store,
    private cfg: Pick<Config, "personalConfigDir" | "workConfigDir">,
    private onChange: (accounts: AccountState[]) => void = () => {},
    private now: () => number = Date.now,
  ) {}

  list(): AccountState[] {
    return ACCOUNTS.map((a) => this.state(a));
  }

  state(account: Account): AccountState {
    const r = this.store.getAccountRecord(account);
    let status: AccountState["status"] = r?.quotaStatus ?? "unknown";
    // A rejected account is usable again once its window has reset.
    if (status === "rejected" && r?.resetsAt && r.resetsAt * 1000 <= this.now()) status = "unknown";
    return {
      account,
      label: LABELS[account],
      plan: r?.plan,
      status,
      rateLimitType: r?.rateLimitType,
      resetsAt: r?.resetsAt,
      windows: r?.windows ?? {},
      credentialExpiresAt: r?.credentialExpiresAt,
      updatedAt: r?.updatedAt,
    };
  }

  loggedIn(account: Account): boolean {
    return isLoggedIn(account, this.cfg);
  }

  applyRateLimit(account: Account, info: unknown): QuotaUpdate | null {
    const update = parseRateLimitInfo(info);
    if (!update) return null;
    this.save(account, (r) => ({
      ...r,
      quotaStatus: update.status,
      rateLimitType: update.rateLimitType,
      resetsAt: update.resetsAt,
      utilization: update.utilization,
      windows: Object.keys(update.windows).length > 0 ? { ...r.windows, ...update.windows } : r.windows,
    }));
    return update;
  }

  /**
   * Merges windows from a usage refresh. The refresh reports no status of its own, so a window that is
   * not full keeps an earlier "allowed_warning" while the same window runs, and otherwise reads "allowed".
   * A refresh also settles the account's status: "rejected" when a main window is full, else "allowed"
   * (or "allowed_warning" when a main window carries that warning).
   */
  applyUsage(account: Account, fresh: Record<string, QuotaWindow>): void {
    this.save(account, (r) => {
      const windows = { ...r.windows };
      for (const [key, w] of Object.entries(fresh)) {
        const before = r.windows[key];
        const sameWindow = before?.resetsAt !== undefined && before.resetsAt === w.resetsAt;
        const warn = w.status === "allowed" && before?.status === "allowed_warning" && sameWindow;
        windows[key] = warn ? { ...w, status: "allowed_warning" } : w;
      }
      const main = ["five_hour", "seven_day"].map((k) => windows[k]).filter((w): w is QuotaWindow => !!w);
      const full = main.filter((w) => w.status === "rejected");
      const warning = main.some((w) => w.status === "allowed_warning");
      const quotaStatus = full.length ? "rejected" : warning ? "allowed_warning" : "allowed";
      const resets = full.map((w) => w.resetsAt).filter((t): t is number => t !== undefined);
      return {
        ...r,
        quotaStatus,
        resetsAt: full.length && resets.length ? Math.max(...resets) : r.resetsAt,
        windows,
      };
    });
  }

  markRejected(account: Account, resetsAt?: number): void {
    this.save(account, (r) => ({ ...r, quotaStatus: "rejected", resetsAt: resetsAt ?? r.resetsAt }));
  }

  setCredentialExpiry(account: Account, iso: string): void {
    if (this.store.getAccountRecord(account)?.credentialExpiresAt === iso) return;
    this.save(account, (r) => ({ ...r, credentialExpiresAt: iso }));
  }

  setPlan(account: Account, plan: string): void {
    if (this.store.getAccountRecord(account)?.plan === plan) return;
    this.save(account, (r) => ({ ...r, plan }));
  }

  private save(account: Account, change: (r: NonNullable<ReturnType<Store["getAccountRecord"]>>) => any): void {
    const current = this.store.getAccountRecord(account) ?? {
      name: account,
      quotaStatus: "unknown" as const,
      windows: {},
    };
    this.store.saveAccountRecord({ ...change(current), name: account, updatedAt: new Date(this.now()).toISOString() });
    this.onChange(this.list());
  }
}
