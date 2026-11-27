import { signal } from "@preact/signals";
import type { ComputerPower, ComputerState } from "../../src/shared/protocol.ts";

/** The Computer page is open (and no conversation, bot, or other page is). */
export const computerView = signal(false);
/** The last state the server sent. Null until the first answer, or when the server has no computer. */
export const computerState = signal<ComputerState | null>(null);
/** A power request is in flight. */
export const computerBusy = signal(false);

export const computerEnabled = (): boolean => computerState.value?.enabled === true;

export const POWER_LABEL: Record<ComputerPower, string> = {
  off: "Off",
  starting: "Starting",
  on: "On",
  saving: "Saving",
  error: "Error",
};

/** The same tone classes the rest of the UI uses for `.stat`. */
export const POWER_TONE: Record<ComputerPower, string> = {
  off: "stopped",
  starting: "waiting",
  on: "live",
  saving: "waiting",
  error: "error",
};

/** True while the computer changes state and the buttons should wait. */
export const isTransition = (p: ComputerPower): boolean => p === "starting" || p === "saving";

/** "5 GiB", "512 MiB". */
export function fmtMemory(mib: number): string {
  return mib >= 1024 ? `${+(mib / 1024).toFixed(1)} GiB` : `${mib} MiB`;
}

/** "Strip the .service suffix": "llama-router.service" becomes "llama-router". */
export const serviceName = (unit: string): string => unit.replace(/\.service$/, "");

/** What the auto-off time means right now, such as "in 41 min", or "" when there is none. */
export function autoOffIn(iso: string | null, now: number): string {
  if (!iso) return "";
  const ms = Date.parse(iso) - now;
  if (Number.isNaN(ms)) return "";
  if (ms <= 0) return "any moment";
  const min = Math.round(ms / 60_000);
  if (min < 1) return "in under a minute";
  if (min < 60) return `in ${min} min`;
  const h = Math.floor(min / 60);
  return `in ${h} h ${min - h * 60} min`;
}

/** The text of the confirm dialog for power on. */
export function powerOnPrompt(s: ComputerState): string {
  const names = (s.suspendedServices.length ? s.suspendedServices : s.suspendUnits ?? []).map(serviceName);
  const stops = names.length
    ? `This stops ${names.join(" and ")} on the server until you turn the computer off.`
    : "It may stop memory-heavy services on the server, such as the local model router, until you turn it off.";
  return `Turn on the computer? ${stops} ${s.hasSavedState ? "Your open windows come back." : "It boots fresh."}`;
}

// ---- Tool cards (mcp__computer__*) ----

export interface ComputerToolInfo {
  action: string; // the tool name or the computer action, for example "left_click"
  label: string; // "Clicked at (640, 400)"
  icon: string;
}

const pt = (v: unknown): string => (Array.isArray(v) && v.length >= 2 ? `(${v[0]}, ${v[1]})` : "");
const clip = (s: string, n = 60): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** Parses `mcp__computer__<tool>` calls into a short sentence. Null for any other tool. */
export function parseComputerTool(name: string, input: Record<string, unknown>): ComputerToolInfo | null {
  const m = /^mcp__computer__(.+)$/.exec(name);
  if (!m) return null;
  const tool = m[1]!;
  const str = (k: string) => (typeof input[k] === "string" ? (input[k] as string) : "");
  const at = pt(input.coordinate);
  const mk = (label: string, icon = "monitor"): ComputerToolInfo => ({ action: tool, label, icon });
  if (tool === "power") return input.on === false ? mk("Turned the computer off", "power") : mk("Turned the computer on", "power");
  if (tool === "status") return mk("Checked the computer", "monitor");
  if (tool === "shell") {
    const c = str("command");
    return mk(c ? `Ran \`${clip(c)}\`` : "Ran a command", "terminal");
  }
  if (tool === "computer") {
    const a = str("action");
    const tail = at ? ` at ${at}` : "";
    switch (a) {
      case "screenshot":
        return { action: a, label: "Took a screenshot", icon: "image" };
      case "left_click":
        return { action: a, label: `Clicked${tail}`, icon: "pointer" };
      case "right_click":
        return { action: a, label: `Right-clicked${tail}`, icon: "pointer" };
      case "middle_click":
        return { action: a, label: `Middle-clicked${tail}`, icon: "pointer" };
      case "double_click":
        return { action: a, label: `Double-clicked${tail}`, icon: "pointer" };
      case "mouse_move":
        return { action: a, label: `Moved the pointer${tail}`, icon: "pointer" };
      case "left_click_drag":
        return { action: a, label: `Dragged from ${pt(input.start_coordinate) || "here"} to ${at || "there"}`, icon: "pointer" };
      case "scroll": {
        const dir = str("scroll_direction");
        return { action: a, label: `Scrolled${dir ? ` ${dir}` : ""}${tail}`, icon: "pointer" };
      }
      case "type":
        return { action: a, label: `Typed “${clip(str("text"), 50)}”`, icon: "keyboard" };
      case "key":
        return { action: a, label: `Pressed ${str("text") || "a key"}`, icon: "keyboard" };
      case "wait": {
        const d = Number(input.duration);
        return { action: a, label: Number.isFinite(d) ? `Waited ${d} s` : "Waited", icon: "monitor" };
      }
      default:
        return mk(a ? `Computer: ${a.replace(/_/g, " ")}` : "Used the computer");
    }
  }
  return mk(tool.replace(/_/g, " "));
}

/**
 * Finds screenshots in a tool result. protocol.ts types a result as text only, so this reads the
 * shapes the server could use without a protocol change: an optional `images` array on the event
 * (data URLs, URLs, or `{ mediaType, data }` blocks with base64 data), plus `data:image/...` URLs and
 * `/api/uploads/<id>` paths that appear in the text.
 */
export function resultImages(ev: { content: string } & Record<string, unknown>): string[] {
  const out: string[] = [];
  const add = (u: string) => {
    if (!out.includes(u)) out.push(u);
  };
  const imgs = ev.images ?? ev.image;
  for (const x of Array.isArray(imgs) ? imgs : imgs ? [imgs] : []) {
    if (typeof x === "string") add(x.startsWith("data:") || x.startsWith("/") || x.startsWith("http") ? x : `data:image/png;base64,${x}`);
    else if (x && typeof x === "object") {
      const b = x as { mediaType?: string; media_type?: string; data?: string; url?: string };
      if (b.url) add(b.url);
      else if (b.data) add(`data:${b.mediaType ?? b.media_type ?? "image/png"};base64,${b.data}`);
    }
  }
  for (const m of ev.content.matchAll(/data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/=]+/g)) add(m[0]);
  for (const m of ev.content.matchAll(/\/api\/uploads\/[A-Za-z0-9_-]+/g)) add(m[0]);
  return out;
}
