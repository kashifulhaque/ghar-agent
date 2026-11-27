import { useEffect, useState } from "preact/hooks";
import { disablePush, enablePush, pushState, type PushState } from "../lib/push.ts";
import { connectorsState, mcpServers, openConnectors, openFiles, openMcp, openTerminal, settingsOpen, signOut } from "../lib/store.ts";
import { terminalEnabled, terminalList } from "../lib/terminal.ts";
import { Icon } from "./Icon.tsx";
import { bumpTheme } from "../lib/theme.ts";
import { Sheet } from "./Sheet.tsx";
import { UsageSection } from "./UsageMeter.tsx";

type Theme = "auto" | "light" | "dark";

function getTheme(): Theme {
  try {
    const t = localStorage.getItem("cb.theme");
    return t === "light" || t === "dark" ? t : "auto";
  } catch {
    return "auto";
  }
}
function setTheme(t: Theme) {
  try {
    if (t === "auto") localStorage.removeItem("cb.theme");
    else localStorage.setItem("cb.theme", t);
  } catch {
    /* private mode */
  }
  if (t === "auto") delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = t;
  bumpTheme();
}

const PUSH_NOTE: Record<PushState, string> = {
  unsupported: "This browser can't receive notifications.",
  "needs-install": "On iPhone, add Claude bot to your Home Screen first, then open it from there.",
  denied: "Notifications are blocked. Allow them in the system settings for this app.",
  off: "Get a notification when Claude needs an approval or finishes while the app is closed.",
  on: "On. You'll hear about approvals and finished turns when the app is closed.",
  unavailable: "The server has no push keys set up yet.",
};

const count = (n: number, one: string, none: string) => (n === 0 ? none : `${n} ${one}`);

function Integrations() {
  const connected = connectorsState.value.connectors.filter((c) => c.status === "connected").length;
  const servers = mcpServers.value.length;
  const running = terminalList.value.filter((t) => t.alive).length;
  const go = (open: () => void) => () => {
    settingsOpen.value = false;
    open();
  };
  const rows: { icon: string; name: string; status: string; open: () => void }[] = [
    { icon: "link", name: "Connectors", status: count(connected, "connected", "None connected"), open: () => openConnectors() },
    { icon: "plug", name: "MCP servers", status: count(servers, servers === 1 ? "server" : "servers", "None added"), open: () => openMcp() },
  ];
  rows.push({ icon: "folder", name: "Files", status: "Browse, preview, and upload", open: () => openFiles() });
  if (terminalEnabled.value) rows.push({ icon: "terminal", name: "Terminal", status: count(running, "running", "None running"), open: () => openTerminal() });
  return (
    <section class="set">
      <p class="eyebrow">Integrations</p>
      <ul class="set-links">
        {rows.map((r) => (
          <li key={r.name}>
            <button type="button" class="set-link" onClick={go(r.open)}>
              <Icon name={r.icon} size={18} />
              <span class="set-link-t">{r.name}</span>
              <span class="set-link-s mono">{r.status}</span>
              <Icon name="right" size={14} />
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

export function Settings() {
  const [theme, setT] = useState<Theme>(getTheme);
  const [push, setPush] = useState<PushState | "busy">("off");
  const [err, setErr] = useState("");
  useEffect(() => {
    void pushState().then(setPush);
  }, []);

  const toggle = async () => {
    setErr("");
    const was = push;
    setPush("busy");
    try {
      setPush(was === "on" ? await disablePush() : await enablePush());
    } catch (e) {
      setErr((e as Error).message || "Something went wrong.");
      setPush(await pushState());
    }
  };

  const canToggle = push === "on" || push === "off" || push === "unavailable";

  return (
    <Sheet title="Settings" onClose={() => (settingsOpen.value = false)}>
      <UsageSection />

      <section class="set">
        <p class="eyebrow">Notifications</p>
        <div class="set-row">
          <div>
            <p class="set-t" id="push-l">
              Notify me about approvals
            </p>
            <p class="set-s" id="push-d">
              {push === "busy" ? "Working." : PUSH_NOTE[push]}
            </p>
          </div>
          <button
            type="button"
            class={`switch ${push === "on" ? "on" : ""}`}
            role="switch"
            aria-checked={push === "on"}
            aria-labelledby="push-l"
            aria-describedby="push-d"
            disabled={push === "busy" || !canToggle}
            onClick={toggle}
          >
            <i />
          </button>
        </div>
        {err && (
          <p class="form-err" role="alert">
            {err}
          </p>
        )}
      </section>

      <Integrations />

      <section class="set">
        <p class="eyebrow">Appearance</p>
        <div class="seg" role="radiogroup" aria-label="Theme">
          {(["auto", "light", "dark"] as Theme[]).map((t) => (
            <button
              key={t}
              type="button"
              role="radio"
              aria-checked={theme === t}
              class={theme === t ? "on" : ""}
              onClick={() => (setTheme(t), setT(t))}
            >
              {t === "auto" ? "Match device" : t === "light" ? "Paper" : "Lamplight"}
            </button>
          ))}
        </div>
      </section>

      <section class="set">
        <p class="eyebrow">Session</p>
        <button type="button" class="btn" onClick={() => void signOut()}>
          Sign out
        </button>
      </section>
    </Sheet>
  );
}
