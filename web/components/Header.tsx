import type { ComponentChildren } from "preact";
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import type { Account, AccountState, Conversation, EffortLevel, ModelOption, PermissionMode } from "../../src/shared/protocol.ts";
import { fmtClock, pct } from "../lib/format.ts";
import {
  accounts,
  activeAccount,
  activeBot,
  connState,
  closeView,
  filesView,
  conversations,
  folderOpen,
  pendingCwd,
  connectorsView,
  connectorsState,
  mcpServers,
  mcpView,
  contextOpen,
  openBot,
  openConnectors,
  openMcp,
  setConversationTools,
  showToast,
  setPermissionMode,
  loadModels,
  models,
  newConversation,
  setEffort,
  setModel,
  setThinkingDisplay,
  settingsOpen,
  sidebarOpen,
  switchAccount,
} from "../lib/store.ts";
import { BotAvatar } from "./BotAvatar.tsx";
import { Icon } from "./Icon.tsx";
import { UsageButton } from "./UsageMeter.tsx";
import { useMedia } from "./hooks.ts";
import { resetOf } from "./Quota.tsx";
import { effortLabel } from "../lib/timeline.ts";
import { terminalView } from "../lib/terminal.ts";
import { computerView } from "../lib/computer.ts";
import { shortPath, tildePath } from "../lib/folders.ts";
import { connectedConnectors, hasCustomTools, loadedConnectorIds, loadedServerIds, toggled, usableServers } from "../lib/tools.ts";

function Pop({
  label,
  trigger,
  title,
  children,
}: {
  label: string;
  trigger: ComponentChildren;
  title: string;
  children: (close: () => void) => ComponentChildren;
}) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ top: number; left: number; maxH: number } | null>(null);
  const btn = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const wide = useMedia("(min-width: 720px)");

  const close = (refocus = true) => {
    setOpen(false);
    setPos(null);
    if (refocus) btn.current?.focus();
  };

  // Anchor the menu to the trigger with fixed coordinates, so no ancestor's overflow or
  // stacking context can clip it, and keep it inside the viewport.
  useLayoutEffect(() => {
    if (!open || !wide || !btn.current || !panel.current) return;
    const b = btn.current.getBoundingClientRect();
    const w = panel.current.offsetWidth;
    const h = panel.current.scrollHeight;
    const below = window.innerHeight - b.bottom - 16;
    const above = b.top - 16;
    const left = Math.round(Math.max(8, Math.min(b.left - 8, window.innerWidth - w - 8)));
    let top: number;
    let maxH: number;
    if (h <= below || below >= above) {
      top = b.bottom + 8;
      maxH = Math.min(below, 600);
    } else {
      maxH = Math.min(above, 600);
      top = b.top - 8 - Math.min(h, maxH);
    }
    top = Math.round(top);
    if (!pos || pos.top !== top || pos.left !== left || pos.maxH !== maxH) setPos({ top, left, maxH });
  });

  const visible = open && (!wide || pos !== null);
  useEffect(() => {
    if (!open) return;
    const onResize = () => close(false);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [open]);

  // Focus the current choice once the menu is on screen (hidden elements can't take focus).
  useEffect(() => {
    if (!visible) return;
    const items = panel.current?.querySelectorAll<HTMLElement>('[role^="menuitem"]:not(:disabled)');
    const checked = panel.current?.querySelector<HTMLElement>('[aria-checked="true"]:not(:disabled)');
    (checked ?? items?.[0] ?? panel.current)?.focus({ preventScroll: true });
  }, [visible]);

  const onKey = (e: KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      close();
      return;
    }
    if (e.key === "Tab") {
      close(false);
      return;
    }
    const keys = ["ArrowDown", "ArrowUp", "ArrowRight", "ArrowLeft", "Home", "End"];
    if (!keys.includes(e.key)) return;
    const items = Array.from(panel.current?.querySelectorAll<HTMLElement>('[role^="menuitem"]:not(:disabled)') ?? []);
    if (!items.length) return;
    e.preventDefault();
    const i = items.indexOf(document.activeElement as HTMLElement);
    let n = i;
    if (e.key === "ArrowDown" || e.key === "ArrowRight") n = i < 0 ? 0 : (i + 1) % items.length;
    else if (e.key === "ArrowUp" || e.key === "ArrowLeft") n = i <= 0 ? items.length - 1 : i - 1;
    else if (e.key === "Home") n = 0;
    else n = items.length - 1;
    items[n]?.focus();
  };

  const style = wide && pos ? { top: `${pos.top}px`, left: `${pos.left}px`, maxHeight: `${pos.maxH}px` } : wide ? { visibility: "hidden" as const, top: "0px", left: "0px" } : undefined;

  return (
    <div class="pop-wrap">
      <button
        type="button"
        class="chip"
        ref={btn}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={label}
        onClick={() => (open ? close(false) : setOpen(true))}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown" && !open) {
            e.preventDefault();
            setOpen(true);
          }
        }}
      >
        {trigger}
      </button>
      {open && (
        <>
          <div class="scrim pop-scrim" onClick={() => close(false)} />
          <div class="pop" role="menu" aria-label={title} tabIndex={-1} ref={panel} style={style} onKeyDown={onKey}>
            <p class="eyebrow pop-title">{title}</p>
            {children(close)}
          </div>
        </>
      )}
    </div>
  );
}

