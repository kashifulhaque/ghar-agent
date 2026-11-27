import { signal } from "@preact/signals";
import { useState } from "preact/hooks";
import type { McpAuth, McpServer, McpServerInput, McpToolInfo, McpTransport } from "../../src/shared/protocol.ts";
import { relTime } from "../lib/format.ts";
import {
  checkMcpServer,
  connectMcpServer,
  createMcpServer,
  deleteMcpServer,
  mcpStatus,
  setMcpToolApproval,
  updateMcpServer,
} from "../lib/mcp.ts";
import { mcpBusy, mcpServers } from "../lib/store.ts";
import { Collapse } from "./Collapse.tsx";
import { Icon } from "./Icon.tsx";
import { McpMarketplace } from "./McpMarketplace.tsx";
import { Sheet } from "./Sheet.tsx";

/** "new" opens the add sheet, a server ID opens the edit sheet. */
const mcpForm = signal<string | null>(null);

/** "installed" lists the servers you've added. "browse" is the marketplace. */
const mcpTab = signal<"installed" | "browse">("installed");

const TRANSPORTS: { value: McpTransport; label: string }[] = [
  { value: "http", label: "Streamable HTTP" },
  { value: "sse", label: "SSE" },
  { value: "stdio", label: "Command" },
];
const AUTHS: { value: McpAuth; label: string }[] = [
  { value: "none", label: "None" },
  { value: "headers", label: "Headers" },
  { value: "oauth", label: "OAuth" },
];

// ---------------------------------------------------------------- page

export function McpPage() {
  const list = mcpServers.value;
  return (
    <div class="thread-wrap">
      <div class="thread">
        <div class="col bot-page conn-page">
          <header class="bot-hero">
            <p class="eyebrow">MCP servers</p>
            <h2 class="serif-title">MCP servers</h2>
            <p class="bot-instr">
              Add any Model Context Protocol server, and chats and bots get its tools. A server can be a remote address or a command that
              runs on this server. Treat what a server returns as untrusted: Claude is told not to follow instructions in it.
            </p>
            <div class="bot-actions">
              <button type="button" class="btn primary small" onClick={() => (mcpForm.value = "new")}>
                <Icon name="plus" size={16} /> Add server
              </button>
            </div>
          </header>

          <div class="seg mkt-tabs" role="tablist" aria-label="MCP servers">
            <button type="button" role="tab" aria-selected={mcpTab.value === "installed"} class={mcpTab.value === "installed" ? "on" : ""} onClick={() => (mcpTab.value = "installed")}>
              Added{list.length > 0 ? ` (${list.length})` : ""}
            </button>
            <button type="button" role="tab" aria-selected={mcpTab.value === "browse"} class={mcpTab.value === "browse" ? "on" : ""} onClick={() => (mcpTab.value = "browse")}>
              Marketplace
            </button>
          </div>

          {mcpTab.value === "browse" ? (
            <McpMarketplace />
          ) : (
            <>
              {list.length === 0 && (
                <p class="quiet">
                  No MCP servers yet.{" "}
                  <button type="button" class="link" onClick={() => (mcpTab.value = "browse")}>
                    Browse the marketplace
                  </button>{" "}
                  or add one by hand.
                </p>
              )}
              <div class="conn-list">
                {list.map((s) => (
                  <McpCard key={s.id} s={s} />
                ))}
              </div>
            </>
          )}
        </div>
      </div>
      {mcpForm.value && <McpFormSheet />}
    </div>
  );
}

// ---------------------------------------------------------------- card

