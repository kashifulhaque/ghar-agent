// Small formatting helpers. Sentence case, tabular numbers, no surprises.

export function fmtDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "";
  if (ms < 950) return `${Math.max(1, Math.round(ms))} ms`;
  const s = ms / 1000;
  if (s < 60) return `${s < 10 ? s.toFixed(1) : Math.round(s)} s`;
  const m = Math.floor(s / 60);
  return `${m} min ${String(Math.round(s - m * 60)).padStart(2, "0")} s`;
}

export function fmtCost(usd: number): string {
  if (!Number.isFinite(usd) || usd <= 0) return "$0.00";
  if (usd < 0.01) return `$${usd.toFixed(4)}`;
  return `$${usd.toFixed(2)}`;
}

export function fmtClock(unixSec: number): string {
  const d = new Date(unixSec * 1000);
  const time = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });
  const hours = (d.getTime() - Date.now()) / 3_600_000;
  if (hours > 20) {
    return `${d.toLocaleDateString([], { weekday: "short" })} ${time}`;
  }
  return time;
}

export function relTime(iso: string): string {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return "";
  const s = Math.round((Date.now() - t) / 1000);
  if (s < 45) return "just now";
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  if (s < 86400 * 7) return `${Math.round(s / 86400)} d ago`;
  return new Date(t).toLocaleDateString([], { day: "numeric", month: "short" });
}

export function pct(u: number): string {
  return `${Math.round(Math.min(1, Math.max(0, u)) * 100)}%`;
}

export function isTouchDevice(): boolean {
  return typeof matchMedia === "function" && matchMedia("(hover: none) and (pointer: coarse)").matches;
}

export function str(v: unknown): string {
  return typeof v === "string" ? v : v == null ? "" : JSON.stringify(v);
}

/** One-line summary of a tool call: command, file path, URL, or query. */
export function toolSummary(name: string, input: Record<string, unknown>): string {
  const pick = (...keys: string[]) => {
    for (const k of keys) {
      const v = input[k];
      if (typeof v === "string" && v) return v;
    }
    return "";
  };
  let s = "";
  switch (name) {
    case "Bash":
      s = pick("command");
      break;
    case "Read":
    case "Edit":
    case "MultiEdit":
    case "Write":
    case "NotebookEdit":
      s = pick("file_path", "notebook_path", "path");
      break;
    case "WebFetch":
      s = pick("url");
      break;
    case "WebSearch":
      s = pick("query");
      break;
    case "Grep":
    case "Glob":
      s = pick("pattern") + (typeof input.path === "string" ? `  in ${input.path}` : "");
      break;
    case "Task":
    case "Agent":
      s = pick("description", "prompt");
      break;
    default:
      s = pick("command", "file_path", "path", "url", "query", "pattern", "description");
      if (!s) {
        for (const v of Object.values(input)) {
          if (typeof v === "string" && v) {
            s = v;
            break;
          }
        }
      }
  }
  return s.replace(/\s+/g, " ").trim();
}
