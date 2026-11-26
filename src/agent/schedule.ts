import type { Schedule } from "../shared/protocol.ts";

/** The shortest interval a routine may use, so a routine can't drain the quota by running constantly. */
export const MIN_INTERVAL_MINUTES = 15;

const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

/** Returns an error message for a schedule that can't run, or null when it is valid. */
export function scheduleError(s: Schedule, now = new Date()): string | null {
  switch (s.kind) {
    case "interval":
      if (!Number.isInteger(s.minutes) || s.minutes < MIN_INTERVAL_MINUTES) {
        return `An interval must be a whole number of at least ${MIN_INTERVAL_MINUTES} minutes.`;
      }
      if (s.minutes > 60 * 24 * 31) return "An interval can't be longer than 31 days.";
      return null;
    case "daily":
      if (!TIME_RE.test(s.time)) return 'The time must look like "07:30" (24-hour).';
      if (s.days && (s.days.length === 0 || s.days.some((d) => !Number.isInteger(d) || d < 0 || d > 6))) {
        return "Days must be numbers from 0 (Sunday) to 6 (Saturday).";
      }
      return null;
    case "once": {
      const t = Date.parse(s.at);
      if (Number.isNaN(t)) return "The time isn't a valid date.";
      if (t <= now.getTime()) return "The time is in the past.";
      return null;
    }
  }
}

/** Wall-clock parts of an instant in a time zone. */
function zonedParts(t: number, timeZone: string) {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    weekday: "short",
  });
  const p: Record<string, string> = {};
  for (const part of fmt.formatToParts(new Date(t))) p[part.type] = part.value;
  const weekdays = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  return {
    year: Number(p.year),
    month: Number(p.month),
    day: Number(p.day),
    hour: Number(p.hour),
    minute: Number(p.minute),
    second: Number(p.second),
    weekday: weekdays.indexOf(p.weekday ?? "Sun"),
  };
}

/** Milliseconds the zone is ahead of UTC at instant t. */
function offsetAt(t: number, timeZone: string): number {
  const p = zonedParts(t, timeZone);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(t / 1000) * 1000;
}

/** The UTC instant of a wall-clock time in a zone. A time skipped by a DST change moves forward. */
export function zonedToUtc(y: number, m: number, d: number, hh: number, mm: number, timeZone: string): number {
  const guess = Date.UTC(y, m - 1, d, hh, mm);
  let t = guess - offsetAt(guess, timeZone);
  // Recheck once: the offset at the result can differ from the offset at the guess near a DST change.
  const second = guess - offsetAt(t, timeZone);
  if (second !== t) t = Math.max(t, second);
  return t;
}

/**
 * The first run strictly after `after`, or null when the schedule has no further run.
 * Daily times use the given time zone.
 */
export function nextRun(s: Schedule, after: Date, timeZone: string): Date | null {
  const from = after.getTime();
  switch (s.kind) {
    case "interval":
      return new Date(from + s.minutes * 60_000);
    case "once": {
      const t = Date.parse(s.at);
      return t > from ? new Date(t) : null;
    }
    case "daily": {
      const match = TIME_RE.exec(s.time);
      if (!match) return null;
      const hh = Number(match[1]);
      const mm = Number(match[2]);
      const days = s.days && s.days.length > 0 ? new Set(s.days) : null;
      // Walk forward a day at a time from the local date of `after`. Noon avoids DST edges.
      const start = zonedParts(from, timeZone);
      for (let i = 0; i < 9; i++) {
        const noon = Date.UTC(start.year, start.month - 1, start.day + i, 12);
        const local = zonedParts(noon - offsetAt(noon, timeZone), timeZone);
        if (days && !days.has(local.weekday)) continue;
        const t = zonedToUtc(local.year, local.month, local.day, hh, mm, timeZone);
        if (t > from) return new Date(t);
      }
      return null;
    }
  }
}

const DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/** A short description, for example "Every 2 h" or "Weekdays at 07:30". */
export function describeSchedule(s: Schedule): string {
  switch (s.kind) {
    case "interval":
      return s.minutes % 60 === 0 ? `Every ${s.minutes / 60} h` : `Every ${s.minutes} min`;
    case "once":
      return `Once, ${s.at}`;
    case "daily": {
      const d = s.days && s.days.length > 0 && s.days.length < 7 ? [...s.days].sort() : null;
      if (!d) return `Daily at ${s.time}`;
      if (d.join() === "1,2,3,4,5") return `Weekdays at ${s.time}`;
      if (d.join() === "0,6") return `Weekends at ${s.time}`;
      return `${d.map((x) => DAY_NAMES[x]).join(", ")} at ${s.time}`;
    }
  }
}