function McpCard({ s }: { s: McpServer }) {
  const [tools, setTools] = useState(false);
  const busy = mcpBusy.value[s.id];
  const st = mcpStatus(s);
  const where = s.transport === "stdio" ? [s.command, ...s.args].join(" ") : s.url;
  const bad = s.status === "error" || s.status === "needs_auth";

  const remove = () => {
    if (confirm(`Delete ${s.label}? Chats and bots lose its tools.${s.auth === "oauth" ? " Its saved sign-in is revoked when the server supports it." : ""}`)) {
      void deleteMcpServer(s.id);
    }
  };

  return (
    <article class={`conn-card ${bad ? "error" : ""}`} aria-labelledby={`mc-${s.id}`}>
      <header class="conn-head">
        <span class="conn-ico">
          <Icon name="plug" size={20} />
        </span>
        <div class="conn-title">
          <h3 class="set-t" id={`mc-${s.id}`}>
            {s.label}
          </h3>
          <p class="set-s mono mcp-where">{where}</p>
        </div>
      </header>

      <p class="conn-status">
        <span class={`stat ${st.cls}`}>
          <span class="dot" aria-hidden="true" />
          {st.text}
        </span>
        <span class="mono quiet">mcp__{s.name}__*</span>
        {s.checkedAt && <span class="mono quiet">Checked {relTime(s.checkedAt)}</span>}
      </p>
      {bad && s.error && (
        <p class="form-err" role="alert">
          {s.error}
        </p>
      )}

      <div class="conn-btns">
        {s.auth === "oauth" && (
          <button type="button" class={`btn small ${s.status === "needs_auth" ? "primary" : ""}`} disabled={!!busy} onClick={() => void connectMcpServer(s.id)}>
            {busy === "connect" ? "Opening" : s.status === "needs_auth" ? "Connect" : "Sign in again"}
          </button>
        )}
        <button type="button" class="btn small" disabled={!!busy} onClick={() => void checkMcpServer(s.id)}>
          {busy === "check" ? "Checking" : "Check"}
        </button>
        <button type="button" class="btn small" disabled={!!busy} onClick={() => (mcpForm.value = s.id)}>
          Edit
        </button>
        <button type="button" class="btn small danger-text" disabled={!!busy} onClick={remove}>
          {busy === "delete" ? "Deleting" : "Delete"}
        </button>
      </div>

      <div class="conn-sets">
        <div class="set-row">
          <div>
            <p class="set-t" id={`mc-${s.id}-chat`}>
              Use in chats
            </p>
            <p class="set-s" id={`mc-${s.id}-chat-d`}>
              Ordinary chats get this server's tools. Each bot has its own list of servers.
            </p>
          </div>
          <button
            type="button"
            class={`switch ${s.enabledInChats ? "on" : ""}`}
            role="switch"
            aria-checked={s.enabledInChats}
            aria-labelledby={`mc-${s.id}-chat`}
            aria-describedby={`mc-${s.id}-chat-d`}
            disabled={!!busy}
            onClick={() => void updateMcpServer(s.id, { enabledInChats: !s.enabledInChats })}
          >
            <i />
          </button>
        </div>
        <div class="set-row">
          <div>
            <p class="set-t" id={`mc-${s.id}-on`}>
              Enabled
            </p>
            <p class="set-s" id={`mc-${s.id}-on-d`}>
              When off, the server never loads, in chats or in bots.
            </p>
          </div>
          <button
            type="button"
            class={`switch ${s.enabled ? "on" : ""}`}
            role="switch"
            aria-checked={s.enabled}
            aria-labelledby={`mc-${s.id}-on`}
            aria-describedby={`mc-${s.id}-on-d`}
            disabled={!!busy}
            onClick={() => void updateMcpServer(s.id, { enabled: !s.enabled })}
          >
            <i />
          </button>
        </div>
      </div>

      <div class="conn-tools">
        <button type="button" class="link conn-tools-btn" aria-expanded={tools} aria-controls={`mc-${s.id}-tools`} onClick={() => setTools(!tools)}>
          <span class={`chev ${tools ? "open" : ""}`}>
            <Icon name="right" size={14} />
          </span>
          Tools ({s.tools.length})
        </button>
        <Collapse open={tools}>
          <div id={`mc-${s.id}-tools`} class="conn-tool-groups">
            {s.tools.length === 0 ? (
              <p class="set-s">No tools yet. Select Check to list them.</p>
            ) : (
              <>
                <p class="set-s">Other tools follow the permission mode of the conversation. Turn on Run without asking only for tools you trust.</p>
                <ul class="conn-tool-list">
                  {s.tools.map((t) => (
                    <McpToolRow key={t.name} server={s} t={t} busy={!!busy} />
                  ))}
                </ul>
              </>
            )}
          </div>
        </Collapse>
      </div>
    </article>
  );
}