function matches(o: ModelOption, m: string) {
  return o.value === m || o.resolved === m;
}

const EFFORTS: EffortLevel[] = ["low", "medium", "high", "xhigh", "max"];

function ModelPicker({ conv }: { conv: Conversation }) {
  const list = models.value[conv.account];
  const [more, setMore] = useState(false);
  useEffect(() => {
    void loadModels(conv.account);
  }, [conv.account]);
  const current = list?.find((o) => matches(o, conv.model));
  const featured = list?.filter((o) => o.featured) ?? [];
  const rest = list?.filter((o) => !o.featured) ?? [];
  const busy = conv.state === "running" || conv.state === "waiting_approval";
  const levels = EFFORTS.filter((l) => current?.effortLevels.includes(l));
  const name = current?.label ?? conv.model;
  const effortText = levels.length && conv.effort ? effortLabel(conv.effort) : "";
  return (
    <Pop
      label={`Model: ${name}${effortText ? `, ${effortText} effort` : ""}. Change model, effort, or thinking`}
      title="Model"
      trigger={
        <span class="chip-t">
          {name}
          {effortText && <span class="chip-sub"> · {effortText}</span>}
          <Icon name="down" size={14} />
        </span>
      }
    >
      {(close) => (
        <div class="menu">
          {!list && <p class="quiet menu-note">Loading models.</p>}
          {featured.map((o) => (
            <ModelRow key={o.value} o={o} on={matches(o, conv.model)} onPick={() => (setModel(o.value), close())} />
          ))}
          {rest.length > 0 && (
            <>
              <button type="button" role="menuitem" class="menu-row more" aria-expanded={more} onClick={() => setMore(!more)}>
                <span>More models</span>
                <span class="mono muted num">{rest.length}</span>
              </button>
              {more && rest.map((o) => <ModelRow key={o.value} o={o} on={matches(o, conv.model)} onPick={() => (setModel(o.value), close())} />)}
            </>
          )}
          {levels.length > 0 && (
            <div class="menu-sec">
              <p class="eyebrow">Effort</p>
              <div class="seg menu-seg" role="group" aria-label="Effort">
                {[null, ...levels].map((l) => (
                  <button
                    key={l ?? "default"}
                    type="button"
                    role="menuitemradio"
                    aria-checked={conv.effort === l}
                    class={conv.effort === l ? "on" : ""}
                    onClick={() => setEffort(l)}
                  >
                    {effortLabel(l)}
                  </button>
                ))}
              </div>
              <p class="menu-hint">Higher effort thinks longer and costs more of your quota.</p>
            </div>
          )}
          <div class="menu-sec">
            <button
              type="button"
              role="menuitemcheckbox"
              aria-checked={conv.thinkingDisplay === "summarized"}
              class="menu-row toggle"
              onClick={() => setThinkingDisplay(conv.thinkingDisplay === "summarized" ? "omitted" : "summarized")}
            >
              <span class="menu-main">
                <span>Show thinking</span>
                <span class="menu-hint">Summaries of Claude’s reasoning appear above each reply.</span>
              </span>
              <span class={`switch ${conv.thinkingDisplay === "summarized" ? "on" : ""}`} aria-hidden="true">
                <i />
              </span>
            </button>
          </div>
          {busy && <p class="menu-note">Changes apply from the next turn.</p>}
        </div>
      )}
    </Pop>
  );
}

