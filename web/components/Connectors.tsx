import { signal } from "@preact/signals";
import { useEffect, useRef, useState } from "preact/hooks";
import type { Connector, ConnectorTool, OAuthProviderInfo, ToolRisk } from "../../src/shared/protocol.ts";
import { relTime } from "../lib/format.ts";
import {
  connectConnector,
  connectorBusy,
  connectorsState,
  disconnectConnector,
  openConnectors,
  patchConnector,
  removeProvider,
  saveProvider,
  showToast,
  testConnector,
} from "../lib/store.ts";
import { CONNECTOR_META } from "../lib/connectors.ts";
import { Collapse } from "./Collapse.tsx";
import { Icon } from "./Icon.tsx";

/** Set to a provider to open its setup section and scroll to it. */
const focusProvider = signal<string | null>(null);

const RISK_GROUPS: { risk: ToolRisk; title: string; note: string }[] = [
  { risk: "read", title: "Reads", note: "Run without asking." },
  { risk: "write", title: "Changes", note: "Follow the permission mode of the conversation." },
  { risk: "sensitive", title: "Sends, deletes, shares", note: "Ask first while the setting above is on." },
];

const STEPS: Record<string, string[]> = {
  google: [
    "In Google Cloud, create an OAuth client of type Web application, and turn on the Gmail, Calendar, and Drive APIs.",
    "Add the redirect URI below to the client's authorized redirect URIs.",
    "Paste the client ID and secret here.",
  ],
  github: [
    "In GitHub developer settings, create an OAuth app.",
    "Set its authorization callback URL to the redirect URI below.",
    "Paste the client ID and a new client secret here.",
  ],
};

function statusOf(c: Connector): { cls: string; short: string; text: string } {
  if (c.status === "connected") return { cls: "done", short: "Connected", text: c.accountLabel ? `Connected as ${c.accountLabel}` : "Connected" };
  if (c.status === "error") return { cls: "error", short: "Reconnect", text: "Needs reconnecting" };
  return { cls: "stopped", short: "Not connected", text: "Not connected" };
}

// ---------------------------------------------------------------- page

