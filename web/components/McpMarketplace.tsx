import { useEffect, useState } from "preact/hooks";
import type { MarketplaceEntry, MarketplaceField, McpServer } from "../../src/shared/protocol.ts";
import { CATEGORIES, RESERVED_SERVER_NAMES, buildInput, fieldId, freeSlug, initialValues, installedServer, missingRequired } from "../../src/shared/marketplace.ts";
import {
  addFromMarketplace,
  loadMoreMarketplace,
  mktCategory,
  mktError,
  mktInstall,
  mktLoading,
  mktQuery,
  mktResult,
  searchMarketplace,
} from "../lib/marketplace.ts";
import { mcpBusy, mcpServers } from "../lib/store.ts";
import { Icon } from "./Icon.tsx";
import { Sheet } from "./Sheet.tsx";

function authBadge(e: MarketplaceEntry): string {
  if (e.template.auth === "oauth") return "Sign in";
  if (e.fields.some((f) => f.required && f.secret)) return "Key needed";
  if (e.template.auth === "headers") return "Key needed";
  return "No sign-in";
}

function hostOf(url: string | undefined): string {
  try {
    return new URL(url ?? "").host;
  } catch {
    return "the server";
  }
}

// ---------------------------------------------------------------- page section

export function McpMarketplace() {
  useEffect(() => {
    if (!mktResult.value) searchMarketplace();
  }, []);

  const r = mktResult.value;
  const q = mktQuery.value.trim();
  const curated = r?.entries.filter((e) => e.source === "curated") ?? [];
  const registry = r?.entries.filter((e) => e.source === "registry") ?? [];
  const installed = mcpServers.value;

  return (
    <div class="mkt">
      <div class="search mkt-search" role="search">
        <Icon name="search" size={18} />
        <input
          class="search-in"
          type="search"
          inputMode="search"
          aria-label="Search MCP servers"
          placeholder="Search servers, or the MCP registry"
          autocomplete="off"
          autocapitalize="off"
          spellcheck={false}
          value={mktQuery.value}
          onInput={(e) => {
            mktQuery.value = (e.target as HTMLInputElement).value;
            searchMarketplace(300);
          }}
        />
      </div>

      <div class="mkt-chips" role="group" aria-label="Category">
        {[null, ...CATEGORIES].map((c) => (
          <button
            key={c ?? "all"}
            type="button"
            class={`mkt-chip ${mktCategory.value === c ? "on" : ""}`}
            aria-pressed={mktCategory.value === c}
            onClick={() => {
              mktCategory.value = c;
              searchMarketplace();
            }}
          >
            {c ?? "All"}
          </button>
        ))}
      </div>

      {mktError.value && (
        <p class="form-err" role="alert">
          Couldn't load the marketplace. {mktError.value}
        </p>
      )}
      {r?.registryError && (
        <p class="form-err" role="status">
          {r.registryError}
        </p>
      )}

      {r && curated.length === 0 && registry.length === 0 && !mktLoading.value && <p class="quiet">No servers match{q ? ` "${q}"` : ""}.</p>}

      {curated.length > 0 && (
        <section aria-label="Curated servers">
          <p class="eyebrow mkt-h">{q || mktCategory.value ? "Curated matches" : "Curated"}</p>
          <div class="mkt-grid">
            {curated.map((e) => (
              <EntryCard key={e.id} e={e} server={installedServer(e, installed)} />
            ))}
          </div>
        </section>
      )}

      {registry.length > 0 && (
        <section aria-label="MCP registry results">
          <p class="eyebrow mkt-h">From the MCP registry</p>
          <p class="set-s">Anyone can publish to the registry, and nobody here has reviewed these entries. Check the publisher before you add one.</p>
          <div class="mkt-grid">
            {registry.map((e) => (
              <EntryCard key={e.id} e={e} server={installedServer(e, installed)} />
            ))}
          </div>
        </section>
      )}

      {r?.nextCursor && (
        <button type="button" class="btn small mkt-more" disabled={mktLoading.value} onClick={() => void loadMoreMarketplace()}>
          {mktLoading.value ? "Loading" : "Show more registry results"}
        </button>
      )}
      {mktLoading.value && !r?.nextCursor && <p class="quiet" role="status">{r ? "Searching" : "Loading"}</p>}

      {mktInstall.value && <InstallSheet e={mktInstall.value} />}
    </div>
  );
}

// ---------------------------------------------------------------- card

function EntryCard({ e, server }: { e: MarketplaceEntry; server: McpServer | undefined }) {
  const remote = e.template.transport !== "stdio";
  return (
    <article class="conn-card mkt-card" aria-labelledby={`mk-${e.source}-${e.id}`}>
      <header class="conn-head">
        <span class="conn-ico">
          <Icon name="plug" size={20} />
        </span>
        <div class="conn-title">
          <h3 class="set-t" id={`mk-${e.source}-${e.id}`}>
            {e.name}
          </h3>
          <p class="set-s mono mcp-where">{e.publisher}</p>
        </div>
      </header>
      {e.description && <p class="mkt-desc">{e.description}</p>}
      <p class="mkt-tags">
        <span class="tag">{remote ? "Remote" : "Local"}</span>
        <span class="tag">{authBadge(e)}</span>
        {e.source === "registry" && <span class="tag">Community</span>}
        {e.homepage && (
          <a class="link mkt-docs" href={e.homepage} target="_blank" rel="noopener noreferrer">
            Docs
          </a>
        )}
      </p>
      {!e.available && e.unavailableHint && <p class="set-s mkt-hint">{e.unavailableHint}</p>}
      <div class="conn-btns">
        {server ? (
          <span class="stat done mkt-added">
            <span class="dot" aria-hidden="true" />
            Added as <span class="mono">{server.name}</span>
          </span>
        ) : (
          <button type="button" class="btn small primary" disabled={!e.available} aria-label={`Add ${e.name}`} onClick={() => (mktInstall.value = e)}>
            <Icon name="plus" size={16} /> Add
          </button>
        )}
      </div>
    </article>
  );
}

