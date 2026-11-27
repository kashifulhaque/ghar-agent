import { signal } from "@preact/signals";
import type { HomeStats } from "../../src/shared/protocol.ts";
import { api } from "./api.ts";

/** The last stats the server sent. Null until the first load succeeds. */
export const homeStats = signal<HomeStats | null>(null);
/** Set when the last load failed; the page keeps showing the previous stats under it. */
export const homeError = signal<string | null>(null);
export const homeLoading = signal(false);

let inFlight: Promise<void> | null = null;

/** Loads the homepage stats. Calls made while one is running share its result. */
export function loadHome(): Promise<void> {
  if (inFlight) return inFlight;
  homeLoading.value = true;
  inFlight = (async () => {
    try {
      homeStats.value = await api<HomeStats>("GET", "/api/home");
      homeError.value = null;
    } catch (err) {
      homeError.value = (err as Error).message;
    } finally {
      homeLoading.value = false;
      inFlight = null;
    }
  })();
  return inFlight;
}

// ---- Pure helpers, kept here so tests can import them without the store. ----

/** The greeting's first word and the accent word, by local hour. */
export function greeting(hour: number): { lead: string; accent: string } {
  if (hour >= 5 && hour < 12) return { lead: "Good", accent: "morning." };
  if (hour >= 12 && hour < 17) return { lead: "Good", accent: "afternoon." };
  if (hour >= 17 && hour < 22) return { lead: "Good", accent: "evening." };
  return { lead: "Working", accent: "late." };
}

export interface Sparkline {
  line: string; // SVG path for the stroke
  area: string; // closed SVG path for the fill under the stroke
  last: { x: number; y: number } | null;
  max: number;
}

/** Turns a series into SVG paths inside a width by height box, with `pad` pixels kept clear on every side. */
export function sparkline(values: number[], width: number, height: number, pad = 3): Sparkline {
  if (values.length === 0) return { line: "", area: "", last: null, max: 0 };
  const max = Math.max(...values, 0);
  const innerW = width - pad * 2;
  const innerH = height - pad * 2;
  const x = (i: number) => (values.length === 1 ? width / 2 : pad + (i / (values.length - 1)) * innerW);
  // A flat zero series sits on the baseline instead of dividing by zero.
  const y = (v: number) => (max === 0 ? height - pad : pad + innerH - (v / max) * innerH);
  const points = values.map((v, i) => [Number(x(i).toFixed(1)), Number(y(v).toFixed(1))] as const);
  const line = points.map(([px, py], i) => `${i === 0 ? "M" : "L"}${px} ${py}`).join(" ");
  const first = points[0]!;
  const end = points[points.length - 1]!;
  const area = `${line} L${end[0]} ${height - pad} L${first[0]} ${height - pad} Z`;
  return { line, area, last: { x: end[0], y: end[1] }, max };
}

export function fmtBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let n = bytes;
  let i = 0;
  while (n >= 1000 && i < units.length - 1) {
    n /= 1000;
    i++;
  }
  return `${n >= 100 || i === 0 ? Math.round(n) : n.toFixed(1)} ${units[i]}`;
}

/** Compact token counts: 950, 41.2K, 1.3M. */
export function fmtTokens(n: number): string {
  if (!Number.isFinite(n) || n < 0) return "0";
  if (n < 1000) return String(Math.round(n));
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}K`;
  return `${(n / 1_000_000).toFixed(n < 10_000_000 ? 1 : 0)}M`;
}

export function fmtUptime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "";
  const d = Math.floor(seconds / 86400);
  const h = Math.floor((seconds % 86400) / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  if (d > 0) return `${d} d ${h} h`;
  if (h > 0) return `${h} h ${m} min`;
  return `${Math.max(m, 0)} min`;
}

/** How long until a Unix-seconds time, for example "in 3 h 17 min". Past times read "now". */
export function untilText(unixSec: number, now = Date.now()): string {
  return durationText(unixSec * 1000 - now);
}

/** The same for an ISO 8601 time. */
export function untilIso(iso: string, now = Date.now()): string {
  const t = Date.parse(iso);
  return Number.isNaN(t) ? "" : durationText(t - now);
}

function durationText(ms: number): string {
  if (ms <= 60_000) return "now";
  const min = Math.round(ms / 60_000);
  if (min < 60) return `in ${min} min`;
  const h = Math.floor(min / 60);
  if (h < 24) return `in ${h} h ${String(min % 60).padStart(2, "0")} min`;
  const d = Math.floor(h / 24);
  return `in ${d} d ${h % 24} h`;
}

export const WINDOW_LABELS: Record<string, string> = {
  five_hour: "5 hours",
  seven_day: "7 days",
  seven_day_opus: "7 days, Opus",
  seven_day_sonnet: "7 days, Sonnet",
};

/** The windows to show for an account: the two main ones first, in a fixed order, when they have data. */
export function quotaWindows<T>(windows: Record<string, T>): { key: string; label: string; window: T }[] {
  return ["five_hour", "seven_day"]
    .filter((key) => windows[key] !== undefined)
    .map((key) => ({ key, label: WINDOW_LABELS[key]!, window: windows[key]! }));
}
