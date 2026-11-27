import { useEffect, useRef, useState } from "preact/hooks";
import type { ComputerState } from "../../src/shared/protocol.ts";
import {
  autoOffIn,
  computerBusy,
  computerState,
  fmtMemory,
  isTransition,
  POWER_LABEL,
  POWER_TONE,
  powerOnPrompt,
  serviceName,
} from "../lib/computer.ts";
import { fmtClock } from "../lib/format.ts";
import { refreshComputer, setComputerPower, showToast } from "../lib/store.ts";
import { loadNovnc } from "../lib/vendor.ts";
import { Icon } from "./Icon.tsx";
import { useMedia } from "./hooks.ts";

type RfbLike = InstanceType<Awaited<ReturnType<typeof loadNovnc>>["RFB"]>;
type Link = "connecting" | "open" | "reconnecting";

// ---------------------------------------------------------------- page

export function ComputerPage() {
  const s = computerState.value;
  return (
    <div class="cmp-page">
      <div class="cmp-inner">
        {!s || !s.enabled ? <Unavailable known={s !== null} /> : <Body s={s} />}
      </div>
    </div>
  );
}

function Unavailable({ known }: { known: boolean }) {
  return (
    <div class="cmp-empty">
      <p class="eyebrow">Computer</p>
      <h2 class="serif-title">
        No computer <em>on this server.</em>
      </h2>
      <p class="quiet">
        {known
          ? "The server has the feature off, or its image and disk aren't built yet. See docs/COMPUTER.md."
          : "Couldn't reach the computer service."}
      </p>
      <button type="button" class="btn small" onClick={() => void refreshComputer()}>
        <Icon name="refresh" size={16} /> Check again
      </button>
    </div>
  );
}

/** Re-renders every 20 seconds while `active`, for the auto-off countdown. */
function useMinuteClock(active: boolean): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 20_000);
    return () => clearInterval(t);
  }, [active]);
  return now;
}

function Body({ s }: { s: ComputerState }) {
  const busy = computerBusy.value;
  const transition = isTransition(s.power);
  const now = useMinuteClock(!!s.autoOffAt);
  const services = s.suspendedServices.map(serviceName);

  const powerOn = () => {
    if (confirm(powerOnPrompt(s))) void setComputerPower(true);
  };

  return (
    <>
      <header class="cmp-head">
        <div class="cmp-head-main">
          <p class="eyebrow">Computer</p>
          <div class="cmp-status">
            <span class={`stat ${POWER_TONE[s.power]}`} role="status">
              <span class="dot" aria-hidden="true" />
              <span class="cmp-power">{POWER_LABEL[s.power]}</span>
            </span>
            <span class="cmp-meta mono">
              {fmtMemory(s.memoryMiB)} · {s.cpus} CPU{s.cpus === 1 ? "" : "s"} · {s.width}×{s.height}
            </span>
          </div>
        </div>
        <div class="cmp-actions">
          {s.power === "on" || s.power === "saving" ? (
            <button type="button" class="btn danger-text" disabled={busy || transition} onClick={() => void setComputerPower(false)}>
              <Icon name="power" size={16} /> Power off
            </button>
          ) : (
            <button type="button" class="btn primary" disabled={busy || transition} onClick={powerOn}>
              <Icon name="power" size={16} /> {s.power === "error" ? "Try power on" : "Power on"}
            </button>
          )}
          {s.power === "error" && (
            <button type="button" class="btn" disabled={busy} onClick={() => void setComputerPower(false)}>
              Power off
            </button>
          )}
        </div>
      </header>

      <dl class="cmp-facts">
        {s.power === "on" && (
          <>
            <div>
              <dt class="eyebrow">Viewers</dt>
              <dd class="mono num">{s.viewers}</dd>
            </div>
            <div>
              <dt class="eyebrow">Auto-off</dt>
              <dd class="mono num">
                {s.autoOffAt ? `${fmtClock(Date.parse(s.autoOffAt) / 1000)} (${autoOffIn(s.autoOffAt, now)})` : "Disabled"}
              </dd>
            </div>
          </>
        )}
        {s.power === "off" && (
          <div>
            <dt class="eyebrow">Session</dt>
            <dd class="mono">{s.hasSavedState ? "Saved, power on resumes it" : "None, first start boots fresh"}</dd>
          </div>
        )}
      </dl>

      {(services.length > 0 || s.power === "on") && (
        <details class="cmp-svc" open={s.power === "off" || undefined}>
          <summary class="mono">
            {s.power === "off" ? "Power on stops these host services" : "Host services paused"} ({services.length})
          </summary>
          {services.length > 0 ? (
            <ul class="cmp-svc-list mono">
              {services.map((x) => (
                <li key={x}>{x}</li>
              ))}
            </ul>
          ) : (
            <p class="quiet">None. Nothing was running that needed pausing.</p>
          )}
          <p class="quiet cmp-note">They start again when the computer turns off, if they were running before.</p>
        </details>
      )}

      {s.error && (
        <p class="form-err" role="alert">
          {s.error}
        </p>
      )}

      {s.power === "on" ? (
        <ComputerScreen width={s.width} height={s.height} />
      ) : transition ? (
        <Progress power={s.power} saved={s.hasSavedState} />
      ) : s.power === "off" ? (
        <div class="cmp-off">
          <Icon name="monitor" size={28} />
          <p class="quiet">
            The computer is off. {s.hasSavedState ? "Power on resumes your open windows and browser tabs." : "The first power on boots a fresh desktop."}
          </p>
        </div>
      ) : null}
    </>
  );
}

