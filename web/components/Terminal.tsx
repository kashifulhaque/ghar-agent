import { effect } from "@preact/signals";
import { useEffect, useRef, useState } from "preact/hooks";
import type { TerminalSession } from "../../src/shared/protocol.ts";
import { api } from "../lib/api.ts";
import { openTerminal, refreshTerminals, showToast } from "../lib/store.ts";
import { activeTerminalId, terminalList, terminalSize } from "../lib/terminal.ts";
import { type TermStatus, TerminalConnection } from "../lib/termconn.ts";
import { isDark, themeTick } from "../lib/theme.ts";
import { loadXterm } from "../lib/vendor.ts";
import { Icon } from "./Icon.tsx";
import { useMedia } from "./hooks.ts";

/** FantasqueSansM Nerd Font Mono, served from /fonts/. The Mono variant keeps Nerd Font icons one cell wide. */
const TERM_FONT_NAME = "FantasqueSansM Nerd Font Mono";
const TERM_FONT = `"${TERM_FONT_NAME}"`;

let termFontLoad: Promise<unknown> | null = null;
/**
 * Registers and loads the terminal font once. It's registered from here, not styles.css, because the
 * HTML bundler resolves CSS url() paths at build time and the files live in web/public.
 */
function loadTermFont(): Promise<unknown> {
  termFontLoad ??= Promise.allSettled(
    [
      ["Regular", "400", "normal"],
      ["Bold", "700", "normal"],
      ["Italic", "400", "italic"],
      ["BoldItalic", "700", "italic"],
    ].map(async ([file, weight, style]) => {
      const face = new FontFace(TERM_FONT_NAME, `url(/fonts/FantasqueSansMNerdFontMono-${file}.woff2) format("woff2")`, { weight, style, display: "swap" });
      document.fonts.add(face);
      // Regular and bold load now; italics load when text uses them.
      if (style === "normal") await face.load();
    }),
  );
  return termFontLoad;
}

// ---------------------------------------------------------------- actions

const msg = (err: unknown) => (err instanceof Error ? err.message : "Something went wrong.");

async function newTerminal() {
  try {
    const t = await api<TerminalSession>("POST", "/api/terminals", { cols: terminalSize.cols, rows: terminalSize.rows });
    terminalList.value = [...terminalList.value.filter((x) => x.id !== t.id), t];
    openTerminal(t.id, { replace: true });
  } catch (err) {
    showToast(msg(err), "error");
  }
}

async function closeTerminal(t: TerminalSession) {
  if (t.alive && !confirm(`Close ${t.title}? The shell and anything running in it stop.`)) return;
  try {
    await api("DELETE", `/api/terminals/${t.id}`);
    terminalList.value = terminalList.value.filter((x) => x.id !== t.id);
    openTerminal(null, { replace: true });
  } catch (err) {
    showToast(msg(err), "error");
  }
}

async function renameTerminal(t: TerminalSession, title: string) {
  try {
    const updated = await api<TerminalSession>("PATCH", `/api/terminals/${t.id}`, { title });
    terminalList.value = terminalList.value.map((x) => (x.id === t.id ? updated : x));
  } catch (err) {
    showToast(msg(err), "error");
  }
}

// ---------------------------------------------------------------- page

