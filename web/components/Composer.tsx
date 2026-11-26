import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import type { CommandOption, Conversation, FileSuggestion } from "../../src/shared/protocol.ts";
import { isTouchDevice } from "../lib/format.ts";
import {
  addFiles,
  clearUploads,
  draftLoad,
  draftSave,
  fetchFiles,
  histGet,
  histPush,
  loadCommands,
  removeUpload,
  runAppCommand,
  uploads,
  type Upload,
} from "../lib/composer.ts";
import { bots, drafts, pendingForActive, sendClient, sendOrStart, showToast } from "../lib/store.ts";
import { startVoice, voiceSupported } from "../lib/voice.ts";
import { fmtSize } from "./Attachments.tsx";
import { Icon } from "./Icon.tsx";
import { Markdown } from "./Markdown.tsx";

type Menu =
  | { kind: "mention"; start: number; q: string; items: FileSuggestion[]; active: number; loaded: boolean }
  | { kind: "command"; start: number; q: string; items: CommandOption[]; active: number };

const MAC = /Mac|iPhone|iPad/.test(navigator.platform) || /Mac OS/.test(navigator.userAgent);

function UploadChip({ u, ck }: { u: Upload; ck: string }) {
  return (
    <li class={`up ${u.status}`}>
      {u.kind === "image" && u.preview ? (
        <img class="up-img" src={u.preview} alt="" />
      ) : (
        <span class="up-ico">
          <Icon name="file" size={16} />
        </span>
      )}
      <span class="up-main">
        <span class="up-name">{u.name}</span>
        <span class="up-meta mono num">
          {u.status === "uploading" ? `${Math.round(u.progress * 100)}%` : u.status === "error" ? (u.error ?? "Failed") : fmtSize(u.size)}
        </span>
        {u.status === "uploading" && (
          <span class="up-bar" aria-hidden="true">
            <i style={{ width: `${Math.max(4, u.progress * 100)}%` }} />
          </span>
        )}
      </span>
      <button type="button" class="up-x" aria-label={`Remove ${u.name}`} onClick={() => removeUpload(ck, u.key)}>
        <Icon name="x" size={14} />
      </button>
    </li>
  );
}