function Progress({ power, saved }: { power: "starting" | "saving" | string; saved: boolean }) {
  return (
    <div class="cmp-progress" role="status" aria-live="polite">
      <div class="cmp-bar-anim" aria-hidden="true" />
      <p>{power === "starting" ? (saved ? "Starting. Pausing host services, then resuming your saved session." : "Starting. Pausing host services, then booting.") : "Saving the session to disk, then restarting host services."}</p>
      <p class="quiet">This can take a minute. You can leave this page.</p>
    </div>
  );
}

// ---------------------------------------------------------------- noVNC view

const keysymOf = (ch: string): number => {
  const cp = ch.codePointAt(0) ?? 0;
  return cp < 0x100 ? cp : 0x01000000 + cp;
};

const SPECIAL: Record<string, [number, string]> = {
  Enter: [0xff0d, "Enter"],
  Backspace: [0xff08, "Backspace"],
  Tab: [0xff09, "Tab"],
  Escape: [0xff1b, "Escape"],
  ArrowLeft: [0xff51, "ArrowLeft"],
  ArrowUp: [0xff52, "ArrowUp"],
  ArrowRight: [0xff53, "ArrowRight"],
  ArrowDown: [0xff54, "ArrowDown"],
};
const CTRL: [number, string] = [0xffe3, "ControlLeft"];
const ALT: [number, string] = [0xffe9, "AltLeft"];
const PASTE_LIMIT = 4000;

const fsApi = () => {
  const d = document as Document & { webkitFullscreenEnabled?: boolean };
  return !!(d.fullscreenEnabled || d.webkitFullscreenEnabled);
};