export function TerminalPage() {
  const list = terminalList.value;
  const session = list.find((t) => t.id === activeTerminalId.value) ?? null;
  const [renaming, setRenaming] = useState(false);
  useEffect(() => setRenaming(false), [session?.id]);
  return (
    <div class="term-page">
      <div class="term-strip">
        <div class="term-tabs" role="tablist" aria-label="Terminals">
          {list.map((t) => {
            const on = t.id === session?.id;
            return on && renaming ? (
              <form
                key={t.id}
                class="term-rename"
                onSubmit={(e) => {
                  e.preventDefault();
                  const v = ((e.currentTarget as HTMLFormElement).elements.namedItem("t") as HTMLInputElement).value.trim();
                  if (v && v !== t.title) void renameTerminal(t, v);
                  setRenaming(false);
                }}
              >
                <label class="sr-only" for="term-rename">
                  Terminal title
                </label>
                <input
                  id="term-rename"
                  name="t"
                  class="field"
                  defaultValue={t.title}
                  maxLength={100}
                  ref={(el) => {
                    if (el && document.activeElement !== el) setTimeout(() => (el.focus(), el.select()), 0);
                  }}
                  onBlur={(e) => e.currentTarget.form?.requestSubmit()}
                  onKeyDown={(e) => {
                    if (e.key !== "Escape") return;
                    e.currentTarget.value = t.title; // Submitting the old title changes nothing.
                    e.currentTarget.blur();
                  }}
                />
              </form>
            ) : (
              <button
                key={t.id}
                type="button"
                role="tab"
                aria-selected={on}
                class={`term-tab ${on ? "on" : ""}`}
                onClick={() => (on ? undefined : openTerminal(t.id, { replace: true }))}
              >
                <span class={`stat ${t.alive ? "live" : "stopped"}`}>
                  <span class="dot" aria-hidden="true" />
                  <span class="sr-only">{t.alive ? "Running" : "Ended"}</span>
                </span>
                <span class="term-tab-t">{t.title}</span>
              </button>
            );
          })}
        </div>
        <button type="button" class="iconbtn" aria-label="New terminal" onClick={() => void newTerminal()}>
          <Icon name="plus" size={20} />
        </button>
        {session && (
          <>
            <button type="button" class="iconbtn" aria-label="Rename terminal" onClick={() => setRenaming(true)}>
              <Icon name="pencil" size={18} />
            </button>
            <button type="button" class="iconbtn" aria-label="Close terminal" onClick={() => void closeTerminal(session)}>
              <Icon name="x" size={20} />
            </button>
          </>
        )}
      </div>
      {session ? (
        <TerminalPane key={session.id} session={session} />
      ) : (
        <div class="term-empty">
          <p class="eyebrow">Terminal</p>
          <h2 class="serif-title">
            A shell on the server, <em>in a tab.</em>
          </h2>
          <p class="quiet">It runs your login shell, keeps running when you close the page, and replays what you missed when you come back.</p>
          <button type="button" class="btn primary" onClick={() => void newTerminal()}>
            <Icon name="plus" size={16} />
            New terminal
          </button>
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- xterm

type Xterm = InstanceType<Awaited<ReturnType<typeof loadXterm>>["Terminal"]>;

const ANSI = {
  light: {
    black: "#2a2420", red: "#a23b2a", green: "#4f6b5a", yellow: "#86621f", blue: "#3f5f86", magenta: "#7a5c7e", cyan: "#3f7570", white: "#8a7f70",
    brightBlack: "#6e645a", brightRed: "#c24b37", brightGreen: "#5f8270", brightYellow: "#a07a2c", brightBlue: "#4f77a6", brightMagenta: "#94719a", brightCyan: "#4e8d87", brightWhite: "#4a4239",
  },
  dark: {
    black: "#4a433a", red: "#e07a63", green: "#8db09a", yellow: "#e0be7a", blue: "#8fb0d6", magenta: "#b79bbb", cyan: "#86bdb6", white: "#cfc4b1",
    brightBlack: "#6b6157", brightRed: "#f09a85", brightGreen: "#a6c8b2", brightYellow: "#ecd08f", brightBlue: "#a9c5e6", brightMagenta: "#cdb3d1", brightCyan: "#a2d3cc", brightWhite: "#efe7da",
  },
};

/** Builds the xterm theme from the app's colors, so light and dark follow the rest of the UI. */
function xtermTheme() {
  const dark = isDark();
  const css = getComputedStyle(document.documentElement);
  const v = (name: string) => css.getPropertyValue(name).trim();
  return {
    ...ANSI[dark ? "dark" : "light"],
    background: v("--paper"),
    foreground: v("--ink"),
    cursor: v("--ink"),
    cursorAccent: v("--paper"),
    selectionBackground: dark ? "rgba(239, 231, 218, 0.28)" : "rgba(42, 36, 32, 0.2)",
  };
}

let cssLoaded: Promise<void> | null = null;
function loadXtermCss(): Promise<void> {
  cssLoaded ??= new Promise((resolve) => {
    const l = document.createElement("link");
    l.rel = "stylesheet";
    l.href = "/vendor/xterm.css";
    l.onload = () => resolve();
    l.onerror = () => resolve();
    document.head.append(l);
  });
  return cssLoaded;
}

interface PaneApi {
  /** Sends keys from the key bar, with sticky Ctrl and Alt applied. */
  key(seq: string): void;
  arrow(dir: "A" | "B" | "C" | "D"): void;
  paste(): void;
  copy(): void;
  focus(): void;
}

function TerminalPane({ session }: { session: TerminalSession }) {
  const host = useRef<HTMLDivElement>(null);
  const api_ = useRef<PaneApi | null>(null);
  const mods = useRef({ ctrl: false, alt: false });
  const [ctrl, setCtrlState] = useState(false);
  const [alt, setAltState] = useState(false);
  const [status, setStatus] = useState<TermStatus>("connecting");
  const [hasSelection, setHasSelection] = useState(false);
  const bar = useMedia("(pointer: coarse), (max-width: 700px)");
  const id = session.id;

  const setMod = (name: "ctrl" | "alt", on: boolean) => {
    mods.current[name] = on;
    (name === "ctrl" ? setCtrlState : setAltState)(on);
  };

  useEffect(() => {
    const el = host.current;
    if (!el) return;
    let disposed = false;
    const cleanups: (() => void)[] = [];

    void (async () => {
      const [{ Terminal, FitAddon, WebLinksAddon }] = await Promise.all([loadXterm(), loadXtermCss()]);
      if (disposed) return;
      const mono = getComputedStyle(document.documentElement).getPropertyValue("--mono").trim();
      const family = `${TERM_FONT}, ${mono || "ui-monospace, Menlo, monospace"}`;
      const term: Xterm = new Terminal({
        fontFamily: family,
        fontSize: 14,
        lineHeight: 1.15,
        cursorBlink: true,
        scrollback: 5000,
        allowProposedApi: false,
        theme: xtermTheme(),
        // The keyboard's Option key types accents. The key bar's Alt sends Escape-prefixed keys.
        macOptionIsMeta: false,
      });
      const fit = new FitAddon();
      term.loadAddon(fit);
      term.loadAddon(new WebLinksAddon());
      term.open(el);

      // iOS: no autocorrect or capitalization in the shell, and 16 px keeps Safari from zooming on focus.
      const ta = term.textarea;
      if (ta) {
        for (const [k, v] of [["autocorrect", "off"], ["autocapitalize", "off"], ["autocomplete", "off"], ["spellcheck", "false"], ["enterkeyhint", "enter"], ["data-gramm", "false"]] as const) ta.setAttribute(k, v);
        ta.setAttribute("aria-label", "Terminal input");
      }

      const doFit = () => {
        if (!el.clientWidth || !el.clientHeight) return;
        try {
          fit.fit();
        } catch {
          /* the host has no size yet */
        }
      };
      doFit();
      // Once the font loads, set the family again so xterm measures the cell with the real glyphs.
      void loadTermFont().then(() => {
        if (disposed) return;
        term.options.fontFamily = family;
        doFit();
      });

      let replaying = false;
      const conn = new TerminalConnection(id, {
        onReset: () => {
          replaying = true;
          term.reset();
        },
        onOutput: (chunk) => term.write(chunk),
        onReady: () => {
          // xterm parses writes later. Replayed text can contain queries (cursor position, device
          // attributes) whose answers would reach the shell as input, so ignore input until it's written.
          term.write("", () => {
            replaying = false;
          });
          conn.resize(term.cols, term.rows);
        },
        onFrame: () => {},
        onStatus: (s) => {
          setStatus(s);
          if (s === "gone") void refreshTerminals();
        },
        exists: async () => (await api<TerminalSession[]>("GET", "/api/terminals")).some((t) => t.id === id),
      });
      conn.resize(term.cols, term.rows);
      terminalSize.cols = term.cols;
      terminalSize.rows = term.rows;

      // Sticky Ctrl and Alt from the key bar also apply to the next key from the soft keyboard.
      const withMods = (data: string): string => {
        const m = mods.current;
        if ((!m.ctrl && !m.alt) || data.length !== 1) return data;
        let out = data;
        const c = data.charCodeAt(0);
        if (m.ctrl) {
          if (c >= 0x61 && c <= 0x7a) out = String.fromCharCode(c - 96);
          else if (c >= 0x40 && c <= 0x5f) out = String.fromCharCode(c - 64);
          else if (data === "/") out = "\x1f";
          else if (data === " ") out = "\0";
          else if (data === "?") out = "\x7f";
        }
        if (m.alt) out = `\x1b${out}`;
        setMod("ctrl", false);
        setMod("alt", false);
        return out;
      };
      const own = (d: { dispose(): void }) => cleanups.push(() => d.dispose());
      own(term.onData((d) => {
        if (!replaying) conn.input(withMods(d));
      }));
      own(
        term.onResize(({ cols, rows }) => {
          terminalSize.cols = cols;
          terminalSize.rows = rows;
          conn.resize(cols, rows);
        }),
      );
      own(term.onSelectionChange(() => setHasSelection(term.hasSelection())));

      api_.current = {
        key: (seq) => conn.input(withMods(seq)),
        arrow: (dir) => {
          const m = mods.current;
          const mod = 1 + (m.alt ? 2 : 0) + (m.ctrl ? 4 : 0);
          const seq = mod > 1 ? `\x1b[1;${mod}${dir}` : `${term.modes.applicationCursorKeysMode ? "\x1bO" : "\x1b["}${dir}`;
          setMod("ctrl", false);
          setMod("alt", false);
          conn.input(seq);
        },
        paste: async () => {
          try {
            const text = await navigator.clipboard.readText();
            if (text) term.paste(text);
          } catch {
            showToast("The browser blocked the clipboard. Paste with the keyboard menu instead.", "error");
          }
          term.focus();
        },
        copy: async () => {
          const text = term.getSelection();
          if (!text) return;
          try {
            await navigator.clipboard.writeText(text);
            showToast("Copied.");
            term.clearSelection();
          } catch {
            showToast("The browser blocked the clipboard.", "error");
          }
        },
        focus: () => term.focus(),
      } as PaneApi;

      // Resize with the view. The app already tracks the iOS keyboard by sizing #app to the visual viewport.
      let raf = 0;
      const ro = new ResizeObserver(() => {
        if (!raf) raf = requestAnimationFrame(() => ((raf = 0), doFit()));
      });
      ro.observe(el);
      cleanups.push(() => ro.disconnect());

      cleanups.push(effect(() => {
        void themeTick.value;
        term.options.theme = xtermTheme();
      }));

      cleanups.push(touchSelect(term, el));
      conn.start();
      cleanups.push(() => conn.stop());
      cleanups.push(() => term.dispose());
      if (!matchMedia("(pointer: coarse)").matches) term.focus();
    })();

    return () => {
      disposed = true;
      api_.current = null;
      for (const c of cleanups.reverse()) {
        try {
          c();
        } catch {
          /* already gone */
        }
      }
    };
  }, [id]);

  const dead = !session.alive;
  const banner =
    status === "gone"
      ? "This terminal was closed."
      : dead
        ? `The shell exited${session.exitCode === null ? "" : ` with code ${session.exitCode}`}. The scrollback stays until you close this terminal.`
        : null;

  return (
    <div class="term-pane">
      <div class="term-host-wrap">
        <div class="term-host" ref={host} onClick={() => api_.current?.focus()} />
        {status !== "open" && status !== "gone" && !dead && (
          <p class="term-status mono" role="status">
            {status === "connecting" ? "Connecting" : "Reconnecting"}
          </p>
        )}
        {hasSelection && (
          <button type="button" class="btn small term-copy" onMouseDown={(e) => e.preventDefault()} onClick={() => void api_.current?.copy()}>
            <Icon name="copy" size={14} />
            Copy
          </button>
        )}
      </div>
      {banner && (
        <div class="term-exit">
          <p class="quiet">{banner}</p>
          <button type="button" class="btn small" onClick={() => void closeTerminal(session)}>
            Close
          </button>
        </div>
      )}
      {bar && !dead && status !== "gone" && <KeyBar api={api_} ctrl={ctrl} alt={alt} onMod={setMod} />}
    </div>
  );
}

// ---------------------------------------------------------------- key bar

function KeyBar({ api, ctrl, alt, onMod }: { api: { current: PaneApi | null }; ctrl: boolean; alt: boolean; onMod: (m: "ctrl" | "alt", on: boolean) => void }) {
  // Buttons must not take focus, or the soft keyboard closes.
  const keep = (e: Event) => e.preventDefault();
  const key = (label: string, seq: string, aria?: string) => (
    <button type="button" class="tk" aria-label={aria} onMouseDown={keep} onClick={() => api.current?.key(seq)}>
      {label}
    </button>
  );
  return (
    <div class="term-keys" role="toolbar" aria-label="Terminal keys">
      {key("Esc", "\x1b", "Escape")}
      {key("Tab", "\t")}
      <button type="button" class={`tk mod ${ctrl ? "on" : ""}`} aria-pressed={ctrl} onMouseDown={keep} onClick={() => onMod("ctrl", !ctrl)}>
        Ctrl
      </button>
      <button type="button" class={`tk mod ${alt ? "on" : ""}`} aria-pressed={alt} onMouseDown={keep} onClick={() => onMod("alt", !alt)}>
        Alt
      </button>
      {(["D", "A", "B", "C"] as const).map((d) => (
        <RepeatKey key={d} onFire={() => api.current?.arrow(d)} label={{ A: "Up arrow", B: "Down arrow", C: "Right arrow", D: "Left arrow" }[d]}>
          <Icon name={{ A: "up", B: "down", C: "right", D: "left" }[d]} size={16} />
        </RepeatKey>
      ))}
      {key("|", "|", "Pipe")}
      {key("~", "~", "Tilde")}
      {key("/", "/", "Slash")}
      {key("-", "-", "Hyphen")}
      <button type="button" class="tk" onMouseDown={keep} onClick={() => void api.current?.paste()}>
        Paste
      </button>
    </div>
  );
}

/** A key that repeats while held. */
function RepeatKey({ onFire, label, children }: { onFire: () => void; label: string; children: preact.ComponentChildren }) {
  const t = useRef<{ delay?: ReturnType<typeof setTimeout>; every?: ReturnType<typeof setInterval> }>({});
  const stop = () => {
    clearTimeout(t.current.delay);
    clearInterval(t.current.every);
  };
  useEffect(() => stop, []);
  return (
    <button
      type="button"
      class="tk"
      aria-label={label}
      onMouseDown={(e) => e.preventDefault()}
      onPointerDown={() => {
        stop();
        onFire();
        t.current.delay = setTimeout(() => (t.current.every = setInterval(onFire, 70)), 400);
      }}
      onPointerUp={stop}
      onPointerLeave={stop}
      onPointerCancel={stop}
      // Keyboard activation: a click with no pointer down before it.
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onFire();
        }
      }}
    >
      {children}
    </button>
  );
}

// ---------------------------------------------------------------- touch selection

/**
 * Selecting on a phone: hold to select a word, then drag to extend. xterm draws its own text,
 * so the browser's long-press selection doesn't reach it.
 */
function touchSelect(term: Xterm, host: HTMLElement): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let anchor: { col: number; row: number } | null = null; // buffer coordinates
  let selecting = false;
  let start = { x: 0, y: 0 };

  const cellAt = (t: Touch) => {
    const screen = host.querySelector(".xterm-screen") as HTMLElement | null;
    if (!screen) return null;
    const r = screen.getBoundingClientRect();
    const col = Math.min(term.cols - 1, Math.max(0, Math.floor(((t.clientX - r.left) / r.width) * term.cols)));
    const row = Math.min(term.rows - 1, Math.max(0, Math.floor(((t.clientY - r.top) / r.height) * term.rows)));
    return { col, row: row + term.buffer.active.viewportY };
  };

  const selectRange = (a: { col: number; row: number }, b: { col: number; row: number }) => {
    const [s, e] = a.row * term.cols + a.col <= b.row * term.cols + b.col ? [a, b] : [b, a];
    term.select(s.col, s.row, e.row * term.cols + e.col - (s.row * term.cols + s.col) + 1);
  };

  const word = (cell: { col: number; row: number }) => {
    const line = term.buffer.active.getLine(cell.row)?.translateToString(true) ?? "";
    const ok = (ch: string | undefined) => !!ch && /\S/.test(ch);
    if (!ok(line[cell.col])) return { from: cell, to: cell };
    let a = cell.col;
    let b = cell.col;
    while (a > 0 && ok(line[a - 1])) a--;
    while (b < line.length - 1 && ok(line[b + 1])) b++;
    return { from: { col: a, row: cell.row }, to: { col: b, row: cell.row } };
  };

  const onStart = (e: TouchEvent) => {
    selecting = false;
    clearTimeout(timer);
    if (e.touches.length !== 1) return;
    const t = e.touches[0]!;
    start = { x: t.clientX, y: t.clientY };
    timer = setTimeout(() => {
      const cell = cellAt(t);
      if (!cell) return;
      const w = word(cell);
      anchor = w.from;
      selecting = true;
      selectRange(w.from, w.to);
      navigator.vibrate?.(8);
    }, 450);
  };
  const onMove = (e: TouchEvent) => {
    const t = e.touches[0];
    if (!t) return;
    if (!selecting) {
      if (Math.hypot(t.clientX - start.x, t.clientY - start.y) > 8) clearTimeout(timer);
      return;
    }
    e.preventDefault();
    const cell = cellAt(t);
    if (cell && anchor) selectRange(anchor, cell);
  };
  const onEnd = () => {
    clearTimeout(timer);
    selecting = false;
  };

  host.addEventListener("touchstart", onStart, { passive: true });
  host.addEventListener("touchmove", onMove, { passive: false });
  host.addEventListener("touchend", onEnd);
  host.addEventListener("touchcancel", onEnd);
  return () => {
    clearTimeout(timer);
    host.removeEventListener("touchstart", onStart);
    host.removeEventListener("touchmove", onMove);
    host.removeEventListener("touchend", onEnd);
    host.removeEventListener("touchcancel", onEnd);
  };
}
