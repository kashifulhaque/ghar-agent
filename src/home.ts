import { statfsSync } from "node:fs";
import type { AccountManager } from "./agent/accounts.ts";
import type { Store } from "./db/store.ts";
import type { HomeActivity, HomeDay, HomeStats } from "./shared/protocol.ts";

const DAY_MS = 86_400_000;
const DAYS_SHOWN = 14;

export interface HomeDeps {
  store: Store;
  accounts: Pick<AccountManager, "list">;
  version: string;
  workspaceDir: string;
  timeZone: string;
  liveQueries: () => number;
  maxLiveQueries: number;
  /** Seconds since the server started. Defaults to the process uptime. */
  uptimeSeconds?: () => number;
  now?: () => Date;
}

const empty = (): HomeActivity => ({ turns: 0, costUsd: 0, inputTokens: 0, outputTokens: 0 });

/** Formats a moment as YYYY-MM-DD in a time zone. Falls back to UTC for an unknown zone. */
export function dayKey(at: Date, timeZone: string): string {
  try {
    return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(at);
  } catch {
    return at.toISOString().slice(0, 10);
  }
}

/** The last `count` day keys ending at `now`, oldest first. */
export function recentDayKeys(now: Date, timeZone: string, count: number): string[] {
  const keys: string[] = [];
  // Step back in whole days from the current moment. A DST change can shift a step by an hour,
  // so a day key repeats at worst; the set below drops repeats.
  for (let i = 0; keys.length < count && i < count + 3; i++) {
    const key = dayKey(new Date(now.getTime() - i * DAY_MS), timeZone);
    if (!keys.includes(key)) keys.push(key);
  }
  return keys.reverse();
}

interface UsageRow {
  created_at: string;
  cost_usd: number;
  input_tokens: number;
  output_tokens: number;
}

function activityFrom(rows: UsageRow[], keep: (key: string) => boolean, keyOf: (row: UsageRow) => string): HomeActivity {
  const total = empty();
  for (const r of rows) {
    if (!keep(keyOf(r))) continue;
    total.turns += 1;
    total.costUsd += r.cost_usd;
    total.inputTokens += r.input_tokens;
    total.outputTokens += r.output_tokens;
  }
  return total;
}

function diskUsage(path: string): { freeBytes: number; totalBytes: number } | null {
  try {
    const s = statfsSync(path);
    return { freeBytes: Number(s.bavail) * Number(s.bsize), totalBytes: Number(s.blocks) * Number(s.bsize) };
  } catch {
    return null;
  }
}

/** Collects everything the homepage shows. Reads only; it never changes state. */
export function homeStats(deps: HomeDeps): HomeStats {
  const { store, timeZone } = deps;
  const now = (deps.now ?? (() => new Date()))();
  const count = (sql: string, ...args: (string | number)[]): number =>
    (store.db.query(sql).get(...args) as { n: number }).n;

  // Activity. Day buckets use the server's time zone, so they're computed here rather than in SQL.
  const keys = recentDayKeys(now, timeZone, 30);
  const since = new Date(now.getTime() - 31 * DAY_MS).toISOString();
  const rows = store.db
    .query("SELECT created_at, cost_usd, input_tokens, output_tokens FROM usage WHERE created_at >= ? ORDER BY id")
    .all(since) as UsageRow[];
  const keyOf = (r: UsageRow) => dayKey(new Date(r.created_at), timeZone);
  const today = keys[keys.length - 1]!;
  const last7 = new Set(keys.slice(-7));
  const last30 = new Set(keys);
  const daily: HomeDay[] = keys.slice(-DAYS_SHOWN).map((date) => {
    const a = activityFrom(rows, (k) => k === date, keyOf);
    return { date, turns: a.turns, costUsd: a.costUsd };
  });

  // Bots and routines. Archived bots are gone from every list, so they don't count here either.
  const bots = store.listBots();
  const botName = new Map(bots.map((b) => [b.id, b.name]));
  const routines = store.listRoutines().filter((r) => botName.has(r.botId));
  const paused = new Set(bots.filter((b) => b.paused).map((b) => b.id));

  const upcomingRoutines = routines
    .filter((r) => r.enabled && r.nextRunAt && !paused.has(r.botId))
    .sort((a, b) => Date.parse(a.nextRunAt!) - Date.parse(b.nextRunAt!))
    .slice(0, 5)
    .map((r) => ({ routineId: r.id, routineName: r.name, botId: r.botId, botName: botName.get(r.botId)!, nextRunAt: r.nextRunAt! }));

  const recentChats = (
    store.db
      .query("SELECT id FROM conversations WHERE kind = 'chat' AND archived = 0 ORDER BY updated_at DESC LIMIT 5")
      .all() as { id: string }[]
  )
    .map((r) => store.getConversation(r.id))
    .filter((c) => c !== null)
    .map((c) => ({ id: c.id, title: c.title, state: c.state, account: c.account, pinned: c.pinned, updatedAt: c.updatedAt }));

  const recentReports = store.listReports(
    bots.map((b) => b.id),
    5,
  ).map((r) => ({
    id: r.id,
    botId: r.botId,
    botName: botName.get(r.botId) ?? "Bot",
    conversationId: r.conversationId,
    title: r.title,
    level: r.level,
    createdAt: r.createdAt,
  }));

  const mcp = store.listMcpServers();

  return {
    generatedAt: now.toISOString(),
    counts: {
      chats: {
        active: count("SELECT COUNT(*) AS n FROM conversations WHERE kind = 'chat' AND archived = 0"),
        archived: count("SELECT COUNT(*) AS n FROM conversations WHERE kind = 'chat' AND archived = 1"),
      },
      bots: { total: bots.length, paused: paused.size },
      routines: { enabled: routines.filter((r) => r.enabled).length, total: routines.length },
      connectors: store.listConnections().filter((c) => c.status === "connected").length,
      mcpServers: { total: mcp.length, working: mcp.filter((s) => s.enabled && s.status === "ok").length },
    },
    activity: {
      today: activityFrom(rows, (k) => k === today, keyOf),
      last7Days: activityFrom(rows, (k) => last7.has(k), keyOf),
      last30Days: activityFrom(rows, (k) => last30.has(k), keyOf),
      daily,
    },
    recentChats,
    recentReports,
    upcomingRoutines,
    pendingApprovals: count("SELECT COUNT(*) AS n FROM approvals WHERE status = 'pending'"),
    runningTurns: count("SELECT COUNT(*) AS n FROM conversations WHERE status IN ('running', 'waiting_approval')"),
    liveQueries: deps.liveQueries(),
    maxLiveQueries: deps.maxLiveQueries,
    accounts: deps.accounts.list(),
    server: {
      version: deps.version,
      uptimeSeconds: Math.round((deps.uptimeSeconds ?? (() => process.uptime()))()),
      workspaceDir: deps.workspaceDir,
      timeZone,
      disk: diskUsage(deps.workspaceDir),
    },
  };
}