function McpToolRow({ server, t, busy }: { server: McpServer; t: McpToolInfo; busy: boolean }) {
  const label = `mt-${server.id}-${t.name}`;
  return (
    <li class="mcp-tool">
      <div class="mcp-tool-text">
        <span class="mono conn-tool-name">{t.name}</span>
        {t.description && <span class="conn-tool-desc">{t.description}</span>}
      </div>
      <div class="mcp-tool-sw">
        <span class="set-s" id={label}>
          Run without asking
        </span>
        <button
          type="button"
          class={`switch ${t.autoApprove ? "on" : ""}`}
          role="switch"
          aria-checked={t.autoApprove}
          aria-labelledby={label}
          disabled={busy}
          onClick={() => void setMcpToolApproval(server.id, t.name, !t.autoApprove)}
        >
          <i />
        </button>
      </div>
    </li>
  );
}

// ---------------------------------------------------------------- name and value editor

/**
 * Edits names and values without showing stored values. `edits` holds only what changes: a string sets
 * or replaces a value, and null removes the name.
 */
function KeyValueEditor({
  id,
  title,
  hint,
  saved,
  edits,
  onChange,
  namePlaceholder,
}: {
  id: string;
  title: string;
  hint: string;
  saved: string[];
  edits: Record<string, string | null>;
  onChange: (next: Record<string, string | null>) => void;
  namePlaceholder: string;
}) {
  const [name, setName] = useState("");
  const [value, setValue] = useState("");
  const added = Object.entries(edits)
    .filter(([k, v]) => v !== null && !saved.includes(k))
    .map(([k]) => k);
  const names = [...saved, ...added];

  const set = (k: string, v: string | null) => onChange({ ...edits, [k]: v });
  const drop = (k: string) => {
    const next = { ...edits };
    delete next[k];
    onChange(next);
  };
  const add = () => {
    const n = name.trim();
    if (!n || !value) return;
    set(n, value);
    setName("");
    setValue("");
  };

  return (
    <div class="kv" role="group" aria-labelledby={`${id}-l`}>
      <p class="eyebrow" id={`${id}-l`}>
        {title}
      </p>
      {names.length > 0 && (
        <ul class="kv-list">
          {names.map((k) => {
            const isSaved = saved.includes(k);
            const edit = edits[k];
            return (
              <li key={k} class="kv-row">
                <span class="mono kv-name">{k}</span>
                {edit === null ? (
                  <>
                    <span class="quiet kv-note">Will be removed</span>
                    <button type="button" class="link" onClick={() => drop(k)}>
                      Undo
                    </button>
                  </>
                ) : typeof edit === "string" ? (
                  <>
                    <input
                      class="field kv-val"
                      type="password"
                      aria-label={`New value for ${k}`}
                      placeholder="New value"
                      value={edit}
                      autocomplete="off"
                      onInput={(e) => set(k, (e.target as HTMLInputElement).value)}
                    />
                    <button type="button" class="link" onClick={() => drop(k)}>
                      {isSaved ? "Keep old" : "Remove"}
                    </button>
                  </>
                ) : (
                  <>
                    <span class="quiet kv-note">Value saved</span>
                    <button type="button" class="link" aria-label={`Change ${k}`} onClick={() => set(k, "")}>
                      Change
                    </button>
                    <button type="button" class="link danger-text" aria-label={`Remove ${k}`} onClick={() => set(k, null)}>
                      Remove
                    </button>
                  </>
                )}
              </li>
            );
          })}
        </ul>
      )}
      <div class="kv-add">
        <input
          class="field"
          aria-label={`${title} name`}
          placeholder={namePlaceholder}
          value={name}
          autocomplete="off"
          autocapitalize="off"
          spellcheck={false}
          onInput={(e) => setName((e.target as HTMLInputElement).value)}
        />
        <input
          class="field"
          type="password"
          aria-label={`${title} value`}
          placeholder="Value"
          value={value}
          autocomplete="off"
          onInput={(e) => setValue((e.target as HTMLInputElement).value)}
        />
        <button type="button" class="btn small" disabled={!name.trim() || !value} onClick={add}>
          Add
        </button>
      </div>
      <p class="set-s">{hint}</p>
    </div>
  );
}

