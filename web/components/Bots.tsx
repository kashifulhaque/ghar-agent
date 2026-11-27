import { signal } from "@preact/signals";
import { useEffect, useMemo, useState } from "preact/hooks";
import type {
  Account,
  BotInput,
  BotSummary,
  Conversation,
  ConnectorId,
  PermissionMode,
  Routine,
  Schedule,
} from "../../src/shared/protocol.ts";
import { describeSchedule } from "../../src/agent/schedule.ts";
import { CONNECTOR_META } from "../lib/connectors.ts";
import { randomSeed } from "../lib/avatar.ts";
import { BotAvatar } from "./BotAvatar.tsx";
import { relTime } from "../lib/format.ts";
import {
  activeBotId,
  activeId,
  addRoutine,
  botRuns,
  bots,
  connectorsState,
  conversations,
  createBot,
  deleteBot,
  deleteConversation,
  deleteRoutine,
  loadBotMemory,
  loadModels,
  mcpServers,
  models,
  openBot,
  pending,
  resetBotThread,
  runRoutineNow,
  selectConversation,
  sidebarOpen,
  updateBot,
  updateRoutine,
} from "../lib/store.ts";
import { acctTone, MODES } from "./Header.tsx";
import { tildePath } from "../lib/folders.ts";
import { FolderSheet } from "./FolderSheet.tsx";
import { Icon } from "./Icon.tsx";
import { Markdown } from "./Markdown.tsx";
import { Sheet } from "./Sheet.tsx";

/** null: closed. "new": the create form. Otherwise the ID of the bot being edited. */
export const botForm = signal<string | null>(null);
/** Set with `botForm` to scroll the form to its tool pickers, which sit below the fold on a phone. */
const botFormFocus = signal<"tools" | null>(null);

const fmtWhen = (iso: string) => {
  const d = new Date(iso);
  const time = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
  const days = Math.round((new Date(d).setHours(0, 0, 0, 0) - new Date().setHours(0, 0, 0, 0)) / 86_400_000);
  if (days === 0) return `today ${time}`;
  if (days === 1) return `tomorrow ${time}`;
  return `${d.toLocaleDateString([], { weekday: "short", day: "numeric", month: "short" })} ${time}`;
};

/** Conversations of a bot that wait on an approval. */
function waitingIds(): Set<string> {
  const s = new Set<string>();
  for (const a of Object.values(pending.value)) s.add(a.conversationId);
  return s;
}

function botStatus(b: BotSummary, waiting: Set<string>): { cls: string; text: string } {
  const convs = conversations.value.filter((c) => c.botId === b.id);
  if (waiting.has(b.threadId) || convs.some((c) => waiting.has(c.id) || c.state === "waiting_approval")) {
    return { cls: "error", text: "Needs you" };
  }
  if (b.state === "running" || b.activeRuns > 0) return { cls: "running", text: "Working" };
  if (b.paused) return { cls: "stopped", text: "Paused" };
  const next = b.routines
    .filter((r) => r.enabled && r.nextRunAt)
    .map((r) => r.nextRunAt!)
    .sort()[0];
  return next ? { cls: "done", text: `Next ${fmtWhen(next)}` } : { cls: "done", text: "Idle" };
}

/** Small glyphs for the connectors a bot may use. */
function ConnGlyphs({ ids }: { ids: ConnectorId[] | undefined }) {
  if (!ids?.length) return null;
  const names = ids.map((i) => CONNECTOR_META[i]?.name ?? i).join(", ");
  return (
    <span class="conn-glyphs" role="img" aria-label={`Connectors: ${names}`} title={names}>
      {ids.map((i) => (
        <Icon key={i} name={CONNECTOR_META[i]?.icon ?? "plug"} size={13} />
      ))}
    </span>
  );
}

// ---------------------------------------------------------------- list

function newBot() {
  sidebarOpen.value = false;
  botForm.value = "new";
}

