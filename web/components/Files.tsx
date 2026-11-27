import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { BrowseEntry } from "../../src/shared/protocol.ts";
import { crumbsFor, extOf, fmtSize, HIGHLIGHT_MAX_BYTES, langFor, looksLikeText, PREVIEW_MAX_BYTES, previewKind } from "../lib/fileinfo.ts";
import {
  actionsFor,
  copyPath,
  deleteEntry,
  fileUrl,
  filterText,
  goTo,
  listError,
  listing,
  listLoading,
  loadListing,
  makeFolder,
  renameEntry,
  selected,
  setShowHidden,
  showHidden,
  startChatIn,
  uploadFiles,
  uploadStatus,
} from "../lib/files.ts";
import { relTime } from "../lib/format.ts";
import { tildePath } from "../lib/folders.ts";
import { filesPath } from "../lib/store.ts";
import { useMedia } from "./hooks.ts";
import { Hl } from "./Hl.tsx";
import { Icon } from "./Icon.tsx";
import { Markdown } from "./Markdown.tsx";
import { Sheet } from "./Sheet.tsx";

function iconFor(e: BrowseEntry): string {
  if (e.isDir) return "folder";
  return previewKind(e.name) === "image" ? "image" : "file";
}

// ---------------------------------------------------------------- page

