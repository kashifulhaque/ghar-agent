import { useMemo, useState } from "preact/hooks";
import type { Conversation } from "../../src/shared/protocol.ts";
import { relTime } from "../lib/format.ts";
import {
  activeId,
  activeBotId,
  bots,
  connectorsView,
  conversations,
  deleteConversation,
  filesView,
  mcpView,
  nav,
  openComputer,
  openFiles,
  openHome,
  newConversation,
  patchConversation,
  pending,
  refreshAll,
  selectConversation,
  showArchived,
} from "../lib/store.ts";
import { computerState, computerView, isTransition, POWER_LABEL } from "../lib/computer.ts";
import { terminalView } from "../lib/terminal.ts";
import { BotList } from "./Bots.tsx";
import { Icon } from "./Icon.tsx";

/** The sidebar: chats or bots, with a switch between them. */
export function ConversationList() {
  const tab = nav.value;
  const needBots = Object.values(pending.value).some((a) => conversations.value.find((c) => c.id === a.conversationId)?.kind !== "chat");
  const atHome = !activeId.value && !activeBotId.value && !connectorsView.value && !mcpView.value && !filesView.value && !terminalView.value && !computerView.value;
  return (
    <div class="clist">
      <div class="side-links">
        <button type="button" class={`side-link${atHome ? " on" : ""}`} aria-current={atHome ? "page" : undefined} onClick={() => openHome()}>
          <Icon name="gauge" size={16} /> Home
        </button>
        <button type="button" class={`side-link${filesView.value ? " on" : ""}`} aria-current={filesView.value ? "page" : undefined} onClick={() => openFiles()}>
          <Icon name="folder" size={16} /> Files
        </button>
        {computerState.value?.enabled && (
          <button type="button" class={`side-link${computerView.value ? " on" : ""}`} aria-current={computerView.value ? "page" : undefined} onClick={() => openComputer()}>
            <Icon name="monitor" size={16} /> Computer
            {computerState.value.power !== "off" && (
              <span class={`side-dot ${computerState.value.power}`} role="img" aria-label={`Computer ${POWER_LABEL[computerState.value.power].toLowerCase()}`} title={`Computer ${POWER_LABEL[computerState.value.power].toLowerCase()}`} data-busy={isTransition(computerState.value.power) || undefined} />
            )}
          </button>
        )}
      </div>
      <div class="seg nav-tabs" role="tablist" aria-label="Sections">
        <button type="button" role="tab" aria-selected={tab === "chats"} class={tab === "chats" ? "on" : ""} onClick={() => (nav.value = "chats")}>
          Chats
        </button>
        <button type="button" role="tab" aria-selected={tab === "bots"} class={tab === "bots" ? "on" : ""} onClick={() => (nav.value = "bots")}>
          Bots
          {bots.value.length > 0 && <span class="nav-count mono num">{bots.value.length}</span>}
          {needBots && <span class="nav-alert" aria-label="A bot needs you" />}
        </button>
      </div>
      {tab === "bots" ? <BotList /> : <ChatList />}
    </div>
  );
}

