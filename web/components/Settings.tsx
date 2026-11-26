import { useEffect, useState } from "preact/hooks";
import { disablePush, enablePush, pushState, type PushState } from "../lib/push.ts";
import { settingsOpen, signOut } from "../lib/store.ts";
import { bumpTheme } from "../lib/theme.ts";
import { Sheet } from "./Sheet.tsx";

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
