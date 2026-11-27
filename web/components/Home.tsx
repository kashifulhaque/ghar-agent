import { effect } from "@preact/signals";
import { useEffect } from "preact/hooks";
import type { AccountState, HomeReport, HomeStats, QuotaWindow } from "../../src/shared/protocol.ts";
import { fmtCost, relTime } from "../lib/format.ts";
import {
  fmtBytes,
  fmtTokens,
  fmtUptime,
  greeting,
  homeError,
  homeLoading,
  homeStats,
  loadHome,
  quotaWindows,
  sparkline,
  untilIso,
  untilText,
} from "../lib/home.ts";
import {
  accounts,
  bots,
  conversations,
  openBot,
  openConnectors,
  openFiles,
  openMcp,
  openComputer,
  openTerminal,
  pending,
  selectConversation,
  sidebarOpen,
} from "../lib/store.ts";
import { terminalEnabled } from "../lib/terminal.ts";
import { computerState } from "../lib/computer.ts";
import { refreshUsage, usageRefreshing } from "../lib/usage.ts";
import { botForm } from "./Bots.tsx";
import { Mark } from "./EmptyState.tsx";
import { Icon } from "./Icon.tsx";

const REFRESH_MS = 60_000;
/** Store changes (a chat finishes, an approval arrives) refresh the page, at most this often. */
const CHANGE_REFRESH_MS = 2_000;

/** Refreshes on open, when the store shows something relevant changed, when the tab returns, and every minute. */
function useHomeRefresh() {
  useEffect(() => {
    void loadHome();
    void refreshUsage();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let first = true;
    const stop = effect(() => {
      // Read the signals that move when the numbers on this page could change.
      conversations.value;
      pending.value;
      bots.value;
      accounts.value;
      if (first) {
        first = false;
        return;
      }
      timer ??= setTimeout(() => {
        timer = undefined;
        void loadHome();
      }, CHANGE_REFRESH_MS);
    });
    const tick = () => {
      if (document.visibilityState === "visible") void loadHome();
    };
    const interval = setInterval(tick, REFRESH_MS);
    document.addEventListener("visibilitychange", tick);
    return () => {
      stop();
      clearInterval(interval);
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", tick);
    };
  }, []);
}

function focusComposer() {
  const box = document.getElementById("msg");
  box?.focus();
  box?.scrollIntoView({ block: "nearest" });
}

function newBot() {
  sidebarOpen.value = false;
  botForm.value = "new";
}

/** Opens whatever waits for an approval first: its chat, or the bot it belongs to. */
function openFirstApproval() {
  const first = Object.values(pending.value)[0];
  if (!first) return;
  const conv = conversations.value.find((c) => c.id === first.conversationId);
  if (!conv || conv.kind === "chat") selectConversation(first.conversationId);
  else if (conv.botId) openBot(conv.botId);
}

export function HomePage() {
  useHomeRefresh();
  const s = homeStats.value;
  const now = new Date();
  const g = greeting(now.getHours());

  return (
    <div class="thread-wrap">
      <div class="thread">
        <div class="col home">
          <header class="home-hero">
            <div class="home-hero-text">
              <p class="eyebrow">{now.toLocaleDateString([], { weekday: "long", day: "numeric", month: "long" })}</p>
              <h2 class="serif-title">
                {g.lead} <em>{g.accent}</em>
              </h2>
              <p class="home-lede">{s ? summaryLine(s) : "Ask a question below, or pick a place to start."}</p>
            </div>
            <Mark size={64} />
          </header>

          <nav class="home-actions" aria-label="Quick actions">
            <button type="button" class="btn primary small" onClick={focusComposer}>
              <Icon name="plus" size={16} /> New chat
            </button>
            <button type="button" class="btn small" onClick={newBot}>
              <Icon name="bot" size={16} /> New bot
            </button>
            <button type="button" class="btn small" onClick={() => openFiles()}>
              <Icon name="folder" size={16} /> Files
            </button>
            {computerState.value?.enabled && (
              <button type="button" class="btn small" onClick={() => openComputer()}>
                <Icon name="monitor" size={16} /> Computer
                {computerState.value.power === "on" && <span class="side-dot on" role="img" aria-label="On" />}
              </button>
            )}
            {terminalEnabled.value && (
              <button type="button" class="btn small" onClick={() => openTerminal()}>
                <Icon name="terminal" size={16} /> Terminal
              </button>
            )}
          </nav>

          {homeError.value && (
            <p class="form-err home-err" role="alert">
              Couldn't refresh the homepage. {homeError.value}{" "}
              <button type="button" class="link-btn" onClick={() => void loadHome()}>
                Try again
              </button>
            </p>
          )}

          {!s ? <p class="quiet home-wait">{homeLoading.value ? "Loading" : "Nothing to show yet."}</p> : <HomeBody s={s} />}
        </div>
      </div>
    </div>
  );
}