export function ConnectorsPage() {
  const { connectors, providers } = connectorsState.value;
  const providerOf = (id: string) => providers.find((p) => p.provider === id);
  return (
    <div class="thread-wrap">
      <div class="thread">
        <div class="col bot-page conn-page">
          <header class="bot-hero">
            <p class="eyebrow">Connectors</p>
            <h2 class="serif-title">Connectors</h2>
            <p class="bot-instr">
              Link your accounts so chats and bots can read mail, check your calendar, find files, and work with repositories. You sign in
              with the provider; the server keeps the access token and never shows it.
            </p>
          </header>

          {connectors.length === 0 && <p class="quiet">No connectors yet. Reload when the server is up to date.</p>}
          <div class="conn-list">
            {connectors.map((c) => (
              <ConnectorCard key={c.id} c={c} provider={providerOf(c.provider)} />
            ))}
          </div>

          {providers.length > 0 && (
            <section class="bot-sec" aria-labelledby="prov-h">
              <div class="bot-sec-head">
                <h3 class="eyebrow" id="prov-h">
                  Provider setup
                </h3>
              </div>
              <p class="set-s">Each provider needs an OAuth client that you register once. Connectors for that provider share it.</p>
              {providers.map((p) => (
                <ProviderCard key={p.provider} p={p} />
              ))}
            </section>
          )}
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- card

function ConnectorCard({ c, provider }: { c: Connector; provider?: OAuthProviderInfo }) {
  const [tools, setTools] = useState(false);
  const busy = connectorBusy.value[c.id];
  const st = statusOf(c);
  const live = c.status !== "disconnected";
  const label = provider?.label ?? (c.provider === "google" ? "Google" : "GitHub");

  const disconnect = () => {
    if (confirm(`Disconnect ${c.name}? This revokes Claude bot's access to the account. You can connect again later.`)) {
      void disconnectConnector(c.id);
    }
  };

  return (
    <article class={`conn-card ${c.status}`} aria-labelledby={`cn-${c.id}`}>
      <header class="conn-head">
        <span class="conn-ico">
          <Icon name={CONNECTOR_META[c.id].icon} size={20} />
        </span>
        <div class="conn-title">
          <h3 class="set-t" id={`cn-${c.id}`}>
            {c.name}
          </h3>
          <p class="set-s">{c.description}</p>
        </div>
      </header>

      <p class="conn-status">
        <span class={`stat ${st.cls}`}>
          <span class="dot" aria-hidden="true" />
          {st.text}
        </span>
        {c.status === "connected" && c.connectedAt && <span class="mono quiet">Since {relTime(c.connectedAt)}</span>}
      </p>
      {c.status === "error" && c.error && (
        <p class="form-err" role="alert">
          {c.error}
        </p>
      )}

      {!c.configured && !live ? (
        <div class="conn-btns">
          <p class="quiet conn-need">Set up {label} first.</p>
          <button type="button" class="btn small" onClick={() => (focusProvider.value = c.provider)}>
            Set up {label}
          </button>
        </div>
      ) : (
        <div class="conn-btns">
          {c.status === "disconnected" && (
            <button type="button" class="btn primary small" disabled={!!busy} onClick={() => void connectConnector(c.id)}>
              {busy === "connect" ? "Opening" : "Connect"}
            </button>
          )}
          {c.status === "error" && (
            <button type="button" class="btn primary small" disabled={!!busy} onClick={() => void connectConnector(c.id)}>
              {busy === "connect" ? "Opening" : "Reconnect"}
            </button>
          )}
          {c.status === "connected" && (
            <>
              <button type="button" class="btn small" disabled={!!busy} onClick={() => void testConnector(c.id)}>
                {busy === "test" ? "Testing" : "Test"}
              </button>
              <button type="button" class="btn small" disabled={!!busy} onClick={() => void connectConnector(c.id)}>
                Reconnect
              </button>
            </>
          )}
          {live && (
            <button type="button" class="btn small danger-text" disabled={!!busy} onClick={disconnect}>
              {busy === "disconnect" ? "Disconnecting" : "Disconnect"}
            </button>
          )}
        </div>
      )}

      {live && (
        <div class="conn-sets">
          <div class="set-row">
            <div>
              <p class="set-t" id={`cn-${c.id}-chat`}>
                Use in chats
              </p>
              <p class="set-s" id={`cn-${c.id}-chat-d`}>
                Ordinary chats can use {c.name}. Each bot has its own list of connectors.
              </p>
            </div>
            <button
              type="button"
              class={`switch ${c.enabledInChats ? "on" : ""}`}
              role="switch"
              aria-checked={c.enabledInChats}
              aria-labelledby={`cn-${c.id}-chat`}
              aria-describedby={`cn-${c.id}-chat-d`}
              disabled={!!busy}
              onClick={() => void patchConnector(c.id, { enabledInChats: !c.enabledInChats })}
            >
              <i />
            </button>
          </div>
          <div class="set-row">
            <div>
              <p class="set-t" id={`cn-${c.id}-ask`}>
                Ask before sending, deleting, or sharing
              </p>
              <p class="set-s" id={`cn-${c.id}-ask-d`}>
                Asks every time, in every permission mode. If you turn this off, bots in Bypass mode send, delete, and share without asking.
              </p>
            </div>
            <button
              type="button"
              class={`switch ${c.confirmSensitive ? "on" : ""}`}
              role="switch"
              aria-checked={c.confirmSensitive}
              aria-labelledby={`cn-${c.id}-ask`}
              aria-describedby={`cn-${c.id}-ask-d`}
              disabled={!!busy}
              onClick={() => void patchConnector(c.id, { confirmSensitive: !c.confirmSensitive })}
            >
              <i />
            </button>
          </div>
        </div>
      )}

      <div class="conn-tools">
        <button type="button" class="link conn-tools-btn" aria-expanded={tools} aria-controls={`cn-${c.id}-tools`} onClick={() => setTools(!tools)}>
          <span class={`chev ${tools ? "open" : ""}`}>
            <Icon name="right" size={14} />
          </span>
          Tools ({c.tools.length})
        </button>
        <Collapse open={tools}>
          <div id={`cn-${c.id}-tools`} class="conn-tool-groups">
            {RISK_GROUPS.map((g) => {
              const list = c.tools.filter((t) => t.risk === g.risk);
              if (list.length === 0) return null;
              return (
                <div key={g.risk} class="conn-tool-group">
                  <p class="eyebrow">
                    {g.title} <span class="num">{list.length}</span>
                  </p>
                  <p class="set-s">{g.note}</p>
                  <ul class="conn-tool-list">
                    {list.map((t) => (
                      <ToolRow key={t.name} t={t} />
                    ))}
                  </ul>
                </div>
              );
            })}
          </div>
        </Collapse>
      </div>
    </article>
  );
}

function ToolRow({ t }: { t: ConnectorTool }) {
  return (
    <li>
      <span class="mono conn-tool-name">{t.name}</span>
      <span class="conn-tool-desc">{t.description}</span>
    </li>
  );
}

// ---------------------------------------------------------------- provider setup

function ProviderCard({ p }: { p: OAuthProviderInfo }) {
  const [open, setOpen] = useState(!p.configured);
  const [id, setId] = useState("");
  const [secret, setSecret] = useState("");
  const ref = useRef<HTMLElement>(null);
  const busy = connectorBusy.value[p.provider];

  useEffect(() => {
    if (focusProvider.value === p.provider) {
      focusProvider.value = null;
      setOpen(true);
      ref.current?.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  }, [focusProvider.value]);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(p.redirectUri);
      showToast("Redirect URI copied.");
    } catch {
      showToast("Couldn't copy. Select the address and copy it by hand.", "error");
    }
  };

  const submit = async (e: Event) => {
    e.preventDefault();
    if (await saveProvider(p.provider, id.trim(), secret.trim())) {
      setId("");
      setSecret("");
      showToast(`${p.label} client saved.`);
    }
  };

  const statusText = !p.configured ? "Not set up" : p.source === "env" ? "Set on the server" : "Saved here";
  const panel = `prov-${p.provider}-panel`;

  return (
    <section class="prov" id={`prov-${p.provider}`} ref={ref} aria-label={`${p.label} setup`}>
      <button type="button" class="prov-head" aria-expanded={open} aria-controls={panel} onClick={() => setOpen(!open)}>
        <span class="set-t">{p.label}</span>
        <span class={`stat ${p.configured ? "done" : "stopped"}`}>
          <span class="dot" aria-hidden="true" />
          {statusText}
        </span>
        <span class={`chev ${open ? "open" : ""}`}>
          <Icon name="right" size={16} />
        </span>
      </button>
      <Collapse open={open}>
        <div class="prov-body" id={panel}>
          {p.configured && p.clientId && (
            <p class="set-s">
              Client ID <span class="mono prov-val">{p.clientId}</span>
            </p>
          )}
          {p.source === "env" ? (
            <p class="set-s">The server's environment sets this client, so you can't change it here.</p>
          ) : (
            <>
              <ol class="prov-steps">
                {STEPS[p.provider]?.map((s) => (
                  <li key={s}>{s}</li>
                ))}
              </ol>
              <p class="eyebrow">Redirect URI</p>
              <div class="prov-uri">
                <code class="mono">{p.redirectUri}</code>
                <button type="button" class="iconbtn" aria-label="Copy the redirect URI" onClick={() => void copy()}>
                  <Icon name="copy" size={18} />
                </button>
              </div>
              <a class="link" href={p.setupUrl} target="_blank" rel="noopener noreferrer">
                Open {p.label} setup
              </a>
              <form class="prov-form" onSubmit={submit}>
                <label class="eyebrow" for={`pv-${p.provider}-id`}>
                  Client ID
                </label>
                <input
                  id={`pv-${p.provider}-id`}
                  class="field"
                  required
                  value={id}
                  placeholder={p.clientId ?? ""}
                  autocomplete="off"
                  autocapitalize="off"
                  spellcheck={false}
                  onInput={(e) => setId((e.target as HTMLInputElement).value)}
                />
                <label class="eyebrow" for={`pv-${p.provider}-secret`}>
                  Client secret
                </label>
                <input
                  id={`pv-${p.provider}-secret`}
                  class="field"
                  type="password"
                  required
                  value={secret}
                  autocomplete="off"
                  onInput={(e) => setSecret((e.target as HTMLInputElement).value)}
                />
                <div class="bot-actions">
                  <button type="submit" class="btn primary small" disabled={!!busy || !id.trim() || !secret.trim()}>
                    {busy === "save" ? "Saving" : p.configured ? "Replace client" : "Save client"}
                  </button>
                  {p.source === "ui" && (
                    <button
                      type="button"
                      class="btn small danger-text"
                      disabled={!!busy}
                      onClick={() => {
                        if (confirm(`Remove the saved ${p.label} client? Connected accounts stop working until you add a client again.`)) {
                          void removeProvider(p.provider);
                        }
                      }}
                    >
                      Remove saved client
                    </button>
                  )}
                </div>
              </form>
            </>
          )}
          {p.source === "env" && (
            <>
              <p class="eyebrow">Redirect URI</p>
              <div class="prov-uri">
                <code class="mono">{p.redirectUri}</code>
                <button type="button" class="iconbtn" aria-label="Copy the redirect URI" onClick={() => void copy()}>
                  <Icon name="copy" size={18} />
                </button>
              </div>
            </>
          )}
        </div>
      </Collapse>
    </section>
  );
}