export function Composer({ conv }: { conv: Conversation | null }) {
  const ck = conv?.id ?? "new";
  const [text, setTextState] = useState(() => drafts.get(ck) ?? draftLoad(ck));
  const [preview, setPreview] = useState(false);
  const [tools, setTools] = useState(false);
  const [menu, setMenu] = useState<Menu | null>(null);
  const [listening, setListening] = useState(false);
  const [interim, setInterim] = useState("");
  const ta = useRef<HTMLTextAreaElement>(null);
  const textRef = useRef(text);
  const keyRef = useRef(ck);
  const histIdx = useRef(-1);
  const histDraft = useRef("");
  const saveTimer = useRef<number | undefined>(undefined);
  const fileInput = useRef<HTMLInputElement>(null);
  const voice = useRef<{ stop(): void } | null>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const levels = useRef<number[]>(Array(36).fill(0));
  const fetchAbort = useRef<AbortController | null>(null);
  const fetchTimer = useRef<number | undefined>(undefined);
  const menuSeq = useRef(0);
  const voiceOk = voiceSupported();

  const waiting = !!conv && (conv.state === "waiting_approval" || pendingForActive.value.length > 0);
  const running = conv?.state === "running";
  const list = uploads.value[ck] ?? [];
  const uploading = list.some((u) => u.status === "uploading");
  const ready = list.filter((u) => u.status === "done" && u.att);
  const hasContent = text.trim().length > 0 || ready.length > 0;
  const canSend = hasContent && !uploading && !running && !waiting;

  const setText = (t: string) => {
    textRef.current = t;
    setTextState(t);
    drafts.set(keyRef.current, t);
    clearTimeout(saveTimer.current);
    const k = keyRef.current;
    saveTimer.current = window.setTimeout(() => draftSave(k, t), 300);
  };

  // Switching conversations loads that conversation's draft.
  useEffect(() => {
    keyRef.current = ck;
    const t = drafts.get(ck) ?? draftLoad(ck);
    textRef.current = t;
    setTextState(t);
    setMenu(null);
    histIdx.current = -1;
  }, [ck]);

  // Auto-grow up to about eight lines.
  useLayoutEffect(() => {
    const el = ta.current;
    if (!el || preview) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 220)}px`;
    el.style.overflowY = el.scrollHeight > 220 ? "auto" : "hidden";
  }, [text, preview]);

  useEffect(() => {
    ta.current?.setAttribute("role", "combobox"); // typed as "textbox" only
    return () => voice.current?.stop();
  }, []);

  // ------------------------------------------------------------ editing

  const replace = (start: number, end: number, ins: string, selStart?: number, selEnd?: number) => {
    const el = ta.current;
    if (!el) return;
    el.focus();
    el.setSelectionRange(start, end);
    // execCommand keeps the browser's undo stack; fall back to setRangeText.
    let ok = false;
    try {
      ok = document.execCommand("insertText", false, ins);
    } catch {
      ok = false;
    }
    if (!ok) {
      el.setRangeText(ins, start, end, "end");
      setText(el.value);
    }
    const s = selStart ?? start + ins.length;
    el.setSelectionRange(s, selEnd ?? s);
    setText(el.value);
  };

  const wrapSel = (before: string, after: string, placeholder: string) => {
    const el = ta.current;
    if (!el) return;
    const { selectionStart: a, selectionEnd: b, value } = el;
    const sel = value.slice(a, b);
    if (sel) {
      replace(a, b, `${before}${sel}${after}`, a + before.length, a + before.length + sel.length);
    } else {
      replace(a, b, `${before}${placeholder}${after}`, a + before.length, a + before.length + placeholder.length);
    }
  };

  const link = () => {
    const el = ta.current;
    if (!el) return;
    const { selectionStart: a, selectionEnd: b, value } = el;
    const sel = value.slice(a, b);
    if (sel) replace(a, b, `[${sel}](url)`, a + sel.length + 3, a + sel.length + 6);
    else replace(a, b, "[text](url)", a + 1, a + 5);
  };

  const prefixLines = (prefix: string) => {
    const el = ta.current;
    if (!el) return;
    const { selectionStart: a, selectionEnd: b, value } = el;
    const ls = value.lastIndexOf("\n", a - 1) + 1;
    const seg = value.slice(ls, b);
    const out = seg
      .split("\n")
      .map((l) => (l.startsWith(prefix) ? l.slice(prefix.length) : prefix + l))
      .join("\n");
    replace(ls, b, out, ls + out.length);
  };

  const codeBlock = () => {
    const el = ta.current;
    if (!el) return;
    const { selectionStart: a, selectionEnd: b, value } = el;
    const sel = value.slice(a, b);
    const lead = a > 0 && value[a - 1] !== "\n" ? "\n" : "";
    if (sel) replace(a, b, `${lead}\`\`\`\n${sel}\n\`\`\`\n`);
    else replace(a, b, `${lead}\`\`\`\n\n\`\`\`\n`, a + lead.length + 4);
  };

  const insertChar = (ch: string) => {
    const el = ta.current;
    if (!el) return;
    const { selectionStart: a, selectionEnd: b, value } = el;
    const sp = a > 0 && !/\s/.test(value[a - 1] ?? "") && ch === "@" ? " " : "";
    replace(a, b, sp + ch);
    detect();
  };

  // --------------------------------------------------------- menus

  const detect = () => {
    const el = ta.current;
    if (!el) return;
    const caret = el.selectionStart;
    const v = el.value;
    // @ mention: an @ at the start or after whitespace, with no space since.
    const before = v.slice(0, caret);
    const at = before.lastIndexOf("@");
    if (at >= 0 && (at === 0 || /\s/.test(before[at - 1] ?? "")) && !/\s/.test(before.slice(at + 1))) {
      openMention(at, before.slice(at + 1));
      return;
    }
    if (v.startsWith("/") && !/\s/.test(before) && caret >= 1) {
      void openCommand(before.slice(1));
      return;
    }
    closeMenu();
  };

  const closeMenu = () => {
    menuSeq.current++;
    clearTimeout(fetchTimer.current);
    fetchAbort.current?.abort();
    setMenu(null);
  };

  const openMention = (start: number, q: string) => {
    const seq = ++menuSeq.current;
    setMenu((m) => (m?.kind === "mention" ? { ...m, start, q } : { kind: "mention", start, q, items: [], active: 0, loaded: false }));
    clearTimeout(fetchTimer.current);
    fetchTimer.current = window.setTimeout(async () => {
      fetchAbort.current?.abort();
      const ac = (fetchAbort.current = new AbortController());
      try {
        const items = await fetchFiles(q, ac.signal);
        if (seq === menuSeq.current) setMenu({ kind: "mention", start, q, items: items.slice(0, 50), active: 0, loaded: true });
      } catch {
        /* aborted or offline */
      }
    }, 150);
  };

  const openCommand = async (q: string) => {
    const seq = ++menuSeq.current;
    const all = await loadCommands(conv?.id ?? null);
    if (seq !== menuSeq.current) return;
    const lq = q.toLowerCase();
    const items = all
      .filter((c) => c.name.toLowerCase().includes(lq))
      .sort((a, b) => Number(b.name.startsWith(lq)) - Number(a.name.startsWith(lq)) || a.name.localeCompare(b.name));
    setMenu(items.length ? { kind: "command", start: 0, q, items, active: 0 } : null);
  };

  const accept = (i: number) => {
    const m = menu;
    const el = ta.current;
    if (!m || !el) return;
    const item = m.items[i];
    if (!item) return;
    const caret = el.selectionStart;
    if (m.kind === "mention") {
      const f = item as FileSuggestion;
      replace(m.start, caret, `@${f.display}${f.isDir ? "" : " "}`);
      if (f.isDir) detect();
      else closeMenu();
    } else {
      const c = item as CommandOption;
      replace(0, caret, `/${c.name} `);
      closeMenu();
    }
  };

  // ------------------------------------------------------------- send

  const submit = () => {
    if (!canSend) return;
    const t = text.trim();
    if (t.startsWith("/") && ready.length === 0 && runAppCommand(t)) {
      setText("");
      draftSave(ck, "");
      histPush(ck, t);
      return;
    }
    const ids = ready.map((u) => u.att!.id);
    const send = conv
      ? Promise.resolve(sendClient({ type: "send", conversationId: conv.id, text: t, attachments: ids.length ? ids : undefined }))
      : sendOrStart(t, ids);
    void send.then((ok) => {
      if (!ok) return;
      if (t) histPush(ck, t);
      setText("");
      draftSave(ck, "");
      drafts.delete(ck);
      clearUploads(ck);
      histIdx.current = -1;
      closeMenu();
    });
  };

  const onKey = (e: KeyboardEvent) => {
    if (e.isComposing) return;
    const mod = e.metaKey || e.ctrlKey;
    if (menu && menu.items.length) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        const n = menu.items.length;
        setMenu({ ...menu, active: (menu.active + (e.key === "ArrowDown" ? 1 : n - 1)) % n } as Menu);
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        accept(menu.active);
        return;
      }
    }
    if (menu && e.key === "Escape") {
      e.preventDefault();
      closeMenu();
      return;
    }
    if (mod && !e.altKey) {
      const k = e.key.toLowerCase();
      if (k === "b" && !e.shiftKey) return (e.preventDefault(), wrapSel("**", "**", "bold"));
      if (k === "i" && !e.shiftKey) return (e.preventDefault(), wrapSel("*", "*", "italic"));
      if (k === "e" && !e.shiftKey) return (e.preventDefault(), wrapSel("`", "`", "code"));
      if (k === "k" && !e.shiftKey) return (e.preventDefault(), link());
      if (k === "c" && e.shiftKey) return (e.preventDefault(), codeBlock());
      if (k === "enter") return (e.preventDefault(), submit());
    }
    // History: Up and Down on an empty composer, or while stepping through it.
    const el = ta.current;
    if (el && !mod && !e.shiftKey && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
      const h = histGet(ck);
      if (e.key === "ArrowUp" && h.length && (text === "" || (histIdx.current >= 0 && el.selectionStart === 0))) {
        e.preventDefault();
        if (histIdx.current < 0) {
          histDraft.current = text;
          histIdx.current = h.length - 1;
        } else histIdx.current = Math.max(0, histIdx.current - 1);
        setText(h[histIdx.current] ?? "");
        requestAnimationFrame(() => el.setSelectionRange(0, 0));
        return;
      }
      if (e.key === "ArrowDown" && histIdx.current >= 0 && el.selectionStart === el.value.length) {
        e.preventDefault();
        histIdx.current++;
        if (histIdx.current >= h.length) {
          histIdx.current = -1;
          setText(histDraft.current);
        } else setText(h[histIdx.current] ?? "");
        return;
      }
    }
    if (e.key === "Enter" && !e.shiftKey && !isTouchDevice()) {
      e.preventDefault();
      submit();
    }
  };

  const onPaste = (e: ClipboardEvent) => {
    const files = Array.from(e.clipboardData?.files ?? []);
    if (files.length) {
      e.preventDefault();
      void addFiles(files);
    }
  };

  // ------------------------------------------------------------ voice

  const draw = () => {
    const c = canvas.current;
    if (!c) return;
    const g = c.getContext("2d");
    if (!g) return;
    const dpr = window.devicePixelRatio || 1;
    const w = c.clientWidth;
    const h = c.clientHeight;
    if (c.width !== w * dpr) {
      c.width = w * dpr;
      c.height = h * dpr;
    }
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, w, h);
    g.fillStyle = getComputedStyle(c).color;
    const n = levels.current.length;
    const bw = w / n;
    levels.current.forEach((v, i) => {
      const bh = Math.max(2, v * h);
      g.fillRect(i * bw + bw * 0.25, (h - bh) / 2, bw * 0.5, bh);
    });
  };

  const toggleVoice = () => {
    if (listening) {
      voice.current?.stop();
      return;
    }
    levels.current = Array(36).fill(0);
    setListening(true);
    voice.current = startVoice({
      onInterim: setInterim,
      onFinal: (t) => {
        const cur = textRef.current;
        setText(cur && !/\s$/.test(cur) ? `${cur} ${t}` : cur + t);
      },
      onLevel: (v) => {
        levels.current.push(v);
        levels.current.shift();
        draw();
      },
      onEnd: () => {
        setListening(false);
        setInterim("");
        voice.current = null;
      },
      onError: (m) => showToast(m, "error"),
    });
  };

  const tbBtn = (icon: string, label: string, fn: () => void, hint = "") => (
    <button type="button" class="tb-btn" aria-label={label} title={hint ? `${label} (${hint})` : label} onMouseDown={(e) => e.preventDefault()} onClick={fn} disabled={preview || waiting}>
      <Icon name={icon} size={17} />
    </button>
  );
  const M = MAC ? "⌘" : "Ctrl+";

  const placeholder = waiting
    ? "Waiting for your approval above."
    : running
      ? "Working. Stop to interrupt."
      : conv
        ? conv.kind === "chat"
          ? "Message Claude"
          : `Message ${bots.value.find((b) => b.id === conv.botId)?.name ?? "the bot"}`
        : "Start with a message";

  const touch = isTouchDevice();

  return (
    <form
      class="inputbar"
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <div class="col">
        <div class={`composer ${tools ? "tools-open" : ""}`}>
          {menu && menu.items.length > 0 && (
            <ul class="cmenu" role="listbox" id="cmenu" aria-label={menu.kind === "mention" ? "Files" : "Commands"}>
              {menu.kind === "mention"
                ? menu.items.map((f, i) => (
                    <li
                      key={f.path}
                      id={`cm-${i}`}
                      role="option"
                      aria-selected={i === menu.active}
                      class={i === menu.active ? "on" : ""}
                      onMouseDown={(e) => (e.preventDefault(), accept(i))}
                    >
                      <Icon name={f.isDir ? "folder" : "file"} size={15} />
                      <span class="cm-main mono">{f.display}</span>
                    </li>
                  ))
                : menu.items.map((c, i) => (
                    <li
                      key={c.name}
                      id={`cm-${i}`}
                      role="option"
                      aria-selected={i === menu.active}
                      class={i === menu.active ? "on" : ""}
                      onMouseDown={(e) => (e.preventDefault(), accept(i))}
                    >
                      <span class="cm-main mono">
                        /{c.name}
                        {c.argumentHint && <span class="muted"> {c.argumentHint}</span>}
                      </span>
                      <span class="cm-desc">{c.description}</span>
                      <span class="tag">{c.source === "app" ? "App" : "Claude"}</span>
                    </li>
                  ))}
            </ul>
          )}
          {menu && menu.kind === "mention" && menu.loaded && menu.items.length === 0 && menu.q && (
            <p class="cmenu cmenu-empty quiet" role="status">
              No files match “{menu.q}”.
            </p>
          )}

          {list.length > 0 && (
            <ul class="uploads" aria-label="Attachments">
              {list.map((u) => (
                <UploadChip key={u.key} u={u} ck={ck} />
              ))}
            </ul>
          )}

          <div class="tb" role="toolbar" aria-label="Formatting">
            {tbBtn("bold", "Bold", () => wrapSel("**", "**", "bold"), `${M}B`)}
            {tbBtn("italic", "Italic", () => wrapSel("*", "*", "italic"), `${M}I`)}
            {tbBtn("code", "Inline code", () => wrapSel("`", "`", "code"), `${M}E`)}
            {tbBtn("block", "Code block", codeBlock, `${M}⇧C`)}
            {tbBtn("link", "Link", link, `${M}K`)}
            {tbBtn("list", "List", () => prefixLines("- "))}
            {tbBtn("quote", "Quote", () => prefixLines("> "))}
            <span class="tb-gap" />
            <button
              type="button"
              class={`tb-btn txt ${preview ? "on" : ""}`}
              aria-pressed={preview}
              disabled={!text.trim() && !preview}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => setPreview(!preview)}
            >
              <Icon name="eye" size={16} /> Preview
            </button>
          </div>

          {preview ? (
            <div class="preview" aria-label="Preview of your message">
              <Markdown text={text} />
            </div>
          ) : null}
          <label class="sr-only" for="msg">
            Message
          </label>
          <textarea
            id="msg"
            ref={ta}
            hidden={preview}
            rows={1}
            value={text}
            placeholder={placeholder}
            disabled={waiting}
            enterkeyhint={touch ? "enter" : "send"}
            autocomplete="off"
            autocapitalize="sentences"
            aria-expanded={!!menu && menu.items.length > 0}
            aria-controls="cmenu"
            aria-autocomplete="list"
            aria-activedescendant={menu && menu.items.length ? `cm-${menu.active}` : undefined}
            onInput={(e) => {
              setText((e.target as HTMLTextAreaElement).value);
              histIdx.current = -1;
              detect();
            }}
            onKeyDown={onKey}
            onKeyUp={(e) => {
              if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) detect();
            }}
            onClick={detect}
            onPaste={onPaste}
            onBlur={() => {
              setTimeout(() => !document.activeElement?.closest(".cmenu") && closeMenu(), 120);
            }}
          />

          {listening && (
            <div class="voice" role="status" aria-label="Listening">
              <span class="voice-dot" aria-hidden="true" />
              <canvas ref={canvas} class="voice-wave" aria-hidden="true" />
              <span class="voice-text">{interim || "Listening"}</span>
            </div>
          )}

          <div class="cbar">
            <input
              ref={fileInput}
              type="file"
              multiple
              hidden
              onChange={(e) => {
                const input = e.target as HTMLInputElement;
                void addFiles(Array.from(input.files ?? []));
                input.value = "";
              }}
            />
            <button type="button" class="cb-btn" aria-label="Attach files" title="Attach files" disabled={waiting} onClick={() => fileInput.current?.click()}>
              <Icon name="paperclip" size={19} />
            </button>
            <button type="button" class="cb-btn tools-toggle" aria-label="Formatting" aria-pressed={tools} title="Formatting" onClick={() => setTools(!tools)}>
              <span class="aa mono">Aa</span>
            </button>
            <button type="button" class="cb-btn" aria-label="Mention a file" title="Mention a file" disabled={waiting || preview} onClick={() => insertChar("@")}>
              <Icon name="at" size={18} />
            </button>
            <button type="button" class="cb-btn" aria-label="Slash commands" title="Slash commands" disabled={waiting || preview || text.length > 0} onClick={() => insertChar("/")}>
              <Icon name="slash" size={18} />
            </button>
            <span class="cb-gap" />
            {text.length > 1500 && <span class="count mono num">{text.length.toLocaleString()} chars</span>}
            {voiceOk && (
              <button
                type="button"
                class={`cb-btn ${listening ? "rec" : ""}`}
                aria-label={listening ? "Stop dictation" : "Dictate"}
                aria-pressed={listening}
                title={listening ? "Stop dictation" : "Dictate"}
                disabled={waiting}
                onClick={toggleVoice}
              >
                <Icon name="mic" size={19} />
              </button>
            )}
            {conv && (running || waiting) ? (
              <button type="button" class="sendbtn stop" aria-label="Stop" onClick={() => sendClient({ type: "interrupt", conversationId: conv.id })}>
                <Icon name="stop" size={18} />
              </button>
            ) : (
              <button type="submit" class="sendbtn" aria-label={uploading ? "Send (uploading files)" : "Send"} disabled={!canSend}>
                <Icon name="up" size={20} />
              </button>
            )}
          </div>
        </div>
        {waiting ? (
          <p class="inputnote mono" role="status">
            Decide on the request above to continue, or stop the turn.
          </p>
        ) : uploading ? (
          <p class="inputnote mono" role="status">
            Uploading. Send is ready when the files finish.
          </p>
        ) : !touch ? (
          <p class="inputnote mono">Enter to send · Shift+Enter for a new line · @ for files · / for commands</p>
        ) : null}
      </div>
    </form>
  );
}
