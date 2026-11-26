import { startAuthentication, startRegistration } from "@simplewebauthn/browser";
import { useState } from "preact/hooks";
import { api } from "../lib/api.ts";
import { enterApp } from "../lib/store.ts";

function explain(e: unknown): string {
  const err = e as { name?: string; message?: string };
  if (err?.name === "NotAllowedError") return "The passkey prompt was dismissed. Try again when you're ready.";
  if (err?.name === "InvalidStateError") return "This device already has a passkey for Claude bot.";
  return err?.message || "Something went wrong.";
}

export function SignIn() {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  const go = async () => {
    setBusy(true);
    setErr("");
    try {
      const options = await api<Parameters<typeof startAuthentication>[0]["optionsJSON"]>(
        "POST",
        "/api/auth/login/options",
        {},
        { quiet401: true },
      );
      const response = await startAuthentication({ optionsJSON: options });
      await api("POST", "/api/auth/login/verify", response, { quiet401: true });
      await enterApp();
    } catch (e) {
      setErr(explain(e));
      setBusy(false);
    }
  };

  return (
    <main class="gate">
      <div class="gate-col">
        <p class="eyebrow">Claude bot · Private</p>
        <h1 class="hero">
          Signed <em>out.</em>
        </h1>
        <p class="lede">Use the passkey on this device to open your conversations.</p>
        <button type="button" class="btn primary wide" onClick={go} disabled={busy}>
          {busy ? "Waiting for passkey" : "Sign in with passkey"}
        </button>
        {err && (
          <p class="form-err" role="alert">
            {err}
          </p>
        )}
        <p class="fine mono">No passkey on this device? Ask the server for an enrollment link.</p>
      </div>
    </main>
  );
}

export function Enroll() {
  const token = new URL(location.href).searchParams.get("token") ?? "";
  const [label, setLabel] = useState(() => (/iPhone|iPad/.test(navigator.userAgent) ? "iPhone" : ""));
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [done, setDone] = useState(false);

  const go = async (e: Event) => {
    e.preventDefault();
    setBusy(true);
    setErr("");
    try {
      const options = await api<Parameters<typeof startRegistration>[0]["optionsJSON"]>(
        "POST",
        "/api/auth/register/options",
        { token },
        { quiet401: true },
      );
      const response = await startRegistration({ optionsJSON: options });
      await api("POST", "/api/auth/register/verify", { token, label: label.trim() || undefined, response }, { quiet401: true });
      setDone(true);
      setTimeout(() => {
        history.replaceState(null, "", "/");
        void enterApp();
      }, 900);
    } catch (e2) {
      setErr(explain(e2));
      setBusy(false);
    }
  };

  return (
    <main class="gate">
      <form class="gate-col" onSubmit={go}>
        <p class="eyebrow">Claude bot · Enrollment</p>
        <h1 class="hero">
          Add this <em>device.</em>
        </h1>
        {!token ? (
          <p class="form-err" role="alert">
            This link has no token. Ask the server for a new enrollment link.
          </p>
        ) : done ? (
          <p class="lede" role="status">
            Passkey saved. Opening the app.
          </p>
        ) : (
          <>
            <p class="lede">Save a passkey on this device so it can sign in. The link works once and expires soon.</p>
            <label class="eyebrow" for="dlabel">
              Device name, optional
            </label>
            <input
              id="dlabel"
              class="field"
              value={label}
              onInput={(e) => setLabel((e.target as HTMLInputElement).value)}
              placeholder="For example, iPhone"
              maxLength={60}
              autocomplete="off"
            />
            <button type="submit" class="btn primary wide" disabled={busy}>
              {busy ? "Waiting for passkey" : "Create passkey"}
            </button>
            {err && (
              <p class="form-err" role="alert">
                {err}
              </p>
            )}
          </>
        )}
      </form>
    </main>
  );
}