function ComputerScreen({ width, height }: { width: number; height: number }) {
  const view = useRef<HTMLDivElement>(null);
  const host = useRef<HTMLDivElement>(null);
  const kbd = useRef<HTMLInputElement>(null);
  const rfbRef = useRef<RfbLike | null>(null);
  const takeoverRef = useRef(false);
  const usedFs = useRef(false);
  const mods = useRef({ ctrl: false, alt: false });
  const [link, setLink] = useState<Link>("connecting");
  const [takeover, setTakeover] = useState(false);
  const [ctrl, setCtrlState] = useState(false);
  const [alt, setAltState] = useState(false);
  const [expanded, setExpanded] = useState(false); // fullscreen, or the fixed-position fallback
  const [guestText, setGuestText] = useState("");
  const coarse = useMedia("(pointer: coarse)");

  const setMod = (name: "ctrl" | "alt", on: boolean) => {
    mods.current[name] = on;
    (name === "ctrl" ? setCtrlState : setAltState)(on);
  };

  // The socket and the noVNC client. Reconnects while the computer stays on.
  useEffect(() => {
    const el = host.current;
    if (!el) return;
    let stopped = false;
    let attempt = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let current: RfbLike | null = null;

    const schedule = () => {
      if (stopped) return;
      setLink("reconnecting");
      const delay = Math.min(1000 * 2 ** attempt, 8000);
      attempt++;
      timer = setTimeout(async () => {
        timer = undefined;
        // A 409 from the socket looks like any failed connect. Ask the server before trying again.
        const st = await refreshComputer();
        if (stopped) return;
        if (st?.power === "on") void connect();
      }, delay);
    };

    const connect = async () => {
      let mod: Awaited<ReturnType<typeof loadNovnc>>;
      try {
        mod = await loadNovnc();
      } catch {
        showToast("Couldn't load the remote screen viewer.", "error");
        schedule();
        return;
      }
      if (stopped) return;
      el.replaceChildren();
      const proto = location.protocol === "https:" ? "wss" : "ws";
      const rfb = new mod.RFB(el, `${proto}://${location.host}/api/computer/vnc`, { shared: true });
      current = rfb;
      rfb.scaleViewport = true;
      rfb.resizeSession = false;
      rfb.clipViewport = false;
      rfb.showDotCursor = false;
      rfb.background = "#000";
      rfb.viewOnly = !takeoverRef.current;
      rfb.addEventListener("connect", () => {
        attempt = 0;
        rfbRef.current = rfb;
        setLink("open");
      });
      rfb.addEventListener("disconnect", () => {
        if (rfbRef.current === rfb) rfbRef.current = null;
        if (current === rfb) current = null;
        schedule();
      });
      rfb.addEventListener("clipboard", (e) => setGuestText(((e as CustomEvent).detail?.text as string) ?? ""));
      rfb.addEventListener("securityfailure", () => showToast("The computer refused the connection.", "error"));
    };

    // A locked phone leaves a dead socket. Try at once when the page comes back.
    const wake = () => {
      if (stopped || document.visibilityState === "hidden" || current) return;
      clearTimeout(timer);
      timer = undefined;
      attempt = 0;
      void connect();
    };
    document.addEventListener("visibilitychange", wake);
    addEventListener("online", wake);
    addEventListener("pageshow", wake);

    void connect();
    return () => {
      stopped = true;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", wake);
      removeEventListener("online", wake);
      removeEventListener("pageshow", wake);
      rfbRef.current = null;
      try {
        current?.disconnect();
      } catch {
        /* already closed */
      }
      el.replaceChildren();
    };
  }, []);

  // View or take over.
  useEffect(() => {
    takeoverRef.current = takeover;
    const r = rfbRef.current;
    if (r) {
      r.viewOnly = !takeover;
      if (takeover && !coarse) r.focus({ preventScroll: true });
      else if (!takeover) r.blur();
    }
    if (!takeover) {
      setMod("ctrl", false);
      setMod("alt", false);
    }
  }, [takeover, link]);

  // Leaving real fullscreen with the Escape key also leaves the expanded layout.
  useEffect(() => {
    const on = () => {
      const d = document as Document & { webkitFullscreenElement?: Element | null };
      if (usedFs.current && !(d.fullscreenElement ?? d.webkitFullscreenElement)) {
        usedFs.current = false;
        setExpanded(false);
      }
    };
    document.addEventListener("fullscreenchange", on);
    document.addEventListener("webkitfullscreenchange", on);
    return () => {
      document.removeEventListener("fullscreenchange", on);
      document.removeEventListener("webkitfullscreenchange", on);
      if (document.fullscreenElement) void document.exitFullscreen().catch(() => undefined);
    };
  }, []);

  const toggleFull = () => {
    const el = view.current as (HTMLDivElement & { webkitRequestFullscreen?: () => void }) | null;
    if (!el) return;
    if (expanded) {
      setExpanded(false);
      usedFs.current = false;
      const d = document as Document & { webkitExitFullscreen?: () => void };
      if (document.fullscreenElement) void document.exitFullscreen();
      else d.webkitExitFullscreen?.();
      return;
    }
    setExpanded(true);
    if (fsApi()) {
      usedFs.current = true;
      try {
        const p = el.requestFullscreen?.() ?? el.webkitRequestFullscreen?.();
        if (p instanceof Promise) p.catch(() => undefined); // The fixed-position layout still applies.
      } catch {
        /* same */
      }
    }
  };

  // Sends a key with the sticky Ctrl and Alt from the key bar, then clears them.
  const press = (keysym: number, code: string) => {
    const r = rfbRef.current;
    if (!r || !takeoverRef.current) return;
    const m = mods.current;
    if (m.ctrl) r.sendKey(CTRL[0], CTRL[1], true);
    if (m.alt) r.sendKey(ALT[0], ALT[1], true);
    r.sendKey(keysym, code);
    if (m.alt) r.sendKey(ALT[0], ALT[1], false);
    if (m.ctrl) r.sendKey(CTRL[0], CTRL[1], false);
    if (m.ctrl || m.alt) {
      setMod("ctrl", false);
      setMod("alt", false);
    }
  };

  const typeText = (text: string) => {
    for (const ch of text) {
      if (ch === "\n" || ch === "\r") press(...SPECIAL.Enter!);
      else if (ch === "\t") press(...SPECIAL.Tab!);
      else if (ch >= " ") press(keysymOf(ch), "");
    }
  };

  const paste = async () => {
    let text = "";
    try {
      text = await navigator.clipboard.readText();
    } catch {
      showToast("The browser blocked the clipboard. Allow paste for this site and try again.", "error");
      return;
    }
    if (!text) return showToast("The clipboard is empty.");
    if (text.length > PASTE_LIMIT) {
      showToast(`Pasting the first ${PASTE_LIMIT} characters. Use the shell for more.`);
      text = text.slice(0, PASTE_LIMIT);
    }
    rfbRef.current?.clipboardPasteFrom(text); // Helps when the guest runs a clipboard agent.
    typeText(text); // Works without one.
  };

  const copyFromGuest = async () => {
    try {
      await navigator.clipboard.writeText(guestText);
      showToast("Copied from the computer.");
    } catch {
      showToast("The browser blocked the clipboard.", "error");
    }
  };

  const live = link === "open";
  const canInput = takeover && live;
  const keep = (e: Event) => e.preventDefault(); // Keep focus so the soft keyboard stays open.

  return (
    <div class={`cmp-view${expanded ? " expanded" : ""}`} ref={view}>
      <div class="cmp-screen-wrap" style={{ aspectRatio: `${width} / ${height}` }}>
        <div class="cmp-screen" ref={host} aria-label="Computer screen" />
        {!live && (
          <p class="cmp-link mono" role="status">
            {link === "connecting" ? "Connecting" : "Reconnecting"}
          </p>
        )}
        {!takeover && live && <p class="cmp-viewonly mono">View only</p>}
      </div>

      <div class="cmp-bar" role="toolbar" aria-label="Screen controls">
        <div class="seg cmp-mode" role="group" aria-label="Mode">
          <button type="button" class={!takeover ? "on" : ""} aria-pressed={!takeover} onClick={() => setTakeover(false)}>
            View
          </button>
          <button type="button" class={takeover ? "on" : ""} aria-pressed={takeover} onClick={() => setTakeover(true)}>
            Take over
          </button>
        </div>
        {takeover && (
          <button type="button" class="btn small" disabled={!canInput} onClick={() => void paste()}>
            <Icon name="copy" size={14} /> Paste
          </button>
        )}
        {guestText && (
          <button type="button" class="btn small" onClick={() => void copyFromGuest()}>
            <Icon name="copy" size={14} /> Copy from computer
          </button>
        )}
        <span class="cmp-spacer" />
        {coarse && takeover && (
          <button type="button" class="iconbtn" aria-label="Show keyboard" onClick={() => kbd.current?.focus()}>
            <Icon name="keyboard" size={20} />
          </button>
        )}
        <button type="button" class="iconbtn" aria-label={expanded ? "Exit full screen" : "Full screen"} onClick={toggleFull}>
          <Icon name={expanded ? "minimize" : "maximize"} size={20} />
        </button>
      </div>

      {takeover && coarse && (
        <div class="term-keys cmp-keys" role="toolbar" aria-label="Keys">
          {(["Escape", "Tab"] as const).map((k) => (
            <button key={k} type="button" class="tk" onMouseDown={keep} onClick={() => press(...SPECIAL[k]!)}>
              {k === "Escape" ? "Esc" : k}
            </button>
          ))}
          <button type="button" class={`tk mod ${ctrl ? "on" : ""}`} aria-pressed={ctrl} onMouseDown={keep} onClick={() => setMod("ctrl", !ctrl)}>
            Ctrl
          </button>
          <button type="button" class={`tk mod ${alt ? "on" : ""}`} aria-pressed={alt} onMouseDown={keep} onClick={() => setMod("alt", !alt)}>
            Alt
          </button>
          {(["ArrowLeft", "ArrowDown", "ArrowUp", "ArrowRight"] as const).map((k) => (
            <button key={k} type="button" class="tk" aria-label={k.replace("Arrow", "") + " arrow"} onMouseDown={keep} onClick={() => press(...SPECIAL[k]!)}>
              <Icon name={{ ArrowLeft: "left", ArrowDown: "down", ArrowUp: "up", ArrowRight: "right" }[k]} size={16} />
            </button>
          ))}
          <button type="button" class="tk" onMouseDown={keep} onClick={() => press(SPECIAL.Enter![0], SPECIAL.Enter![1])}>
            Enter
          </button>
        </div>
      )}

      {/* Takes the soft keyboard's text and sends it as key presses. 16 px keeps Safari from zooming on focus. */}
      <input
        ref={kbd}
        class="cmp-kbd"
        type="text"
        aria-label="Keyboard input for the computer"
        autocomplete="off"
        autocapitalize="off"
        autocorrect="off"
        spellcheck={false}
        enterkeyhint="enter"
        onKeyDown={(e) => {
          const sp = SPECIAL[e.key];
          if (sp) {
            e.preventDefault();
            press(sp[0], sp[1]);
          }
        }}
        onInput={(e) => {
          const t = e.currentTarget;
          if (t.value) typeText(t.value);
          t.value = "";
        }}
      />
    </div>
  );
}