// ---------------------------------------------------------------- add sheet

function FieldInput({ f, value, onInput }: { f: MarketplaceField; value: string; onInput: (v: string) => void }) {
  const id = `mkf-${f.kind}-${f.key}`;
  const common = {
    id,
    class: `field ${f.secret ? "" : "mono"}`,
    required: f.required,
    value,
    autocomplete: "off",
    autocapitalize: "off" as const,
    spellcheck: false,
    onInput: (e: Event) => onInput((e.target as HTMLInputElement).value),
  };
  return (
    <div class="mkt-field">
      <label class="eyebrow" for={id}>
        {f.label}
        {f.required ? "" : " (optional)"}
      </label>
      {f.secret ? <input type="password" {...common} /> : <input type="text" {...common} />}
      {f.help && <p class="set-s">{f.help}</p>}
      {f.prefix && <p class="set-s">The server adds <span class="mono">{f.prefix.trim()}</span> before your value.</p>}
    </div>
  );
}

function InstallSheet({ e }: { e: MarketplaceEntry }) {
  const taken = mcpServers.value.map((s) => s.name);
  const [label, setLabel] = useState(e.name.slice(0, 60));
  const [name, setName] = useState(freeSlug(e.slug, [...taken, ...RESERVED_SERVER_NAMES]));
  const [values, setValues] = useState(() => initialValues(e));
  const busy = !!mcpBusy.value.new;
  const close = () => (mktInstall.value = null);
  const t = e.template;
  const remote = t.transport !== "stdio";
  const clash = taken.includes(name.trim()) || RESERVED_SERVER_NAMES.includes(name.trim());
  const missing = missingRequired(e, values);
  const signIn = t.auth === "oauth";

  const submit = async (ev: Event) => {
    ev.preventDefault();
    if (clash || missing.length > 0) return;
    if (await addFromMarketplace(buildInput(e, values, label.trim(), name.trim()))) close();
  };

  return (
    <Sheet title={`Add ${e.name}`} onClose={close}>
      <form class="bot-form" onSubmit={submit}>
        <section class="set">
          <p class="set-s">{e.description}</p>
          {remote ? (
            <p class="set-s">
              Connects to <span class="mono">{hostOf(t.url)}</span>. What Claude sends to its tools goes to that service.
            </p>
          ) : (
            <p class="set-s">
              Runs <span class="mono mkt-cmd">{[t.command, ...(t.args ?? []).filter((a) => !a.startsWith("{arg:"))].join(" ")}</span> on this server, with your
              permissions.
            </p>
          )}
          {e.source === "registry" && (
            <p class="set-s mkt-warn">
              Community entry from {e.publisher}. Nobody here has reviewed it.{" "}
              {remote ? "Add it only if you trust that service with your data." : "Add it only if you trust the package, because it runs code on this server."}
            </p>
          )}
          {e.runnerNote && <p class="set-s">{e.runnerNote}</p>}
          {signIn && <p class="set-s">After it's added, you go to {hostOf(t.url)} to sign in.</p>}
        </section>

        {e.fields.length > 0 && (
          <section class="set">
            {e.fields.map((f) => (
              <FieldInput key={fieldId(f)} f={f} value={values[fieldId(f)] ?? ""} onInput={(v) => setValues({ ...values, [fieldId(f)]: v })} />
            ))}
          </section>
        )}

        <section class="set">
          <label class="eyebrow" for="mk-label">
            Label
          </label>
          <input id="mk-label" class="field" required maxLength={60} value={label} onInput={(ev) => setLabel((ev.target as HTMLInputElement).value)} />
          <label class="eyebrow" for="mk-name">
            Name
          </label>
          <input
            id="mk-name"
            class="field mono"
            required
            maxLength={40}
            value={name}
            autocomplete="off"
            autocapitalize="off"
            spellcheck={false}
            aria-invalid={clash}
            onInput={(ev) => setName((ev.target as HTMLInputElement).value)}
          />
          <p class={`set-s ${clash ? "form-err" : ""}`} role={clash ? "alert" : undefined}>
            {clash ? "That name is taken. Use another one." : <>Tools appear as <span class="mono">mcp__{name.trim() || "name"}__tool</span>.</>}
          </p>
        </section>

        <section class="set">
          <button type="submit" class="btn primary wide" disabled={busy || clash || missing.length > 0 || !label.trim() || !name.trim()}>
            {busy ? "Adding and checking" : signIn ? "Add and sign in" : "Add server"}
          </button>
          <p class="set-s">Adding connects to the server once to list its tools. This can take up to 15 seconds.</p>
        </section>
      </form>
    </Sheet>
  );
}