export function BotList() {
  const list = bots.value;
  const waiting = useMemo(waitingIds, [pending.value]);
  return (
    <>
      <div class="clist-top">
        <p class="eyebrow">Bots</p>
        <button type="button" class="btn primary small" onClick={newBot}>
          <Icon name="plus" size={16} /> New
        </button>
      </div>
      <div class="clist-scroll">
        {list.length === 0 ? (
          <div class="clist-empty bot-empty">
            <p class="quiet">
              A bot is a named agent with its own instructions, folder, and memory. It runs routines on a schedule and
              reports back when there’s something to see.
            </p>
            <button type="button" class="btn small" onClick={newBot}>
              Create your first bot
            </button>
          </div>
        ) : (
          <ul class="clist-ul">
            {list.map((b) => {
              const st = botStatus(b, waiting);
              const on = activeBotId.value === b.id || conversations.value.find((c) => c.id === activeId.value)?.botId === b.id;
              return (
                <li key={b.id} class={`crow ${on ? "on" : ""}`}>
                  <div class="crow-main">
                    <button type="button" class="crow-btn" aria-current={on ? "true" : undefined} onClick={() => openBot(b.id)}>
                      <span class="crow-title">
                        <BotAvatar seed={b.avatar} size={20} />
                        {b.name}
                      </span>
                      <span class="crow-meta mono">
                        <span class={`stat ${st.cls}`}>
                          <span class="dot" aria-hidden="true" />
                          {st.text}
                        </span>
                        <span class={`acct-dot ${acctTone(b.account)}`}>
                          <span class="dot" aria-hidden="true" />
                          {b.account === "personal" ? "Personal" : "Work"}
                        </span>
                        <ConnGlyphs ids={b.connectors} />
                      </span>
                      {b.reports[0] && <span class="crow-sub">{b.reports[0].title}</span>}
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </>
  );
}

// ---------------------------------------------------------------- page

export function BotPage({ bot }: { bot: BotSummary }) {
  const [tab, setTab] = useState<"overview" | "runs" | "memory">("overview");
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<string | null>(null);
  const waiting = useMemo(waitingIds, [pending.value]);
  const st = botStatus(bot, waiting);
  const mode = MODES.find((m) => m.value === bot.permissionMode)?.label ?? bot.permissionMode;

  return (
    <div class="thread-wrap">
      <div class="thread">
        <div class="col bot-page">
          <header class="bot-hero">
            <p class="eyebrow">
              <span class={`stat ${st.cls}`}>
                <span class="dot" aria-hidden="true" />
                {st.text}
              </span>
              <span>· {mode}</span>
              <span>· {bot.model}</span>
              {bot.shareMemory && <span>· Shared memory</span>}
              <ConnGlyphs ids={bot.connectors} />
            </p>
            <div class="bot-id">
              <BotAvatar seed={bot.avatar} size={56} />
              <h2 class="serif-title">{bot.name}</h2>
            </div>
            {bot.instructions && <p class="bot-instr">{bot.instructions.length > 280 ? `${bot.instructions.slice(0, 280)}…` : bot.instructions}</p>}
            <div class="bot-actions">
              <button type="button" class="btn primary" onClick={() => selectConversation(bot.threadId, { keepBot: true })}>
                Talk to {bot.name}
              </button>
              <button type="button" class="btn" onClick={() => void updateBot(bot.id, { paused: !bot.paused })}>
                <Icon name={bot.paused ? "play" : "pause"} size={15} /> {bot.paused ? "Resume" : "Pause"}
              </button>
              <button type="button" class="btn" onClick={() => (botForm.value = bot.id)}>
                Edit
              </button>
            </div>
          </header>

          <div class="seg bot-tabs" role="tablist" aria-label="Bot sections">
            {(["overview", "runs", "memory"] as const).map((t) => (
              <button key={t} type="button" role="tab" aria-selected={tab === t} class={tab === t ? "on" : ""} onClick={() => setTab(t)}>
                {t === "overview" ? "Overview" : t === "runs" ? "Runs" : "Memory"}
              </button>
            ))}
          </div>

          {tab === "overview" && (
            <>
              <section class="bot-sec" aria-labelledby="routines-h">
                <div class="bot-sec-head">
                  <h3 class="eyebrow" id="routines-h">
                    Routines
                  </h3>
                  {!adding && (
                    <button type="button" class="link" onClick={() => setAdding(true)}>
                      Add routine
                    </button>
                  )}
                </div>
                {adding && <RoutineForm botId={bot.id} onDone={() => setAdding(false)} />}
                {bot.routines.length === 0 && !adding && (
                  <p class="quiet">No routines. Add one, or ask the bot to schedule its own; you approve each one.</p>
                )}
                <ul class="routines">
                  {bot.routines.map((r) =>
                    editing === r.id ? (
                      <li key={r.id}>
                        <RoutineForm botId={bot.id} routine={r} onDone={() => setEditing(null)} />
                      </li>
                    ) : (
                      <RoutineRow key={r.id} r={r} bot={bot} onEdit={() => setEditing(r.id)} />
                    ),
                  )}
                </ul>
              </section>

              <section class="bot-sec" aria-labelledby="reports-h">
                <div class="bot-sec-head">
                  <h3 class="eyebrow" id="reports-h">
                    Recent reports
                  </h3>
                </div>
                {bot.reports.length === 0 ? (
                  <p class="quiet">Nothing reported yet. Reports also land in the thread and as notifications.</p>
                ) : (
                  bot.reports.map((r) => (
                    <article key={r.id} class={`report ${r.level}`}>
                      <header class="report-head">
                        <span class="eyebrow">{relTime(r.createdAt)}</span>
                        <button type="button" class="link report-run" onClick={() => selectConversation(r.conversationId, { keepBot: true })}>
                          {r.conversationId === bot.threadId ? "Open thread" : "Open run"}
                        </button>
                      </header>
                      <h4 class="report-title">{r.title}</h4>
                      {r.body && <Markdown text={r.body} />}
                    </article>
                  ))
                )}
              </section>

              <BotTools bot={bot} />

              <section class="bot-sec" aria-labelledby="where-h">
                <h3 class="eyebrow" id="where-h">
                  Folders
                </h3>
                <p class="mono bot-folder" title="Where the bot runs commands and edits project files">
                  Works in {tildePath(bot.cwd)}
                </p>
                <p class="mono bot-folder" title="Where the bot keeps its memory and its own files">
                  Memory in {tildePath(bot.folder)}
                </p>
                <div class="bot-actions">
                  <button
                    type="button"
                    class="btn small"
                    onClick={() => {
                      if (confirm(`Start a fresh session for ${bot.name}'s thread? It keeps its memory and routines, but forgets the conversation.`)) {
                        void resetBotThread(bot.id);
                      }
                    }}
                  >
                    <Icon name="refresh" size={15} /> Fresh session
                  </button>
                  <button
                    type="button"
                    class="btn small danger-text"
                    onClick={() => {
                      if (confirm(`Delete ${bot.name}? Its routines stop and its conversations are archived. Its folder stays on the server.`)) {
                        void deleteBot(bot.id);
                      }
                    }}
                  >
                    Delete bot
                  </button>
                </div>
              </section>
            </>
          )}

          {tab === "runs" && <RunList bot={bot} />}
          {tab === "memory" && <MemoryView bot={bot} />}
        </div>
      </div>
    </div>
  );
}

/** The connectors and MCP servers a bot loads, with one tap to change them. */
function BotTools({ bot }: { bot: BotSummary }) {
  const conns = connectorsState.value.connectors.filter((c) => bot.connectors.includes(c.id));
  const servers = mcpServers.value.filter((s) => bot.mcpServers.includes(s.id));
  const loads = conns.filter((c) => c.status === "connected").length + servers.filter((s) => s.enabled && s.status !== "error" && s.status !== "needs_auth").length;
  const total = conns.length + servers.length;
  const names = [...conns.map((c) => c.name), ...servers.map((s) => s.label)];
  return (
    <section class="bot-sec" aria-labelledby="tools-h">
      <div class="bot-sec-head">
        <h3 class="eyebrow" id="tools-h">
          Tools
        </h3>
        <button
          type="button"
          class="link"
          onClick={() => {
            botFormFocus.value = "tools";
            botForm.value = bot.id;
          }}
        >
          Change tools
        </button>
      </div>
      {total === 0 ? (
        <p class="quiet">No connectors or MCP servers. {bot.name} uses only Claude's built-in tools, which keeps its context small.</p>
      ) : (
        <p class="quiet">
          {names.join(", ")}. {loads === total ? "All load." : `${loads} of ${total} load; the rest are off or need attention.`}
        </p>
      )}
    </section>
  );
}

function RoutineRow({ r, bot, onEdit }: { r: Routine; bot: BotSummary; onEdit: () => void }) {
  const last =
    r.lastStatus === "ok" ? "Last run OK" : r.lastStatus === "error" ? "Last run failed" : r.lastStatus === "skipped" ? "Last run skipped" : r.lastRunAt ? "Running" : "Not run yet";
  return (
    <li class={`routine ${r.enabled ? "" : "off"}`}>
      <div class="routine-main">
        <p class="routine-name">
          {r.name}
          {r.createdBy === "bot" && <span class="tag">by bot</span>}
        </p>
        <p class="routine-meta mono">
          <span>
            <Icon name="clock" size={12} /> {describeSchedule(r.schedule)}
          </span>
          <span>{r.enabled ? (r.nextRunAt ? `Next ${fmtWhen(r.nextRunAt)}` : "No next run") : "Off"}</span>
          <span class={r.lastStatus === "error" ? "bad" : ""}>
            {last}
            {r.lastRunAt ? ` · ${relTime(r.lastRunAt)}` : ""}
          </span>
        </p>
        <p class="routine-prompt">{r.prompt.length > 160 ? `${r.prompt.slice(0, 160)}…` : r.prompt}</p>
      </div>
      <div class="routine-btns">
        <button type="button" class="btn small" onClick={() => void runRoutineNow(r.id, bot.id)} aria-label={`Run ${r.name} now`}>
          <Icon name="play" size={13} /> Run
        </button>
        <button
          type="button"
          class={`switch ${r.enabled ? "on" : ""}`}
          role="switch"
          aria-checked={r.enabled}
          aria-label={`${r.name} on schedule`}
          onClick={() => void updateRoutine(r.id, { enabled: !r.enabled })}
        >
          <i />
        </button>
        <button type="button" class="link" onClick={onEdit}>
          Edit
        </button>
        {r.lastRunConversationId && (
          <button type="button" class="link" onClick={() => selectConversation(r.lastRunConversationId!, { keepBot: true })}>
            Last run
          </button>
        )}
      </div>
    </li>
  );
}

const DAY_SHORT = ["S", "M", "T", "W", "T", "F", "S"];
const DAY_NAME = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

function RoutineForm({ botId, routine, onDone }: { botId: string; routine?: Routine; onDone: () => void }) {
  const s = routine?.schedule;
  const [name, setName] = useState(routine?.name ?? "");
  const [prompt, setPrompt] = useState(routine?.prompt ?? "");
  const [kind, setKind] = useState<Schedule["kind"]>(s?.kind ?? "daily");
  const [time, setTime] = useState(s?.kind === "daily" ? s.time : "08:00");
  const [days, setDays] = useState<number[]>(s?.kind === "daily" && s.days ? s.days : [0, 1, 2, 3, 4, 5, 6]);
  const [every, setEvery] = useState(s?.kind === "interval" ? String(s.minutes / 60) : "6");
  const [at, setAt] = useState(s?.kind === "once" ? s.at.slice(0, 16) : "");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  const submit = async (e: Event) => {
    e.preventDefault();
    setErr("");
    let schedule: Schedule;
    if (kind === "interval") {
      const h = Number(every);
      if (!Number.isFinite(h) || h <= 0) return setErr("Enter how many hours between runs.");
      schedule = { kind: "interval", minutes: Math.round(h * 60) };
    } else if (kind === "daily") {
      if (days.length === 0) return setErr("Pick at least one day.");
      schedule = { kind: "daily", time, ...(days.length < 7 && { days: [...days].sort() }) };
    } else {
      if (!at) return setErr("Pick a date and time.");
      schedule = { kind: "once", at: new Date(at).toISOString() };
    }
    setBusy(true);
    const ok = routine
      ? await updateRoutine(routine.id, { name: name.trim(), prompt: prompt.trim(), schedule })
      : await addRoutine(botId, { name: name.trim(), prompt: prompt.trim(), schedule });
    setBusy(false);
    if (ok) onDone();
  };

  return (
    <form class="routine-form" onSubmit={submit}>
      <label class="eyebrow" for="rt-name">
        Name
      </label>
      <input id="rt-name" class="field" value={name} required maxLength={80} placeholder="Morning check" onInput={(e) => setName((e.target as HTMLInputElement).value)} />
      <label class="eyebrow" for="rt-prompt">
        What each run does
      </label>
      <textarea
        id="rt-prompt"
        class="field"
        rows={4}
        required
        maxLength={8000}
        value={prompt}
        placeholder="Check disk space and failed systemd units on bazzite. Notify me only if something needs attention."
        onInput={(e) => setPrompt((e.target as HTMLTextAreaElement).value)}
      />
      <p class="eyebrow">When</p>
      <div class="seg" role="radiogroup" aria-label="Schedule type">
        {(["daily", "interval", "once"] as const).map((k) => (
          <button key={k} type="button" role="radio" aria-checked={kind === k} class={kind === k ? "on" : ""} onClick={() => setKind(k)}>
            {k === "daily" ? "At a time" : k === "interval" ? "Every few hours" : "Once"}
          </button>
        ))}
      </div>
      {kind === "daily" && (
        <div class="rt-when">
          <label class="sr-only" for="rt-time">
            Time
          </label>
          <input id="rt-time" type="time" class="field rt-time" value={time} required onInput={(e) => setTime((e.target as HTMLInputElement).value)} />
          <div class="rt-days" role="group" aria-label="Days">
            {DAY_SHORT.map((d, i) => {
              const on = days.includes(i);
              return (
                <button
                  key={i}
                  type="button"
                  class={on ? "on" : ""}
                  aria-pressed={on}
                  aria-label={DAY_NAME[i]}
                  onClick={() => setDays(on ? days.filter((x) => x !== i) : [...days, i])}
                >
                  {d}
                </button>
              );
            })}
          </div>
        </div>
      )}
      {kind === "interval" && (
        <div class="rt-when">
          <label class="quiet" for="rt-every">
            Every
          </label>
          <input id="rt-every" type="number" min="0.25" step="0.25" class="field rt-num" value={every} onInput={(e) => setEvery((e.target as HTMLInputElement).value)} />
          <span class="quiet">hours</span>
        </div>
      )}
      {kind === "once" && (
        <div class="rt-when">
          <label class="sr-only" for="rt-at">
            Date and time
          </label>
          <input id="rt-at" type="datetime-local" class="field" value={at} onInput={(e) => setAt((e.target as HTMLInputElement).value)} />
        </div>
      )}
      <p class="set-s">Times use the server’s time zone. Each run starts a fresh session with the bot’s memory.</p>
      {err && (
        <p class="form-err" role="alert">
          {err}
        </p>
      )}
      <div class="bot-actions">
        <button type="submit" class="btn primary small" disabled={busy}>
          {routine ? "Save" : "Add routine"}
        </button>
        <button type="button" class="btn small" onClick={onDone}>
          Cancel
        </button>
        {routine && (
          <button
            type="button"
            class="btn small danger-text"
            onClick={async () => {
              if (confirm(`Delete the routine “${routine.name}”?`) && (await deleteRoutine(routine.id)) !== null) onDone();
            }}
          >
            Delete
          </button>
        )}
      </div>
    </form>
  );
}

function RunList({ bot }: { bot: BotSummary }) {
  const ids = botRuns.value[bot.id];
  const [confirming, setConfirming] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const all = conversations.value;
  const runs = (ids ?? []).map((id) => all.find((c) => c.id === id)).filter(Boolean) as Conversation[];
  if (!ids) return <p class="quiet">Loading runs.</p>;
  if (runs.length === 0) return <p class="quiet">No runs yet. Runs appear here when a routine starts.</p>;
  return (
    <ul class="clist-ul runs">
      {runs.map((c) => (
        <li key={c.id} class="crow">
          <div class="crow-main">
            <button type="button" class="crow-btn" onClick={() => selectConversation(c.id, { keepBot: true })}>
              <span class="crow-title">{c.title}</span>
              <span class="crow-meta mono">
                {c.state === "running" ? (
                  <span class="stat running">
                    <span class="dot" aria-hidden="true" />
                    Working
                  </span>
                ) : c.state === "waiting_approval" ? (
                  <span class="stat error">
                    <span class="dot" aria-hidden="true" />
                    Needs you
                  </span>
                ) : c.state === "error" ? (
                  <span class="stat error">
                    <span class="dot" aria-hidden="true" />
                    Error
                  </span>
                ) : null}
                <span>{relTime(c.createdAt)}</span>
                {c.context && <span>{Math.round(c.context.percentage)}% context</span>}
              </span>
            </button>
            <button
              type="button"
              class="link danger-text"
              aria-label={`Delete ${c.title}`}
              aria-expanded={confirming === c.id}
              onClick={() => setConfirming(confirming === c.id ? null : c.id)}
            >
              Delete
            </button>
          </div>
          {confirming === c.id && (
            <div class="crow-confirm" role="alertdialog" aria-label={`Delete ${c.title}`}>
              <p>Delete permanently? This can&rsquo;t be undone.</p>
              <button
                type="button"
                class="btn danger small"
                disabled={deleting}
                autoFocus
                onClick={async () => {
                  setDeleting(true);
                  const ok = await deleteConversation(c.id);
                  setDeleting(false);
                  if (ok) setConfirming(null);
                }}
              >
                {deleting ? "Deleting" : "Delete"}
              </button>
              <button type="button" class="btn small" disabled={deleting} onClick={() => setConfirming(null)}>
                Cancel
              </button>
            </div>
          )}
        </li>
      ))}
    </ul>
  );
}

function MemoryView({ bot }: { bot: BotSummary }) {
  const [mem, setMem] = useState<{ bot: string; shared: string | null } | null>(null);
  useEffect(() => {
    void loadBotMemory(bot.id).then(setMem);
  }, [bot.id, bot.updatedAt]);
  if (!mem) return <p class="quiet">Loading memory.</p>;
  return (
    <>
      <section class="bot-sec">
        <div class="bot-sec-head">
          <h3 class="eyebrow">MEMORY.md</h3>
          <button type="button" class="link" onClick={() => void loadBotMemory(bot.id).then(setMem)}>
            Reload
          </button>
        </div>
        <p class="set-s">The bot keeps this file itself. To change it, ask the bot in its thread.</p>
        <div class="bot-mem">
          <Markdown text={mem.bot || "(empty)"} />
        </div>
      </section>
      {mem.shared !== null && (
        <section class="bot-sec">
          <h3 class="eyebrow">Shared memory</h3>
          <div class="bot-mem">
            <Markdown text={mem.shared || "(empty)"} />
          </div>
        </section>
      )}
    </>
  );
}

// ---------------------------------------------------------------- form

export function BotFormSheet() {
  const id = botForm.value;
  const editing = id && id !== "new" ? bots.value.find((b) => b.id === id) : undefined;
  const [name, setName] = useState(editing?.name ?? "");
  const [instructions, setInstructions] = useState(editing?.instructions ?? "");
  const [account, setAccount] = useState<Account>(editing?.account ?? "personal");
  const [model, setModel] = useState(editing?.model ?? "sonnet");
  const [mode, setMode] = useState<PermissionMode>(editing?.permissionMode ?? "auto");
  const [share, setShare] = useState(editing?.shareMemory ?? false);
  const [conns, setConns] = useState<ConnectorId[]>(editing?.connectors ?? []);
  const [mcp, setMcp] = useState<string[]>(editing?.mcpServers ?? []);
  const [avatar, setAvatar] = useState(() => editing?.avatar ?? randomSeed());
  // Null keeps the default (the workspace) for a new bot, and the saved folder for an edited one.
  const [cwd, setCwd] = useState<string | null>(editing?.cwd ?? null);
  const [picking, setPicking] = useState(false);
  const [busy, setBusy] = useState(false);
  const list = models.value[account];
  useEffect(() => {
    void loadModels(account);
  }, [account]);
  const close = () => (botForm.value = null);
  // Opened from "Change tools": bring the pickers into view once the sheet has slid in.
  useEffect(() => {
    if (botFormFocus.value !== "tools") return;
    botFormFocus.value = null;
    const t = window.setTimeout(() => document.getElementById("bf-conn-l")?.scrollIntoView({ block: "start", behavior: "smooth" }), 250);
    return () => window.clearTimeout(t);
  }, []);

  const submit = async (e: Event) => {
    e.preventDefault();
    setBusy(true);
    const input: BotInput = { name: name.trim(), avatar, instructions: instructions.trim(), account, model, permissionMode: mode, shareMemory: share, connectors: conns, mcpServers: mcp, ...(cwd && cwd !== editing?.cwd && { cwd }) };
    const ok = editing ? await updateBot(editing.id, input) : await createBot(input);
    setBusy(false);
    if (ok) close();
  };

  return (
    <>
      <Sheet title={editing ? `Edit ${editing.name}` : "New bot"} onClose={close}>
        <form class="bot-form" onSubmit={submit}>
          <section class="set">
            <p class="eyebrow">Avatar</p>
            <div class="avatar-edit">
              <BotAvatar seed={avatar} size={64} />
              <button type="button" class="btn small" onClick={() => setAvatar(randomSeed())}>
                <Icon name="refresh" size={15} /> Shuffle
              </button>
            </div>
            <p class="set-s">A generated face. Shuffle until you like it; it saves with the bot.</p>
            <label class="eyebrow" for="bf-name">
              Name
            </label>
            <input id="bf-name" class="field" required maxLength={60} value={name} placeholder="Homelab watcher" onInput={(e) => setName((e.target as HTMLInputElement).value)} />
            <label class="eyebrow" for="bf-instr">
              Instructions
            </label>
            <textarea
              id="bf-instr"
              class="field"
              rows={7}
              maxLength={20000}
              value={instructions}
              placeholder="You look after my home server bazzite. Watch disk space, containers, and failed services. Fix small things yourself; ask before anything risky."
              onInput={(e) => setInstructions((e.target as HTMLTextAreaElement).value)}
            />
            <p class="set-s">The bot’s role, what it’s allowed to decide alone, and when to report. It sees these in every session.</p>
          </section>
          <section class="set">
            <p class="eyebrow">Account</p>
            <div class="seg" role="radiogroup" aria-label="Account">
              {(["personal", "work"] as Account[]).map((a) => (
                <button key={a} type="button" role="radio" aria-checked={account === a} class={account === a ? "on" : ""} onClick={() => setAccount(a)}>
                  {a === "personal" ? "Personal" : "Work"}
                </button>
              ))}
            </div>
            <label class="eyebrow" for="bf-model">
              Model
            </label>
            <select id="bf-model" class="field" value={model} onChange={(e) => setModel((e.target as HTMLSelectElement).value)}>
              {(list ?? [{ value: "sonnet", label: "Sonnet" }, { value: "opus", label: "Opus" }, { value: "haiku", label: "Haiku" }]).map((o) => (
                <option key={o.value} value={o.value}>
                  {o.label}
                </option>
              ))}
            </select>
          </section>
          <section class="set">
            <label class="eyebrow" for="bf-mode">
              Permissions
            </label>
            <select id="bf-mode" class="field" value={mode} onChange={(e) => setMode((e.target as HTMLSelectElement).value as PermissionMode)}>
              {MODES.map((m) => (
                <option key={m.value} value={m.value}>
                  {m.label}
                </option>
              ))}
            </select>
            <p class="set-s">{MODES.find((m) => m.value === mode)?.hint} Routines stall in Manual mode until you approve.</p>
          </section>
          <section class="set">
            <p class="eyebrow" id="bf-cwd-l">
              Working folder
            </p>
            <button type="button" class="btn wide folder-field" aria-labelledby="bf-cwd-l bf-cwd-v" onClick={() => setPicking(true)}>
              <Icon name="folder" size={18} />
              <span id="bf-cwd-v">{cwd ? tildePath(cwd) : "Workspace (default)"}</span>
            </button>
            <p class="set-s">
              Where the bot runs commands and edits project files. Its memory and notes stay in its own folder. A folder with its own
              CLAUDE.md adds that project’s instructions. Changing it moves the bot’s thread; routine runs that already started keep their folder.
            </p>
          </section>
          <section class="set">
            <div class="set-row">
              <div>
                <p class="set-t" id="bf-share-l">
                  Share memory with other bots
                </p>
                <p class="set-s" id="bf-share-d">
                  Reads and writes a shared MEMORY.md, and sees recent reports from other bots that share.
                </p>
              </div>
              <button
                type="button"
                class={`switch ${share ? "on" : ""}`}
                role="switch"
                aria-checked={share}
                aria-labelledby="bf-share-l"
                aria-describedby="bf-share-d"
                onClick={() => setShare(!share)}
              >
                <i />
              </button>
            </div>
          </section>
          <section class="set">
            <p class="eyebrow" id="bf-conn-l">
              Connectors
            </p>
            <div class="conn-pick" role="group" aria-labelledby="bf-conn-l">
              {connectorsState.value.connectors.map((c) => {
                const on = conns.includes(c.id);
                return (
                  <label key={c.id} class={`conn-opt ${on ? "on" : ""}`}>
                    <input
                      type="checkbox"
                      checked={on}
                      onChange={() => setConns(on ? conns.filter((x) => x !== c.id) : [...conns, c.id])}
                    />
                    <Icon name={CONNECTOR_META[c.id].icon} size={16} />
                    <span class="conn-opt-n">{c.name}</span>
                    {c.status !== "connected" && <span class="tag">{c.status === "error" ? "Needs reconnecting" : "Not connected"}</span>}
                  </label>
                );
              })}
            </div>
            <p class="set-s">
              The services this bot may use. Only connected ones load; connect the rest in Connectors. Sending, deleting, and sharing ask first
              unless you turn that off per connector.
            </p>
          </section>
          <section class="set">
            <p class="eyebrow" id="bf-mcp-l">
              MCP servers
            </p>
            {mcpServers.value.length === 0 ? (
              <p class="set-s">No MCP servers yet. Add one in MCP servers.</p>
            ) : (
              <div class="conn-pick" role="group" aria-labelledby="bf-mcp-l">
                {mcpServers.value.map((s) => {
                  const on = mcp.includes(s.id);
                  const tag = !s.enabled ? "Off" : s.status === "needs_auth" ? "Needs sign in" : s.status === "error" ? "Can't connect" : null;
                  return (
                    <label key={s.id} class={`conn-opt ${on ? "on" : ""}`}>
                      <input type="checkbox" checked={on} onChange={() => setMcp(on ? mcp.filter((x) => x !== s.id) : [...mcp, s.id])} />
                      <Icon name="plug" size={16} />
                      <span class="conn-opt-n">{s.label}</span>
                      {tag && <span class="tag">{tag}</span>}
                    </label>
                  );
                })}
              </div>
            )}
            <p class="set-s">The custom servers this bot may use. Only enabled, working ones load. Their tools follow the bot's permission mode unless you set Run without asking.</p>
          </section>
          <section class="set">
            <button type="submit" class="btn primary wide" disabled={busy || !name.trim()}>
              {editing ? "Save" : "Create bot"}
            </button>
          </section>
        </form>
      </Sheet>
      {/* A sibling of the form's sheet, because a fixed overlay inside an animated sheet would size to it. */}
      {picking && (
        <FolderSheet
          title="Working folder"
          current={cwd ?? editing?.cwd}
          start={cwd ?? { workspace: true }}
          onClose={() => setPicking(false)}
          onPick={async (path) => {
            setCwd(path);
            return null;
          }}
        />
      )}
    </>
  );
}