export function FilesPage() {
  const wide = useMedia("(min-width: 1100px)");
  const list = listing.value;
  const [dropping, setDropping] = useState(false);
  const [naming, setNaming] = useState<"folder" | BrowseEntry | null>(null);
  const picker = useRef<HTMLInputElement>(null);
  const path = filesPath.value;

  // The URL decides the folder, so browser back and a reload both work.
  useEffect(() => {
    // The first load can set the path itself, which lands here again with the folder already shown.
    if (path && listing.value?.path === path) return;
    selected.value = null;
    filterText.value = "";
    void loadListing(path);
  }, [path]);

  const entries = useMemo(() => {
    if (!list) return [];
    const q = filterText.value.trim().toLowerCase();
    return list.entries.filter((e) => (showHidden.value || !e.hidden) && (q === "" || e.name.toLowerCase().includes(q)));
  }, [list, showHidden.value, filterText.value]);
  const hiddenCount = list ? list.entries.filter((e) => e.hidden).length : 0;
  const sel = selected.value;

  // The page handles its own drops. Stopping propagation keeps Shell from attaching the files to a chat.
  const hasFiles = (e: DragEvent) => !!e.dataTransfer?.types.includes("Files");
  const onDrag = (e: DragEvent) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
    setDropping(true);
  };
  const onLeave = (e: DragEvent) => {
    e.stopPropagation();
    if (!e.relatedTarget || !(e.currentTarget as HTMLElement).contains(e.relatedTarget as Node)) setDropping(false);
  };
  const onDrop = (e: DragEvent) => {
    if (!e.dataTransfer?.files.length) return;
    e.preventDefault();
    e.stopPropagation();
    setDropping(false);
    if (list) void uploadFiles(list.path, Array.from(e.dataTransfer.files));
  };

  const open = (e: BrowseEntry) => (e.isDir ? goTo(e.path) : (selected.value = e));

  return (
    <div class="thread-wrap">
      <div class={`fb ${wide ? "split" : ""}`} onDragEnter={onDrag} onDragOver={onDrag} onDragLeave={onLeave} onDrop={onDrop}>
        <section class="fb-list" aria-label="Files and folders" aria-busy={listLoading.value}>
          <div class="fb-top">
            <div class="fb-bar">
              <button type="button" class="iconbtn" aria-label="Up one folder" disabled={!list?.parent} onClick={() => list?.parent && goTo(list.parent)}>
                <Icon name="up" size={20} />
              </button>
              {list && (
                <nav class="fp-crumbs mono" aria-label="Folder path">
                  {crumbsFor(list.path, list.shortcuts).map((c, i, all) => (
                    <span key={c.path} class="fp-crumb">
                      {i > 0 && <span aria-hidden="true">/</span>}
                      {i === all.length - 1 ? (
                        <span aria-current="location">{c.label}</span>
                      ) : c.link ? (
                        <button type="button" onClick={() => goTo(c.path)}>
                          {c.label}
                        </button>
                      ) : (
                        <span>{c.label}</span>
                      )}
                    </span>
                  ))}
                </nav>
              )}
            </div>
            <div class="fb-actions">
              <button type="button" class="btn small" disabled={!list || !!uploadStatus.value} onClick={() => picker.current?.click()}>
                <Icon name="plus" size={16} /> Upload
              </button>
              <input
                ref={picker}
                type="file"
                multiple
                hidden
                onChange={(e) => {
                  const input = e.currentTarget as HTMLInputElement;
                  if (list && input.files) void uploadFiles(list.path, Array.from(input.files));
                  input.value = "";
                }}
              />
              <button type="button" class="btn small" disabled={!list} onClick={() => setNaming("folder")}>
                <Icon name="folder" size={16} /> New folder
              </button>
              <button type="button" class="btn small" disabled={!list} onClick={() => list && startChatIn(list.path)}>
                <Icon name="bot" size={16} /> Start a chat here
              </button>
            </div>
            <div class="fb-find">
              <input
                class="field"
                type="search"
                inputMode="search"
                placeholder="Filter by name"
                aria-label="Filter by name"
                value={filterText.value}
                onInput={(e) => (filterText.value = (e.currentTarget as HTMLInputElement).value)}
              />
              <button type="button" class={`fp-toggle mono fb-hidden ${showHidden.value ? "on" : ""}`} aria-pressed={showHidden.value} onClick={() => setShowHidden(!showHidden.value)}>
                {showHidden.value ? "Hide" : "Show"} hidden{hiddenCount > 0 ? ` (${hiddenCount})` : ""}
              </button>
            </div>
            {uploadStatus.value && (
              <p class="fb-status mono" role="status">
                {uploadStatus.value}
              </p>
            )}
          </div>

          <div class="fb-scroll">
            {listError.value && (
              <div class="fb-empty">
                <p class="form-err" role="alert">
                  {listError.value}
                </p>
                <button type="button" class="btn small" onClick={() => goTo("")}>
                  Open the default folder
                </button>
              </div>
            )}
            {list && entries.length === 0 && !listLoading.value && (
              <p class="quiet fb-empty">{list.entries.length === 0 ? "This folder is empty." : filterText.value ? "Nothing matches the filter." : "Only hidden items are here."}</p>
            )}
            {entries.length > 0 && (
              <ul class="fb-rows">
                {entries.map((e) => (
                  <li key={e.path} class={sel?.path === e.path ? "on" : ""}>
                    <button type="button" class={`fb-row ${e.hidden ? "dim" : ""}`} onClick={() => open(e)} aria-label={`${e.isDir ? "Open folder" : "Preview"} ${e.name}`}>
                      <Icon name={iconFor(e)} size={18} />
                      <span class="fb-name">
                        <span class="fb-title">{e.name}</span>
                        <span class="fb-sub mono">{e.isDir ? relTime(e.modifiedAt) : `${fmtSize(e.size)} · ${relTime(e.modifiedAt)}`}</span>
                      </span>
                    </button>
                    <button type="button" class="iconbtn fb-more" aria-label={`Actions for ${e.name}`} onClick={() => (actionsFor.value = e)}>
                      <Icon name="more" size={18} />
                    </button>
                  </li>
                ))}
              </ul>
            )}
            {list?.truncated && (
              <p class="quiet fb-empty">
                Only the first {list.entries.length} of {list.total} items show. Use the filter or open a subfolder.
              </p>
            )}
          </div>
        </section>

        {wide && (
          <aside class="fb-pane" aria-label="Preview">
            {sel ? <PreviewPanel key={sel.path} entry={sel} onRename={() => setNaming(sel)} /> : <p class="quiet fb-empty">Select a file to preview it.</p>}
          </aside>
        )}

        {dropping && (
          <div class="fb-drop" aria-hidden="true">
            <p class="serif-title">Drop to upload{list ? ` to ${list.name}` : ""}</p>
          </div>
        )}
      </div>

      {!wide && sel && (
        <Sheet title={sel.name} onClose={() => (selected.value = null)}>
          <div class="fv-full">
            <PreviewPanel key={sel.path} entry={sel} onRename={() => setNaming(sel)} />
          </div>
        </Sheet>
      )}
      {actionsFor.value && (
        <ActionsSheet
          entry={actionsFor.value}
          onRename={() => {
            setNaming(actionsFor.value);
            actionsFor.value = null;
          }}
        />
      )}
      {naming && list && <NameSheet target={naming} dir={list.path} onClose={() => setNaming(null)} />}
    </div>
  );
}