function ModelRow({ o, on, onPick }: { o: ModelOption; on: boolean; onPick: () => void }) {
  return (
    <button type="button" class={`menu-row two ${on ? "on" : ""}`} role="menuitemradio" aria-checked={on} onClick={onPick}>
      <span class="menu-main">
        <span>{o.label}</span>
        {o.description && <span class="menu-hint">{o.description}</span>}
      </span>
      {on && <Icon name="check" size={16} />}
    </button>
  );
}

export const MODES: { value: PermissionMode; label: string; hint: string }[] = [
  { value: "default", label: "Manual", hint: "Asks before each risky command or edit." },
  { value: "acceptEdits", label: "Accept edits", hint: "File edits run without asking. Commands still ask." },
  { value: "auto", label: "Auto", hint: "A classifier allows safe calls and asks only when it’s unsure." },
  { value: "plan", label: "Plan", hint: "Reads and plans only. You approve the plan before any change." },
  { value: "bypassPermissions", label: "Bypass", hint: "Never asks. Only the deny rules (sudo, secrets, the bot’s own code) stop a call." },
];

export const modeLabel = (m: PermissionMode) => MODES.find((x) => x.value === m)?.label ?? m;

function ModePicker({ conv }: { conv: Conversation }) {
  const tone = conv.permissionMode === "bypassPermissions" ? "bad" : conv.permissionMode === "plan" ? "plan" : conv.permissionMode === "default" ? "" : "warm";
  return (
    <Pop
      label={`Permission mode: ${modeLabel(conv.permissionMode)}. Change how tool calls get approved`}
      title="Permissions"
      trigger={
        <span class={`chip-t mode ${tone}`}>
          <Icon name="shield" size={14} />
          {modeLabel(conv.permissionMode)}
          <Icon name="down" size={14} />
        </span>
      }
    >
      {(close) => (
        <div class="menu">
          {MODES.map((m) => {
            const on = conv.permissionMode === m.value;
            return (
              <button
                key={m.value}
                type="button"
                class={`menu-row two ${on ? "on" : ""}`}
                role="menuitemradio"
                aria-checked={on}
                onClick={() => {
                  if (!on) setPermissionMode(m.value);
                  close();
                }}
              >
                <span class="menu-main">
                  <span class={m.value === "bypassPermissions" ? "mode-danger" : ""}>{m.label}</span>
                  <span class="menu-hint">{m.hint}</span>
                </span>
                {on && <Icon name="check" size={16} />}
              </button>
            );
          })}
          <p class="menu-note">Applies from the next tool call. If an account doesn’t offer a mode, the thread says so.</p>
        </div>
      )}
    </Pop>
  );
}