function summaryLine(s: HomeStats): string {
  const parts: string[] = [];
  if (s.runningTurns > 0) parts.push(s.runningTurns === 1 ? "1 turn is running" : `${s.runningTurns} turns are running`);
  const next = s.upcomingRoutines[0];
  if (next) parts.push(`${next.botName} runs next ${untilIso(next.nextRunAt)}`);
  if (parts.length === 0) parts.push(s.activity.today.turns === 0 ? "Nothing has run today." : `${s.activity.today.turns} ${s.activity.today.turns === 1 ? "turn" : "turns"} today.`);
  const text = parts.join(". ");
  return text.endsWith(".") ? text : `${text}.`;
}

function HomeBody({ s }: { s: HomeStats }) {
  return (
    <>
      {s.pendingApprovals > 0 && (
        <button type="button" class="home-alert" onClick={openFirstApproval}>
          <span class="dot" aria-hidden="true" />
          <span>
            {s.pendingApprovals === 1 ? "1 tool call is waiting for you." : `${s.pendingApprovals} tool calls are waiting for you.`}
          </span>
          <span class="home-alert-go mono">Review</span>
        </button>
      )}

      <section class="home-sec" aria-labelledby="home-activity">
        <h3 class="home-h eyebrow" id="home-activity">
          Activity
        </h3>
        <Activity s={s} />
      </section>

      <section class="home-sec" aria-labelledby="home-quota">
        <h3 class="home-h eyebrow" id="home-quota">
          Quota
          {usageRefreshing.value && <span class="usage-refreshing"> Refreshing…</span>}
        </h3>
        <div class="home-quota">
          {s.accounts.map((a) => (
            <AccountMeters key={a.account} a={a} />
          ))}
        </div>
      </section>

      <div class="home-grid">
        <section class="home-sec" aria-labelledby="home-chats">
          <h3 class="home-h eyebrow" id="home-chats">
            Recent chats
          </h3>
          {s.recentChats.length === 0 ? (
            <p class="quiet home-none">No chats yet. Type below to start one.</p>
          ) : (
            <ul class="home-list">
              {s.recentChats.map((c) => (
                <li key={c.id}>
                  <button type="button" class="home-row" onClick={() => selectConversation(c.id)}>
                    <span class="home-row-main">
                      <span class={`dot ${c.account === "personal" ? "plum" : "sage"}`} role="img" aria-label={`${c.account} account`} />
                      <span class="home-row-t">{c.title || "Untitled chat"}</span>
                    </span>
                    <span class="home-row-meta">
                      {c.state === "running" && <ChatState cls="running" text="Running" />}
                      {c.state === "waiting_approval" && <ChatState cls="waiting" text="Needs you" />}
                      {c.state === "error" && <ChatState cls="error" text="Error" />}
                      <span class="mono quiet">{relTime(c.updatedAt)}</span>
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>

        <section class="home-sec" aria-labelledby="home-routines">
          <h3 class="home-h eyebrow" id="home-routines">
            Upcoming routines
          </h3>
          {s.upcomingRoutines.length === 0 ? (
            <p class="quiet home-none">
              {s.counts.routines.total === 0 ? "No routines yet. A bot can run a prompt on a schedule." : "No routine is due. Paused bots and disabled routines don't run."}
            </p>
          ) : (
            <ul class="home-list">
              {s.upcomingRoutines.map((r) => (
                <li key={r.routineId}>
                  <button type="button" class="home-row" onClick={() => openBot(r.botId)}>
                    <span class="home-row-main">
                      <Icon name="clock" size={14} />
                      <span class="home-row-t">
                        {r.routineName} <span class="quiet">· {r.botName}</span>
                      </span>
                    </span>
                    <span class="home-row-meta">
                      <span class="mono quiet">{untilIso(r.nextRunAt)}</span>
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>

        <section class="home-sec" aria-labelledby="home-reports">
          <h3 class="home-h eyebrow" id="home-reports">
            Bot reports
          </h3>
          {s.recentReports.length === 0 ? (
            <p class="quiet home-none">No reports yet. Bots send one when they have something to tell you.</p>
          ) : (
            <ul class="home-list">
              {s.recentReports.map((r) => (
                <li key={r.id}>
                  <button type="button" class="home-row" onClick={() => openBot(r.botId)}>
                    <span class="home-row-main">
                      <ReportLevel level={r.level} />
                      <span class="home-row-t">
                        {r.title} <span class="quiet">· {r.botName}</span>
                      </span>
                    </span>
                    <span class="home-row-meta">
                      <span class="mono quiet">{relTime(r.createdAt)}</span>
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>

        <section class="home-sec" aria-labelledby="home-setup">
          <h3 class="home-h eyebrow" id="home-setup">
            Your setup
          </h3>
          <Setup s={s} />
        </section>
      </div>

      <footer class="home-foot mono quiet">
        <span>v{s.server.version}</span>
        <span>Up {fmtUptime(s.server.uptimeSeconds)}</span>
        <span>
          {s.liveQueries} of {s.maxLiveQueries} live
        </span>
        {s.server.disk && <span>{fmtBytes(s.server.disk.freeBytes)} free</span>}
        <span class="home-foot-path" title={s.server.workspaceDir}>
          {s.server.workspaceDir}
        </span>
      </footer>
    </>
  );
}

function ChatState({ cls, text }: { cls: string; text: string }) {
  return (
    <span class={`stat ${cls} mono`}>
      <span class="dot" aria-hidden="true" />
      {text}
    </span>
  );
}

const LEVELS: Record<HomeReport["level"], { cls: string; text: string }> = {
  action: { cls: "error", text: "Action" },
  warning: { cls: "waiting", text: "Warning" },
  success: { cls: "done", text: "Done" },
  info: { cls: "stopped", text: "Info" },
};

function ReportLevel({ level }: { level: HomeReport["level"] }) {
  const l = LEVELS[level] ?? LEVELS.info;
  return (
    <span class={`stat ${l.cls} mono home-level`}>
      <span class="dot" aria-hidden="true" />
      {l.text}
    </span>
  );
}

// ---------------------------------------------------------------- activity

function Activity({ s }: { s: HomeStats }) {
  const { daily, today, last7Days, last30Days } = s.activity;
  const W = 320;
  const H = 64;
  const spark = sparkline(
    daily.map((d) => d.turns),
    W,
    H,
    4,
  );
  const label = `Turns per day over the last ${daily.length} days: ${daily.map((d) => d.turns).join(", ")}.`;
  return (
    <div class="home-activity">
      <div class="home-nums">
        <Num label="Today" turns={today.turns} cost={today.costUsd} tokens={today.inputTokens + today.outputTokens} />
        <Num label="7 days" turns={last7Days.turns} cost={last7Days.costUsd} tokens={last7Days.inputTokens + last7Days.outputTokens} />
        <Num label="30 days" turns={last30Days.turns} cost={last30Days.costUsd} tokens={last30Days.inputTokens + last30Days.outputTokens} />
      </div>
      <figure class="home-spark">
        <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={label} preserveAspectRatio="xMidYMid meet">
          <line class="spark-base" x1="4" x2={W - 4} y1={H - 4} y2={H - 4} />
          {spark.max > 0 && <path class="spark-area" d={spark.area} />}
          <path class="spark-line" d={spark.line} />
          {spark.last && <circle class="spark-dot" cx={spark.last.x} cy={spark.last.y} r="3" />}
        </svg>
        <figcaption class="mono quiet">
          <span>{daily.length} days</span>
          <span>Turns per day, peak {spark.max}</span>
        </figcaption>
      </figure>
    </div>
  );
}

function Num({ label, turns, cost, tokens }: { label: string; turns: number; cost: number; tokens: number }) {
  return (
    <div class="home-num">
      <p class="eyebrow">{label}</p>
      <p class="home-big num">
        {turns}
        <span class="home-unit">{turns === 1 ? "turn" : "turns"}</span>
      </p>
      <p class="mono quiet num">
        {fmtCost(cost)} · {fmtTokens(tokens)} tokens
      </p>
    </div>
  );
}

// ---------------------------------------------------------------- quota

function AccountMeters({ a }: { a: AccountState }) {
  const rows = quotaWindows<QuotaWindow>(a.windows);
  return (
    <article class="home-acct" aria-label={`${a.label} account`}>
      <header class="home-acct-head">
        <span class={`dot ${a.account === "personal" ? "plum" : "sage"}`} aria-hidden="true" />
        <h4 class="home-acct-t">{a.label}</h4>
        {a.plan && <span class="tag">{a.plan}</span>}
        {a.status === "rejected" && <span class="stat error mono">Quota reached</span>}
      </header>
      {rows.length === 0 ? (
        <p class="quiet home-none">No quota data yet. It fills in after this account's next turn.</p>
      ) : (
        <div class="home-meters">
          {rows.map(({ key, label, window: w }) => (
            <Meter key={key} label={label} w={w} />
          ))}
        </div>
      )}
      {a.updatedAt && rows.length > 0 && <p class="mono quiet home-asof">As of {relTime(a.updatedAt)}</p>}
    </article>
  );
}

function Meter({ label, w }: { label: string; w: QuotaWindow }) {
  const used = Math.min(1, Math.max(0, w.utilization));
  const pct = Math.round(used * 100);
  const word = w.status === "rejected" ? "Reached" : w.status === "allowed_warning" ? "Running low" : "";
  return (
    <div class={`home-meter ${w.status}`}>
      <div class="home-meter-top">
        <span class="mono home-meter-l">{label}</span>
        <span class="mono num home-meter-v">
          {pct}% used{word && ` · ${word}`}
        </span>
      </div>
      <div class="home-meter-bar" role="meter" aria-label={`${label} window used`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}>
        <i style={{ width: `${pct}%` }} />
      </div>
      {w.resetsAt !== undefined && <p class="mono quiet home-meter-r">Resets {untilText(w.resetsAt)}</p>}
    </div>
  );
}

// ---------------------------------------------------------------- setup

function Setup({ s }: { s: HomeStats }) {
  const c = s.counts;
  return (
    <div class="home-tiles">
      <Tile label="Chats" value={c.chats.active} sub={c.chats.archived > 0 ? `${c.chats.archived} archived` : "none archived"} />
      <Tile label="Bots" value={c.bots.total} sub={c.bots.paused > 0 ? `${c.bots.paused} paused` : "none paused"} />
      <Tile label="Routines" value={c.routines.enabled} sub={`of ${c.routines.total} on`} />
      <Tile label="Connectors" value={c.connectors} sub="connected" onClick={() => openConnectors()} />
      <Tile label="MCP servers" value={c.mcpServers.total} sub={`${c.mcpServers.working} working`} onClick={() => openMcp()} />
    </div>
  );
}

function Tile({ label, value, sub, onClick }: { label: string; value: number; sub: string; onClick?: () => void }) {
  const inner = (
    <>
      <p class="eyebrow">{label}</p>
      <p class="home-big num">{value}</p>
      <p class="mono quiet">{sub}</p>
    </>
  );
  return onClick ? (
    <button type="button" class="home-tile go" onClick={onClick}>
      {inner}
    </button>
  ) : (
    <div class="home-tile">{inner}</div>
  );
}