// ---------------------------------------------------------------- actions

function ActionsSheet({ entry, onRename }: { entry: BrowseEntry; onRename: () => void }) {
  const close = () => (actionsFor.value = null);
  const folder = entry.isDir ? entry.path : (listing.value?.path ?? entry.path);
  return (
    <Sheet title={entry.name} onClose={close}>
      <p class="set-s mono fb-path">{tildePath(entry.path)}</p>
      <div class="fb-menu">
        {entry.isDir ? (
          <button
            type="button"
            class="btn"
            onClick={() => {
              close();
              goTo(entry.path);
            }}
          >
            Open
          </button>
        ) : (
          <>
            <button
              type="button"
              class="btn"
              onClick={() => {
                close();
                selected.value = entry;
              }}
            >
              Preview
            </button>
            <a class="btn" href={fileUrl(entry.path, true)} download={entry.name} onClick={close}>
              Download
            </a>
          </>
        )}
        <button
          type="button"
          class="btn"
          onClick={() => {
            void copyPath(entry.path);
            close();
          }}
        >
          Copy path
        </button>
        <button
          type="button"
          class="btn"
          onClick={() => {
            close();
            startChatIn(folder);
          }}
        >
          Start a chat here
        </button>
        <button type="button" class="btn" onClick={onRename}>
          Rename
        </button>
        <button
          type="button"
          class="btn danger-text"
          onClick={() => {
            close();
            void deleteEntry(entry);
          }}
        >
          Delete
        </button>
      </div>
    </Sheet>
  );
}

/** Asks for a name, for a new folder or a rename. */
function NameSheet({ target, dir, onClose }: { target: "folder" | BrowseEntry; dir: string; onClose: () => void }) {
  const isNew = target === "folder";
  const [name, setName] = useState(isNew ? "" : target.name);
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const el = input.current;
    if (!el) return;
    el.focus();
    if (!isNew) el.setSelectionRange(0, el.value.length - (extOf(el.value) ? extOf(el.value).length + 1 : 0));
  }, []);
  const submit = async (e: Event) => {
    e.preventDefault();
    const value = name.trim();
    if (!value || busy) return;
    setBusy(true);
    const ok = isNew ? await makeFolder(dir, value) : (await renameEntry(target, value)) !== null;
    setBusy(false);
    if (ok) onClose();
  };
  return (
    <Sheet title={isNew ? "New folder" : "Rename"} onClose={onClose}>
      <form class="fb-name-form" onSubmit={submit}>
        <label class="set-s" for="fb-name">
          {isNew ? `Name of the new folder in ${tildePath(dir)}` : "New name"}
        </label>
        <input id="fb-name" ref={input} class="field" value={name} maxLength={255} autocapitalize="off" autocomplete="off" spellcheck={false} onInput={(e) => setName((e.currentTarget as HTMLInputElement).value)} />
        <button type="submit" class="btn primary" disabled={busy || name.trim() === "" || (!isNew && name.trim() === target.name)}>
          {busy ? "Working" : isNew ? "Create folder" : "Rename"}
        </button>
      </form>
    </Sheet>
  );
}

// ---------------------------------------------------------------- preview

