import { query as sdkQuery } from "@anthropic-ai/claude-agent-sdk";
import type { Query } from "@anthropic-ai/claude-agent-sdk";
import type { Config } from "../config.ts";
import { log, logError } from "../log.ts";
import type { Account, AccountState, QuotaWindow } from "../shared/protocol.ts";
import { ACCOUNTS, type AccountManager, buildEnv } from "./accounts.ts";
import { InputQueue, type QueryFn } from "./session.ts";

export const REFRESH_TIMEOUT_MS = 20_000;
export const REFRESH_MIN_INTERVAL_MS = 120_000;

/** The windows the app keeps, keyed as in `rate_limit_event`. The other windows in the answer are ignored. */
const WINDOW_KEYS = ["five_hour", "seven_day", "seven_day_opus", "seven_day_sonnet"] as const;

/** The part of the SDK's usage answer that this module reads. */
interface UsageAnswer {
  rate_limits_available?: boolean;
  rate_limits?: Record<string, { utilization?: number | null; resets_at?: string | null } | null | undefined> | null;
}

/** The usage call is experimental, so a fake in tests and the real Query both fit this shape. */
type UsageQuery = Pick<Query, "close"> & {
  usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET?: (opts?: { skipBehaviors?: boolean }) => Promise<unknown>;
};

/**
 * Converts the SDK's usage answer to quota windows. The SDK reports utilization as a percentage from 0
 * to 100 and the reset time as ISO 8601. The app stores a fraction from 0 to 1 and Unix seconds.
 * Returns null when the answer has no usable window.
 *
 * The answer has no status, so a window is "rejected" at 100% or more and "allowed" below that.
 * `applyUsage` in `AccountManager` keeps an earlier "allowed_warning" while the same window runs.
 */
export function parseUsage(raw: unknown): Record<string, QuotaWindow> | null {
  if (typeof raw !== "object" || raw === null) return null;
  const answer = raw as UsageAnswer;
  if (answer.rate_limits_available === false || !answer.rate_limits) return null;
  const windows: Record<string, QuotaWindow> = {};
  for (const key of WINDOW_KEYS) {
    const w = answer.rate_limits[key];
    if (!w || typeof w.utilization !== "number" || !Number.isFinite(w.utilization)) continue;
    const utilization = Math.min(1, Math.max(0, w.utilization / 100));
    const ms = typeof w.resets_at === "string" ? Date.parse(w.resets_at) : NaN;
    windows[key] = {
      utilization,
      resetsAt: Number.isNaN(ms) ? undefined : Math.floor(ms / 1000),
      status: utilization >= 1 ? "rejected" : "allowed",
    };
  }
  return Object.keys(windows).length > 0 ? windows : null;
}

export interface UsageRefresherDeps {
  cfg: Pick<Config, "personalConfigDir" | "workConfigDir" | "workspaceDir">;
  accounts: AccountManager;
  /** An idle live query for the account, or null. The session manager provides it. */
  idleQuery: (account: Account) => Query | null;
  queryFn?: QueryFn;
  timeoutMs?: number;
  minIntervalMs?: number;
  now?: () => number;
}

/**
 * Reads the 5-hour and weekly plan usage of an account without a turn, so the meters are current before
 * anyone opens a chat.
 *
 * It sends nothing to the model. It uses an idle live query when one exists. Otherwise it starts a Claude
 * Code process with a prompt stream that never yields a message, asks for the usage over the control
 * channel (the claude.ai usage endpoint, not a model call), and closes the process.
 */
export class UsageRefresher {
  private inFlight = new Map<Account, Promise<AccountState>>();
  private lastAttempt = new Map<Account, number>();
  private warned = new Set<string>();
  private queryFn: QueryFn;
  private timeoutMs: number;
  private minIntervalMs: number;
  private now: () => number;

  constructor(private deps: UsageRefresherDeps) {
    this.queryFn = deps.queryFn ?? (sdkQuery as QueryFn);
    this.timeoutMs = deps.timeoutMs ?? REFRESH_TIMEOUT_MS;
    this.minIntervalMs = deps.minIntervalMs ?? REFRESH_MIN_INTERVAL_MS;
    this.now = deps.now ?? Date.now;
  }

  /**
   * Refreshes one account. Returns the stored state, which stays unchanged when the call is throttled
   * (less than two minutes since the last attempt) or fails. Calls made during a refresh share its result.
   */
  refresh(account: Account): Promise<AccountState> {
    const running = this.inFlight.get(account);
    if (running) return running;
    const last = this.lastAttempt.get(account);
    if (last !== undefined && this.now() - last < this.minIntervalMs) {
      return Promise.resolve(this.deps.accounts.state(account));
    }
    this.lastAttempt.set(account, this.now());
    const run = this.run(account).finally(() => this.inFlight.delete(account));
    this.inFlight.set(account, run);
    return run;
  }

  /** Refreshes every logged-in account in parallel and returns both accounts' state. */
  async refreshAll(): Promise<AccountState[]> {
    const todo = ACCOUNTS.filter((a) => this.deps.accounts.loggedIn(a));
    await Promise.all(todo.map((a) => this.refresh(a)));
    return this.deps.accounts.list();
  }

  private async run(account: Account): Promise<AccountState> {
    let borrowed = true;
    let q: UsageQuery | null = null;
    let input: InputQueue | null = null;
    try {
      q = this.deps.idleQuery(account);
      if (!q) {
        borrowed = false;
        input = new InputQueue();
        q = this.queryFn({
          prompt: input,
          options: {
            env: buildEnv(account, this.deps.cfg),
            cwd: this.deps.cfg.workspaceDir,
            // No project settings, hooks, tools, or connectors: the process only answers the usage call.
            settingSources: [],
            settings: { disableClaudeAiConnectors: true },
            tools: [],
            persistSession: false,
          },
        }) as UsageQuery;
      }
      const call = q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET;
      if (typeof call !== "function") {
        this.warnOnce(account, "The Agent SDK has no usage call, so the usage meters update only during turns.");
        return this.deps.accounts.state(account);
      }
      const raw = await this.withTimeout(call.call(q, { skipBehaviors: true }));
      const windows = parseUsage(raw);
      if (!windows) {
        this.warnOnce(account, "The usage call returned no plan limits, so the stored usage stays as it is.");
        return this.deps.accounts.state(account);
      }
      this.deps.accounts.applyUsage(account, windows);
    } catch (err) {
      this.warnOnce(account, `The usage refresh failed: ${(err as Error).message}`);
    } finally {
      if (!borrowed) {
        input?.close();
        try {
          q?.close();
        } catch (err) {
          logError("Closing the usage query failed", err);
        }
      }
    }
    return this.deps.accounts.state(account);
  }

  private withTimeout<T>(p: Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`no answer within ${Math.round(this.timeoutMs / 1000)} s`)), this.timeoutMs);
      timer.unref?.();
    });
    return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
  }

  /** Logs each distinct problem once per account, so a broken call doesn't fill the log. */
  private warnOnce(account: Account, message: string): void {
    const key = `${account}:${message}`;
    if (this.warned.has(key)) return;
    this.warned.add(key);
    log(message, { account });
  }
}