/** Which MCP servers and connectors a chat loads. Fewer tools mean less context spent on tool definitions. */
function ToolsPicker({ conv }: { conv: Conversation }) {
  const [saving, setSaving] = useState(false);
  const servers = usableServers(mcpServers.value);
  const connectors = connectedConnectors(connectorsState.value.connectors);
  const onServers = loadedServerIds(conv, mcpServers.value);
  const onConnectors = loadedConnectorIds(conv, connectorsState.value.connectors);
  const count = onServers.length + onConnectors.length;
  const busy = conv.state === "running" || conv.state === "waiting_approval";
  const custom = hasCustomTools(conv);
  const nothing = servers.length === 0 && connectors.length === 0;

  const save = async (patch: Parameters<typeof setConversationTools>[1]) => {
    if (saving || busy) return;
    setSaving(true);
    const error = await setConversationTools(conv.id, patch);
    setSaving(false);
    if (error) showToast(`Couldn't change the tools. ${error}`, "error");
  };

  return (
    <Pop
      label={`Tools: ${count} ${count === 1 ? "server" : "servers"} loaded${custom ? "" : ", defaults"}. Choose the MCP servers and connectors this chat uses`}
      title="Tools"
      trigger={
        <span class={`chip-t tools${custom ? " custom" : ""}`}>
          <Icon name="plug" size={14} />
          Tools
          <span class="mono num chip-sub"> {count}</span>
          <Icon name="down" size={14} />
        </span>
      }
    >
      {(close) => (
        <div class="menu">
          {servers.length > 0 && (
            <div class="menu-sec first">
              <p class="eyebrow">MCP servers</p>
              {servers.map((s) => {
                const on = onServers.includes(s.id);
                return (
                  <button
                    key={s.id}
                    type="button"
                    role="menuitemcheckbox"
                    aria-checked={on}
                    class="menu-row toggle"
                    disabled={busy || saving}
                    onClick={() => void save({ mcpServers: toggled(onServers, s.id) })}
                  >
                    <span class="menu-main">
                      <span>{s.label}</span>
                      <span class="menu-hint">{s.tools.length > 0 ? `${s.tools.length} ${s.tools.length === 1 ? "tool" : "tools"}` : "Tools not listed yet"}</span>
                    </span>
                    <span class={`switch ${on ? "on" : ""}`} aria-hidden="true">
                      <i />
                    </span>
                  </button>
                );
              })}
            </div>
          )}
          {connectors.length > 0 && (
            <div class={`menu-sec${servers.length === 0 ? " first" : ""}`}>
              <p class="eyebrow">Connectors</p>
              {connectors.map((c) => {
                const on = onConnectors.includes(c.id);
                return (
                  <button
                    key={c.id}
                    type="button"
                    role="menuitemcheckbox"
                    aria-checked={on}
                    class="menu-row toggle"
                    disabled={busy || saving}
                    onClick={() => void save({ connectors: toggled(onConnectors, c.id) })}
                  >
                    <span class="menu-main">
                      <span>{c.name}</span>
                      <span class="menu-hint">{c.accountLabel ?? "Connected"}</span>
                    </span>
                    <span class={`switch ${on ? "on" : ""}`} aria-hidden="true">
                      <i />
                    </span>
                  </button>
                );
              })}
            </div>
          )}
          {nothing && <p class="menu-note">No MCP servers or connectors are ready. Add one, then choose it here.</p>}
          <div class="menu-sec">
            <button
              type="button"
              role="menuitem"
              class="menu-row"
              disabled={!custom || busy || saving}
              onClick={() => void save({ mcpServers: null, connectors: null })}
            >
              <span class="menu-main">
                <span>Use defaults</span>
                <span class="menu-hint">Load what each server and connector has on for chats.</span>
              </span>
            </button>
            <button type="button" role="menuitem" class="menu-row" onClick={() => (close(), openMcp())}>
              Manage MCP servers
            </button>
            <button type="button" role="menuitem" class="menu-row" onClick={() => (close(), openConnectors())}>
              Manage connectors
            </button>
          </div>
          <p class="menu-note">{busy ? "Stop the current turn to change tools." : "Changes apply from your next message. Claude keeps the conversation."}</p>
        </div>
      )}
    </Pop>
  );
}

