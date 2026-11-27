import { useEffect, useRef, useState } from "preact/hooks";
import type { FolderListing } from "../../src/shared/protocol.ts";
import { type FolderStart, loadFolders, shortPath, tildePath } from "../lib/folders.ts";
import { Icon } from "./Icon.tsx";
import { Sheet } from "./Sheet.tsx";

/** The path from a root folder down to the listed folder, one entry per folder. */
function crumbsOf(l: FolderListing): { label: string; path: string }[] {
  const root = l.shortcuts
    .filter((s) => l.path === s.path || l.path.startsWith(`${s.path}/`))
    .sort((a, b) => b.path.length - a.path.length)[0];
  const base = root?.path ?? "/";
  const out = [{ label: root?.label === "Home" ? "~" : (root?.label ?? "/"), path: base }];
  let acc = base === "/" ? "" : base;
  for (const seg of l.path.slice(base.length).split("/").filter(Boolean)) {
    acc = `${acc}/${seg}`;
    out.push({ label: seg, path: acc });
  }
  return out;
}

/**
 * A folder browser in a sheet. It lists subfolders only, and "Use this folder" sends the open folder
 * to onPick, which returns an error message to show, or null when the choice applied.
 */
export function FolderSheet({
  title,
  current,
  start,
  confirmLabel = "Use this folder",
  note,
  onPick,
  onClose,
}: {
  title: string;
  /** The folder in use now, if any. The button reads "Current folder" while it is open. */
  current?: string | null;
  /** The folder to open first. Without one, the server picks. */
  start?: FolderStart;
  confirmLabel?: string;
  note?: string;
  onPick: (path: string) => Promise<string | null>;
  onClose: () => void;
}) {
  const [list, setList] = useState<FolderListing | null>(null);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState("");
  const [hidden, setHidden] = useState(false);
  const [busy, setBusy] = useState(false);
  const scroller = useRef<HTMLDivElement>(null);
  const crumbRow = useRef<HTMLElement>(null);
  const seq = useRef(0);

  const open = async (path?: FolderStart) => {
    const n = ++seq.current;
    setLoading(true);
    setErr("");
    try {
      const l = await loadFolders(path);
      if (n !== seq.current) return;
      setList(l);
      scroller.current?.scrollTo({ top: 0 });
    } catch (e) {
      if (n !== seq.current) return;
      setErr((e as Error).message);
      // The first listing falls back to the server's default when the start folder is gone.
      if (!list && path) void open();
    } finally {
      if (n === seq.current) setLoading(false);
    }
  };

  useEffect(() => {
    void open(start);
  }, []);

  useEffect(() => {
    crumbRow.current?.scrollTo({ left: crumbRow.current.scrollWidth });
  }, [list?.path]);

  const choose = async () => {
    if (!list) return;
    setBusy(true);
    setErr("");
    const msg = await onPick(list.path);
    setBusy(false);
    if (msg) setErr(msg);
    else onClose();
  };

  const entries = list ? list.entries.filter((e) => hidden || !e.hidden) : [];
  const hiddenCount = list ? list.entries.filter((e) => e.hidden).length : 0;
  const same = !!list && list.path === current;
  const chips = list
    ? [...list.shortcuts.map((s) => ({ key: s.label, label: s.label, path: s.path })), ...list.recents.filter((r) => !list.shortcuts.some((s) => s.path === r)).map((r) => ({ key: r, label: shortPath(r, 24), path: r }))]
    : [];

  return (
    <Sheet title={title} onClose={onClose}>
      <div class="fp" aria-busy={loading}>
        {note && <p class="set-s fp-note">{note}</p>}
        {chips.length > 0 && (
          <div class="fp-chips" role="group" aria-label="Shortcuts">
            {chips.map((c) => (
              <button key={c.key} type="button" class={`fp-chip ${list?.path === c.path ? "on" : ""}`} title={tildePath(c.path)} onClick={() => void open(c.path)}>
                {c.label}
              </button>
            ))}
          </div>
        )}
        {list && (
          <div class="fp-bar">
            <button type="button" class="iconbtn fp-up" aria-label="Up one folder" disabled={!list.parent} onClick={() => list.parent && void open(list.parent)}>
              <Icon name="left" size={20} />
            </button>
            <nav class="fp-crumbs mono" aria-label="Folder path" ref={crumbRow}>
              {crumbsOf(list).map((c, i, all) => (
                <span key={c.path} class="fp-crumb">
                  {i > 0 && <span aria-hidden="true">/</span>}
                  {i === all.length - 1 ? (
                    <span aria-current="location">{c.label}</span>
                  ) : (
                    <button type="button" onClick={() => void open(c.path)}>
                      {c.label}
                    </button>
                  )}
                </span>
              ))}
            </nav>
          </div>
        )}
        <div class="fp-list" ref={scroller}>
          {list && entries.length === 0 && !loading && <p class="quiet fp-empty">No subfolders here.</p>}
          {entries.length > 0 && (
            <ul>
              {entries.map((e) => (
                <li key={e.path}>
                  <button type="button" class={`fp-row ${e.hidden ? "dim" : ""}`} onClick={() => void open(e.path)}>
                    <Icon name="folder" size={18} />
                    <span class="fp-name">{e.name}</span>
                    <Icon name="right" size={14} />
                  </button>
                </li>
              ))}
            </ul>
          )}
          {list?.truncated && <p class="quiet fp-empty">Only the first {list.entries.length} folders show.</p>}
          {hiddenCount > 0 && (
            <button type="button" class="fp-toggle mono" aria-pressed={hidden} onClick={() => setHidden(!hidden)}>
              {hidden ? "Hide" : "Show"} hidden folders ({hiddenCount})
            </button>
          )}
        </div>
        {err && (
          <p class="form-err" role="alert">
            {err}
          </p>
        )}
        <div class="fp-foot">
          <p class="fp-path mono" title={list?.path}>
            {list ? tildePath(list.path) : "Loading"}
          </p>
          <button type="button" class="btn primary" disabled={!list || busy || loading || same} onClick={() => void choose()}>
            {same ? "Current folder" : busy ? "Working" : confirmLabel}
          </button>
        </div>
      </div>
    </Sheet>
  );
}