// ---------------------------------------------------------------- add and edit sheet

function McpFormSheet() {
  const id = mcpForm.value;
  const editing = id && id !== "new" ? mcpServers.value.find((s) => s.id === id) : undefined;
  const [label, setLabel] = useState(editing?.label ?? "");
  const [name, setName] = useState(editing?.name ?? "");
  const [transport, setTransport] = useState<McpTransport>(editing?.transport ?? "http");
  const [url, setUrl] = useState(editing?.url ?? "");
  const [command, setCommand] = useState(editing?.command ?? "");
  const [args, setArgs] = useState((editing?.args ?? []).join("\n"));
  const [auth, setAuth] = useState<McpAuth>(editing?.auth ?? "none");
  const [headers, setHeaders] = useState<Record<string, string | null>>({});
  const [env, setEnv] = useState<Record<string, string | null>>({});
  const [inChats, setInChats] = useState(editing?.enabledInChats ?? true);
  const [enabled, setEnabled] = useState(editing?.enabled ?? true);
  const busy = !!mcpBusy.value[editing?.id ?? "new"];
  const close = () => (mcpForm.value = null);
  const remote = transport !== "stdio";

  const submit = async (e: Event) => {
    e.preventDefault();
    // A value left empty after Change means "keep the old one".
    const clean = (m: Record<string, string | null>) => Object.fromEntries(Object.entries(m).filter(([, v]) => v !== ""));
    const headerEdits = clean(headers);
    const envEdits = clean(env);
    const input: McpServerInput = {
      label: label.trim(),
      transport,
      enabledInChats: inChats,
      enabled,
      ...(name.trim() && name.trim() !== editing?.name && { name: name.trim() }),
      ...(remote ? { url: url.trim(), auth } : { command: command.trim(), args: args.split("\n").map((a) => a.trimEnd()).filter(Boolean) }),
      ...(remote && auth === "headers" && Object.keys(headerEdits).length > 0 && { headers: headerEdits }),
      ...(!remote && Object.keys(envEdits).length > 0 && { env: envEdits }),
    };
    const saved = editing ? await updateMcpServer(editing.id, input) : await createMcpServer(input);
    if (saved) close();
  };

  return (
    <Sheet title={editing ? `Edit ${editing.label}` : "Add an MCP server"} onClose={close}>
      <form class="bot-form" onSubmit={submit}>
        <section class="set">
          <label class="eyebrow" for="mf-label">
            Label
          </label>
          <input id="mf-label" class="field" required maxLength={60} value={label} placeholder="Notes" onInput={(e) => setLabel((e.target as HTMLInputElement).value)} />
          <label class="eyebrow" for="mf-name">
            Name
          </label>
          <input
            id="mf-name"
            class="field mono"
            maxLength={40}
            value={name}
            placeholder="Made from the label"
            autocomplete="off"
            autocapitalize="off"
            spellcheck={false}
            onInput={(e) => setName((e.target as HTMLInputElement).value)}
          />
          <p class="set-s">
            Tools appear as <span class="mono">mcp__{name.trim() || "name"}__tool</span>. Use lowercase letters, numbers, hyphens, and underscores.
          </p>
        </section>

        <section class="set">
          <p class="eyebrow">Connection</p>
          <div class="seg" role="radiogroup" aria-label="Transport">
            {TRANSPORTS.map((t) => (
              <button key={t.value} type="button" role="radio" aria-checked={transport === t.value} class={transport === t.value ? "on" : ""} onClick={() => setTransport(t.value)}>
                {t.label}
              </button>
            ))}
          </div>
          {remote ? (
            <>
              <label class="eyebrow" for="mf-url">
                URL
              </label>
              <input
                id="mf-url"
                class="field"
                type="url"
                required
                value={url}
                placeholder="https://example.com/mcp"
                autocomplete="off"
                autocapitalize="off"
                spellcheck={false}
                onInput={(e) => setUrl((e.target as HTMLInputElement).value)}
              />
              <p class="set-s">Use https. Plain http works only for localhost. Put API keys in headers, not in the URL.</p>
            </>
          ) : (
            <>
              <label class="eyebrow" for="mf-cmd">
                Command
              </label>
              <input
                id="mf-cmd"
                class="field mono"
                required
                value={command}
                placeholder="npx"
                autocomplete="off"
                autocapitalize="off"
                spellcheck={false}
                onInput={(e) => setCommand((e.target as HTMLInputElement).value)}
              />
              <label class="eyebrow" for="mf-args">
                Arguments
              </label>
              <textarea
                id="mf-args"
                class="field mono"
                rows={3}
                value={args}
                placeholder={"-y\n@example/mcp-server"}
                autocapitalize="off"
                spellcheck={false}
                onInput={(e) => setArgs((e.target as HTMLTextAreaElement).value)}
              />
              <p class="set-s">One argument per line. The command runs on this server, with your permissions.</p>
            </>
          )}
        </section>

        {remote && (
          <section class="set">
            <p class="eyebrow">Authentication</p>
            <div class="seg" role="radiogroup" aria-label="Authentication">
              {AUTHS.map((a) => (
                <button key={a.value} type="button" role="radio" aria-checked={auth === a.value} class={auth === a.value ? "on" : ""} onClick={() => setAuth(a.value)}>
                  {a.label}
                </button>
              ))}
            </div>
            {auth === "headers" && (
              <KeyValueEditor
                id="mf-h"
                title="Headers"
                hint="For example, Authorization with Bearer and your key. Saved values stay on the server and are never shown."
                saved={editing?.auth === "headers" ? editing.headerNames : []}
                edits={headers}
                onChange={setHeaders}
                namePlaceholder="Authorization"
              />
            )}
            {auth === "oauth" && (
              <p class="set-s">
                Save the server, then select Connect on its card to sign in. The server must support dynamic client registration, and the
                redirect goes through this app's address.
              </p>
            )}
          </section>
        )}

        {!remote && (
          <section class="set">
            <KeyValueEditor
              id="mf-e"
              title="Environment variables"
              hint="Passed to the command. Saved values stay on the server and are never shown."
              saved={editing?.transport === "stdio" ? editing.envNames : []}
              edits={env}
              onChange={setEnv}
              namePlaceholder="API_KEY"
            />
          </section>
        )}

        <section class="set">
          <div class="set-row">
            <div>
              <p class="set-t" id="mf-chat-l">
                Use in chats
              </p>
              <p class="set-s" id="mf-chat-d">
                Ordinary chats get this server's tools. Bots pick their own servers.
              </p>
            </div>
            <button type="button" class={`switch ${inChats ? "on" : ""}`} role="switch" aria-checked={inChats} aria-labelledby="mf-chat-l" aria-describedby="mf-chat-d" onClick={() => setInChats(!inChats)}>
              <i />
            </button>
          </div>
          <div class="set-row">
            <div>
              <p class="set-t" id="mf-on-l">
                Enabled
              </p>
              <p class="set-s" id="mf-on-d">
                When off, the server never loads.
              </p>
            </div>
            <button type="button" class={`switch ${enabled ? "on" : ""}`} role="switch" aria-checked={enabled} aria-labelledby="mf-on-l" aria-describedby="mf-on-d" onClick={() => setEnabled(!enabled)}>
              <i />
            </button>
          </div>
        </section>

        <section class="set">
          <button type="submit" class="btn primary wide" disabled={busy || !label.trim()}>
            {busy ? "Saving and checking" : editing ? "Save" : "Add server"}
          </button>
          <p class="set-s">Saving connects to the server once to list its tools. This can take up to 15 seconds.</p>
        </section>
      </form>
    </Sheet>
  );
}