function ChatList() {
  const [q, setQ] = useState("");
  const [menu, setMenu] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const all = conversations.value;
  const arch = showArchived.value;

  const waiting = useMemo(() => {
    const s = new Set<string>();
    for (const a of Object.values(pending.value)) s.add(a.conversationId);
    return s;
  }, [pending.value]);

  const { pinned, recent } = useMemo(() => {
    const needle = q.trim().toLowerCase();
    const list = all
      .filter((c) => c.kind === "chat")
      .filter((c) => (arch ? c.archived : !c.archived))
      .filter((c) => !needle || c.title.toLowerCase().includes(needle))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return { pinned: list.filter((c) => c.pinned), recent: list.filter((c) => !c.pinned) };
  }, [all, q, arch]);

  const row = (c: Conversation) => (
    <li key={c.id} class={`crow ${c.id === activeId.value ? "on" : ""}`}>
      {renaming === c.id ? (
        <form
          class="crow-rename"
          onSubmit={(e) => {
            e.preventDefault();
            const v = ((e.currentTarget as HTMLFormElement).elements.namedItem("t") as HTMLInputElement).value.trim();
            if (v && v !== c.title) void patchConversation(c.id, { title: v });
            setRenaming(null);
          }}
        >
          <label class="sr-only" for={`rn-${c.id}`}>
            Conversation title
          </label>
          <input
            id={`rn-${c.id}`}
            name="t"
            class="field"
            defaultValue={c.title}
            autoFocus
            onKeyDown={(e) => e.key === "Escape" && setRenaming(null)}
            onFocus={(e) => (e.currentTarget as HTMLInputElement).select()}
          />
          <button type="submit" class="iconbtn" aria-label="Save title">
            <Icon name="check" />
          </button>
        </form>
      ) : (
        <div class="crow-main">
          <button
            type="button"
            class="crow-btn"
            aria-current={c.id === activeId.value ? "true" : undefined}
            onClick={() => selectConversation(c.id)}
          >
            <span class="crow-title">
              {c.pinned && <Icon name="pin" size={13} />}
              {c.title || "Untitled"}
            </span>
            <span class="crow-meta mono">
              {waiting.has(c.id) || c.state === "waiting_approval" ? (
                <span class="stat error">
                  <span class="dot" aria-hidden="true" />
                  Needs you
                </span>
              ) : c.state === "running" ? (
                <span class="stat running">
                  <span class="dot" aria-hidden="true" />
                  Working
                </span>
              ) : c.state === "error" ? (
                <span class="stat error">
                  <span class="dot" aria-hidden="true" />
                  Error
                </span>
              ) : null}
              <span class={`acct-dot ${c.account === "personal" ? "plum" : "sage"}`}>
                <span class="dot" aria-hidden="true" />
                {c.account === "personal" ? "Personal" : "Work"}
              </span>
              <span>{relTime(c.updatedAt)}</span>
            </span>
          </button>
          <button
            type="button"
            class="iconbtn"
            aria-label={`Actions for ${c.title || "Untitled"}`}
            aria-expanded={menu === c.id}
            onClick={() => (setConfirming(null), setMenu(menu === c.id ? null : c.id))}
          >
            <Icon name="more" />
          </button>
        </div>
      )}
      {menu === c.id && renaming !== c.id && confirming === c.id && (
        <div class="crow-confirm" role="alertdialog" aria-label={`Delete ${c.title || "Untitled"}`}>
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
              if (!ok) return;
              setConfirming(null);
              setMenu(null);
            }}
          >
            {deleting ? "Deleting" : "Delete"}
          </button>
          <button type="button" class="btn small" disabled={deleting} onClick={() => setConfirming(null)}>
            Cancel
          </button>
        </div>
      )}
      {menu === c.id && renaming !== c.id && confirming !== c.id && (
        <div class="crow-actions">
          <button type="button" class="link" onClick={() => (void patchConversation(c.id, { pinned: !c.pinned }), setMenu(null))}>
            {c.pinned ? "Unpin" : "Pin"}
          </button>
          <button type="button" class="link" onClick={() => (setRenaming(c.id), setMenu(null))}>
            Rename
          </button>
          <button type="button" class="link" onClick={() => (void patchConversation(c.id, { archived: !c.archived }), setMenu(null))}>
            {c.archived ? "Restore" : "Archive"}
          </button>
          <button type="button" class="link danger-text" onClick={() => setConfirming(c.id)}>
            Delete
          </button>
        </div>
      )}
    </li>
  );

  return (
    <nav class="clist-inner" aria-label="Conversations">
      <div class="clist-top">
        <p class="eyebrow">{arch ? "Archived" : "Conversations"}</p>
        <button type="button" class="btn primary small" onClick={() => void newConversation()}>
          <Icon name="plus" size={16} /> New
        </button>
      </div>
      <div class="search">
        <Icon name="search" size={16} />
        <label class="sr-only" for="csearch">
          Search conversations
        </label>
        <input
          id="csearch"
          type="search"
          class="search-in"
          placeholder="Search"
          value={q}
          onInput={(e) => setQ((e.target as HTMLInputElement).value)}
          autocomplete="off"
        />
      </div>
      <div class="clist-scroll">
        {pinned.length > 0 && (
          <>
            <p class="eyebrow group">Pinned</p>
            <ul class="clist-ul">{pinned.map(row)}</ul>
          </>
        )}
        {recent.length > 0 && (
          <>
            {pinned.length > 0 && <p class="eyebrow group">Recent</p>}
            <ul class="clist-ul">{recent.map(row)}</ul>
          </>
        )}
        {pinned.length + recent.length === 0 && (
          <p class="quiet clist-empty">
            {q ? `Nothing matches “${q}”. Try a shorter word.` : arch ? "Nothing archived." : "No conversations yet. Start one with New."}
          </p>
        )}
      </div>
      <div class="clist-foot">
        <button
          type="button"
          class="link"
          onClick={() => {
            showArchived.value = !arch;
            void refreshAll();
          }}
        >
          {arch ? "Back to conversations" : "Show archived"}
        </button>
      </div>
    </nav>
  );
}