export function fmtTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1)}M`;
  if (n >= 1000) return `${(n / 1000).toFixed(n >= 100_000 ? 0 : 1)}k`;
  return String(n);
}

function ContextChip({ conv }: { conv: Conversation }) {
  const c = conv.context;
  const p = c ? Math.max(0, Math.round(c.percentage)) : 0;
  const tone = p >= 85 ? "rejected" : p >= 65 ? "allowed_warning" : "allowed";
  return (
    <button
      type="button"
      class={`chip ctx-chip meter ${tone}`}
      onClick={() => (contextOpen.value = true)}
      aria-label={c ? `Context ${p}% used, ${fmtTokens(c.totalTokens)} of ${fmtTokens(c.maxTokens)} tokens. Show breakdown` : "Context usage. Show breakdown"}
    >
      <span class="mono meter-l">CTX</span>
      <span class="meter-bar" aria-hidden="true">
        <i style={{ width: `${c ? Math.max(2, Math.min(100, p)) : 0}%` }} />
      </span>
      <span class="mono num meter-v">{c ? `${p}%` : "–"}</span>
    </button>
  );
}

export function acctTone(a: Account): string {
  return a === "personal" ? "plum" : "sage";
}

function statusLine(a: AccountState): string {
  if (a.status === "rejected") {
    const r = resetOf(a);
    return `Quota reached${r ? `. Resets at ${fmtClock(r)}` : ""}`;
  }
  const fh = a.windows.five_hour;
  const sd = a.windows.seven_day;
  const parts = [];
  if (fh) parts.push(`5 h ${pct(fh.utilization)}`);
  if (sd) parts.push(`7 d ${pct(sd.utilization)}`);
  const head = a.status === "allowed_warning" ? "Running low" : a.status === "allowed" ? "Available" : "Status unknown";
  return parts.length ? `${head} · ${parts.join(" · ")}` : head;
}

function AccountPicker({ conv }: { conv: Conversation }) {
  const acct = activeAccount.value;
  const busy = conv.state === "running" || conv.state === "waiting_approval";
  const label = acct?.label ?? (conv.account === "personal" ? "Personal" : "Work");
  return (
    <Pop
      label={`Account: ${label}. Change account`}
      title="Account"
      trigger={
        <span class={`chip-t acct ${acctTone(conv.account)}`}>
          <span class="dot" aria-hidden="true" />
          {label}
          <Icon name="down" size={14} />
        </span>
      }
    >
      {(close) => (
        <div class="menu">
          {(["personal", "work"] as Account[]).map((k) => {
            const a = accounts.value.find((x) => x.account === k);
            const on = conv.account === k;
            return (
              <button
                key={k}
                type="button"
                class={`menu-row two ${on ? "on" : ""}`}
                role="menuitemradio"
                aria-checked={on}
                disabled={!on && busy}
                onClick={() => {
                  if (!on) switchAccount(k);
                  close();
                }}
              >
                <span class="menu-main">
                  <span class={`acct-name ${acctTone(k)}`}>
                    <span class="dot" aria-hidden="true" />
                    {a?.label ?? (k === "personal" ? "Personal" : "Work")}
                    {a?.plan && <span class="mono muted menu-sub"> {a.plan}</span>}
                  </span>
                  <span class={`mono menu-status ${a?.status === "rejected" ? "bad" : a?.status === "allowed_warning" ? "warn" : ""}`}>
                    {a ? statusLine(a) : "Status unknown"}
                  </span>
                </span>
                {on && <Icon name="check" size={16} />}
              </button>
            );
          })}
          {busy && <p class="menu-note">Stop the current turn to switch accounts.</p>}
        </div>
      )}
    </Pop>
  );
}

/** The working folder. Opens the folder sheet, which Shell renders. Without a chat yet, it sets the folder the next chat starts in. */
function FolderChip({ conv }: { conv: Conversation | null }) {
  const lastChat = conversations.value.filter((c) => c.kind === "chat" && !c.archived).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
  const cwd = conv?.cwd ?? pendingCwd.value ?? lastChat?.cwd ?? null;
  const busy = conv?.state === "running" || conv?.state === "waiting_approval";
  const text = cwd ? shortPath(cwd, 16) : "Folder";
  return (
    <button
      type="button"
      class="chip folder"
      disabled={busy}
      aria-haspopup="dialog"
      aria-label={cwd ? `Working folder: ${tildePath(cwd)}. ${busy ? "Stop the turn to change it" : "Change folder"}` : "Choose a working folder"}
      title={cwd ? tildePath(cwd) : undefined}
      onClick={() => (folderOpen.value = true)}
    >
      <span class="chip-t">
        <Icon name="folder" size={14} />
        <span>{text}</span>
      </span>
    </button>
  );
}

function Meter({ label, w }: { label: string; w?: { utilization: number; status: string; resetsAt?: number } }) {
  if (!w) return null;
  const u = Math.min(1, Math.max(0, w.utilization));
  return (
    <span
      class={`meter ${w.status}`}
      title={`${label} window: ${pct(u)} used${w.resetsAt ? `, resets ${fmtClock(w.resetsAt)}` : ""}`}
      role="img"
      aria-label={`${label} window ${pct(u)} used${w.status === "rejected" ? ", limit reached" : w.status === "allowed_warning" ? ", running low" : ""}`}
    >
      <span class="mono meter-l">{label}</span>
      <span class="meter-bar" aria-hidden="true">
        <i style={{ width: `${Math.max(2, u * 100)}%` }} />
      </span>
      <span class="mono num meter-v">{pct(u)}</span>
    </span>
  );
}

export function Header({ conv }: { conv: Conversation | null }) {
  const acct = activeAccount.value;
  const cs = connState.value;
  const bot = conv && conv.kind !== "chat" ? activeBot.value : null;
  const pageBot = !conv ? activeBot.value : null;
  return (
    <header class="head">
      <div class="head-row">
        <button type="button" class="iconbtn narrow-only" aria-label="Conversations and bots" onClick={() => (sidebarOpen.value = true)}>
          <Icon name="menu" size={22} />
        </button>
        {!conv && !pageBot && (connectorsView.value || mcpView.value || filesView.value || terminalView.value || computerView.value) && (
          <button type="button" class="head-back narrow-only" onClick={closeView} aria-label="Back to the homepage">
            <Icon name="left" size={16} />
            <span class="mono">Home</span>
          </button>
        )}
        {bot && (
          <button type="button" class="head-back" onClick={() => openBot(bot.id)} aria-label={`Back to ${bot.name}`}>
            <Icon name="left" size={16} />
            <BotAvatar seed={bot.avatar} size={20} />
            <span class="mono">{bot.name}</span>
          </button>
        )}
        <h1 class="head-title" title={conv?.title}>
          {conv ? (conv.kind === "bot" ? "Thread" : conv.title || "Untitled") : pageBot ? "Bots" : connectorsView.value ? "Connectors" : mcpView.value ? "MCP servers" : filesView.value ? "Files" : terminalView.value ? "Terminal" : computerView.value ? "Computer" : "Claude bot"}
        </h1>
        <button type="button" class="iconbtn narrow-only" aria-label="New conversation" onClick={() => void newConversation()}>
          <Icon name="plus" size={22} />
        </button>
        <UsageButton onOpen={() => (settingsOpen.value = true)} />
      </div>
      <div class="head-strip">
        {conv && (
          <>
            <AccountPicker conv={conv} />
            <ModelPicker conv={conv} />
            <ModePicker conv={conv} />
            {conv.kind !== "run" && <FolderChip conv={conv} />}
            {conv.kind === "chat" && <ToolsPicker conv={conv} />}
            <ContextChip conv={conv} />
            {acct && (
              <span class="meters">
                <Meter label="5H" w={acct.windows.five_hour} />
                <Meter label="7D" w={acct.windows.seven_day} />
              </span>
            )}
          </>
        )}
        {!conv && !pageBot && !connectorsView.value && !mcpView.value && !terminalView.value && !computerView.value && <FolderChip conv={null} />}
        <span class={`conn mono ${cs}`} role="status">
          <span class="dot" aria-hidden="true" />
          <span class="conn-t">{cs === "open" ? "Live" : cs === "connecting" ? "Connecting" : "Offline"}</span>
        </span>
      </div>
      {conv?.state === "running" && <div class="progress" role="presentation" />}
    </header>
  );
}