type Body =
  | { state: "loading" }
  | { state: "text"; text: string }
  | { state: "none"; why: string }
  | { state: "error"; message: string };

function PreviewPanel({ entry, onRename }: { entry: BrowseEntry; onRename: () => void }) {
  const kind = previewKind(entry.name);
  const [body, setBody] = useState<Body>({ state: "loading" });
  const [source, setSource] = useState(false);

  useEffect(() => {
    if (kind === "image" || kind === "pdf") return;
    if (kind === "none") return setBody({ state: "none", why: "This type of file has no preview." });
    if (entry.size === 0) return setBody({ state: "none", why: "This file is empty." });
    if (entry.size > PREVIEW_MAX_BYTES) return setBody({ state: "none", why: `The file is larger than ${fmtSize(PREVIEW_MAX_BYTES)}, so it has no preview.` });
    const ctrl = new AbortController();
    setBody({ state: "loading" });
    fetch(fileUrl(entry.path), { credentials: "same-origin", signal: ctrl.signal })
      .then(async (res) => {
        if (!res.ok) {
          const j = (await res.json().catch(() => ({}))) as { error?: string };
          throw new Error(j.error ?? res.statusText);
        }
        const bytes = new Uint8Array(await res.arrayBuffer());
        setBody(looksLikeText(bytes) ? { state: "text", text: new TextDecoder().decode(bytes) } : { state: "none", why: "This file isn't text, so it has no preview." });
      })
      .catch((e: Error) => {
        if (e.name !== "AbortError") setBody({ state: "error", message: e.message });
      });
    return () => ctrl.abort();
  }, [entry.path, entry.size, kind]);

  const folder = listing.value?.path ?? entry.path;
  return (
    <div class="fv">
      <div class="fv-head">
        <p class="fv-name">{entry.name}</p>
        <p class="fv-meta mono">
          {fmtSize(entry.size)} · {relTime(entry.modifiedAt)}
        </p>
        <p class="fv-meta mono fb-path" title={entry.path}>
          {tildePath(entry.path)}
        </p>
      </div>
      <div class="fb-actions fv-tools">
        <a class="btn small" href={fileUrl(entry.path, true)} download={entry.name}>
          Download
        </a>
        <button type="button" class="btn small" onClick={() => void copyPath(entry.path)}>
          <Icon name="copy" size={16} /> Copy path
        </button>
        <button type="button" class="btn small" onClick={() => startChatIn(folder)}>
          <Icon name="bot" size={16} /> Start a chat here
        </button>
        <button type="button" class="btn small" onClick={onRename}>
          Rename
        </button>
        <button type="button" class="btn small danger-text" onClick={() => void deleteEntry(entry)}>
          Delete
        </button>
        {kind === "markdown" && body.state === "text" && (
          <button type="button" class="btn small" aria-pressed={source} onClick={() => setSource(!source)}>
            {source ? "Show rendered" : "Show source"}
          </button>
        )}
        {kind === "pdf" && (
          <a class="btn small" href={fileUrl(entry.path)} target="_blank" rel="noopener">
            Open in a new tab
          </a>
        )}
      </div>

      <div class="fv-body">
        {kind === "image" && <img class="fv-img" src={fileUrl(entry.path)} alt={entry.name} />}
        {kind === "pdf" && <iframe class="fv-pdf" src={fileUrl(entry.path)} title={entry.name} />}
        {kind !== "image" && kind !== "pdf" && body.state === "loading" && <p class="quiet">Loading</p>}
        {body.state === "error" && (
          <p class="form-err" role="alert">
            {body.message}
          </p>
        )}
        {body.state === "none" && <p class="quiet">{body.why} Use Download to get the file.</p>}
        {body.state === "text" &&
          (kind === "markdown" && !source ? (
            <div class="fv-md">
              <Markdown text={body.text} />
            </div>
          ) : (
            <Hl class="fv-code" code={body.text} lang={entry.size > HIGHLIGHT_MAX_BYTES ? "" : langFor(entry.name)} numbered />
          ))}
      </div>
    </div>
  );
}
