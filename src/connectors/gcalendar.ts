// Google Calendar connector.
//
// Invitations: create_event and update_event never email guests (sendUpdates is always "none")
// and don't take attendees. Inviting people is a separate sensitive tool, invite_attendees, so
// the approval card always shows who will get an invitation.
import { z } from "zod";
import { fail, formatDateTime, googleWhoAmI, lines, ok, oneLine, requestJson } from "./http.ts";
import { type ConnectorContext, type ConnectorDef, defineTool } from "./types.ts";

const API = "https://www.googleapis.com/calendar/v3";
const SERVICE = "Google Calendar";

interface EventTime {
  dateTime?: string;
  date?: string;
  timeZone?: string;
}
interface Attendee {
  email: string;
  displayName?: string;
  responseStatus?: string;
  self?: boolean;
  organizer?: boolean;
}
interface CalEvent {
  id: string;
  status?: string;
  summary?: string;
  description?: string;
  location?: string;
  start?: EventTime;
  end?: EventTime;
  attendees?: Attendee[];
  organizer?: { email?: string; self?: boolean };
  htmlLink?: string;
  hangoutLink?: string;
  recurringEventId?: string;
}

function call<T = any>(
  ctx: ConnectorContext,
  path: string,
  opts: { method?: string; body?: unknown; params?: Record<string, any> } = {},
) {
  return requestJson<T>(ctx, `${API}${path}`, { service: SERVICE, ...opts });
}

const calPath = (id: string) => `/calendars/${encodeURIComponent(id)}`;
const eventPath = (cal: string, id: string) => `${calPath(cal)}/events/${encodeURIComponent(id)}`;

/** The UTC offset of a time zone at an instant, in minutes. */
function offsetMinutes(at: Date, tz: string): number {
  const p = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(at);
  const g = (t: string) => Number(p.find((x) => x.type === t)?.value);
  const asUtc = Date.UTC(g("year"), g("month") - 1, g("day"), g("hour"), g("minute"), g("second"));
  return Math.round((asUtc - Math.floor(at.getTime() / 1000) * 1000) / 60_000);
}

/** Turns "2026-11-27T09:00:00" (no offset) into an RFC 3339 instant in the given time zone. */
export function toInstant(s: string, tz: string): string {
  if (/(Z|[+-]\d{2}:?\d{2})$/i.test(s)) return s;
  const base = /^\d{4}-\d{2}-\d{2}$/.test(s) ? `${s}T00:00:00` : s;
  const naive = new Date(`${base}Z`);
  if (Number.isNaN(naive.getTime())) return s;
  let off = offsetMinutes(naive, tz);
  off = offsetMinutes(new Date(naive.getTime() - off * 60_000), tz);
  return new Date(naive.getTime() - off * 60_000).toISOString();
}

/** Builds an event start or end: a date for all-day events, otherwise a date-time in the owner's zone. */
function eventTime(s: string, tz: string): EventTime {
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return { date: s };
  return { dateTime: s, timeZone: tz };
}

function whenText(e: CalEvent, tz: string): string {
  const s = e.start;
  const t = e.end;
  if (s?.date) {
    // An all-day event's end date is exclusive, so show the last day it covers.
    const last = t?.date ? new Date(new Date(`${t.date}T00:00:00Z`).getTime() - 86_400_000).toISOString().slice(0, 10) : s.date;
    return last > s.date ? `${s.date} to ${last} (all day)` : `${s.date} (all day)`;
  }
  const from = formatDateTime(s?.dateTime, tz);
  const to = formatDateTime(t?.dateTime, tz);
  const sameDay = from.slice(0, 10) === to.slice(0, 10);
  return `${from} to ${sameDay ? to.slice(11) : to}`;
}

function eventLine(e: CalEvent, tz: string): string {
  const guests = e.attendees?.filter((a) => !a.self).length ?? 0;
  return `${e.id} | ${whenText(e, tz)} | ${oneLine(e.summary) || "(no title)"}${e.location ? ` | at ${oneLine(e.location)}` : ""}${guests ? ` | ${guests} guest${guests === 1 ? "" : "s"}` : ""}${e.status === "cancelled" ? " | CANCELLED" : ""}`;
}

function eventDetail(e: CalEvent, tz: string): string {
  const me = e.attendees?.find((a) => a.self);
  return lines(
    `Event ${e.id}: ${oneLine(e.summary) || "(no title)"}`,
    `When: ${whenText(e, tz)} (${tz})`,
    e.location && `Where: ${oneLine(e.location)}`,
    e.organizer?.email && `Organizer: ${e.organizer.email}${e.organizer.self ? " (you)" : ""}`,
    e.attendees?.length &&
      `Guests: ${e.attendees.map((a) => `${a.displayName ? `${a.displayName} ` : ""}<${a.email}> ${a.responseStatus ?? ""}`.trim()).join("; ")}`,
    me && `Your response: ${me.responseStatus}`,
    e.hangoutLink && `Meet: ${e.hangoutLink}`,
    e.recurringEventId && `Part of recurring series ${e.recurringEventId}`,
    e.htmlLink && `Link: ${e.htmlLink}`,
    e.description && `\n${e.description.slice(0, 4000)}`,
  );
}

const calendarId = z.string().default("primary").describe('Calendar ID. "primary" is the owner\'s main calendar.');
const rfc = "RFC 3339, for example 2026-11-27T09:00:00+05:30. Without an offset it's read in the owner's time zone.";
const startEnd = {
  start: z.string().describe(`Start. ${rfc} Use YYYY-MM-DD for an all-day event.`),
  end: z.string().describe("End, in the same format as start. For all-day events it's the day after the last day."),
};

export const gcalendar: ConnectorDef = {
  id: "gcalendar",
  name: "Google Calendar",
  description: "View, create, and change calendar events.",
  provider: "google",
  scopes: ["openid", "email", "https://www.googleapis.com/auth/calendar"],
  whoAmI: googleWhoAmI,
  tools: [
    defineTool({
      name: "list_calendars",
      description: "List the calendars the owner can see, with their IDs and access roles.",
      risk: "read",
      schema: {},
      async handler(_a, ctx) {
        const j = await call<{ items?: any[] }>(ctx, "/users/me/calendarList");
        return ok(
          (j.items ?? [])
            .map((c) => `${c.id} | ${oneLine(c.summaryOverride || c.summary)} | ${c.accessRole}${c.primary ? " | primary" : ""}`)
            .join("\n") || "No calendars.",
        );
      },
    }),
    defineTool({
      name: "list_events",
      description:
        "List events in a time range, soonest first, with recurring events expanded. Defaults to the next 7 days on the primary calendar. Times are shown in the owner's time zone. Returns event IDs for get_event, update_event, and delete_event.",
      risk: "read",
      schema: {
        calendar_id: calendarId,
        time_min: z.string().optional().describe(`Range start. ${rfc} Default: now.`),
        time_max: z.string().optional().describe("Range end, same format. Default: 7 days after time_min."),
        query: z.string().optional().describe("Free-text filter on title, description, location, and guests."),
        max_results: z.number().int().min(1).max(100).default(25),
      },
      async handler(a, ctx) {
        const min = a.time_min ? toInstant(a.time_min, ctx.timeZone) : new Date().toISOString();
        const max = a.time_max
          ? toInstant(a.time_max, ctx.timeZone)
          : new Date(new Date(min).getTime() + 7 * 86_400_000).toISOString();
        const j = await call<{ items?: CalEvent[] }>(ctx, `${calPath(a.calendar_id)}/events`, {
          params: {
            timeMin: min,
            timeMax: max,
            q: a.query,
            singleEvents: true,
            orderBy: "startTime",
            maxResults: a.max_results,
            timeZone: ctx.timeZone,
          },
        });
        const items = j.items ?? [];
        return ok(
          items.length
            ? `${items.length} event(s), times in ${ctx.timeZone}:\n${items.map((e) => eventLine(e, ctx.timeZone)).join("\n")}`
            : "No events in that range.",
        );
      },
    }),
    defineTool({
      name: "get_event",
      description: "Get one event's details: time, location, guests and their responses, video link, and description.",
      risk: "read",
      schema: { event_id: z.string(), calendar_id: calendarId },
      async handler(a, ctx) {
        return ok(eventDetail(await call<CalEvent>(ctx, eventPath(a.calendar_id, a.event_id)), ctx.timeZone));
      },
    }),
    defineTool({
      name: "find_free_busy",
      description:
        "Show when calendars are busy in a time range, to find a free slot. Returns the busy intervals per calendar, in the owner's time zone. Works for other people's calendars only if they share free/busy with the owner.",
      risk: "read",
      schema: {
        time_min: z.string().describe(`Range start. ${rfc}`),
        time_max: z.string().describe("Range end, same format."),
        calendar_ids: z.array(z.string()).default(["primary"]).describe("Calendar IDs or email addresses."),
      },
      async handler(a, ctx) {
        const j = await call<{ calendars?: Record<string, { busy?: { start: string; end: string }[]; errors?: any[] }> }>(
          ctx,
          "/freeBusy",
          {
            method: "POST",
            body: {
              timeMin: toInstant(a.time_min, ctx.timeZone),
              timeMax: toInstant(a.time_max, ctx.timeZone),
              timeZone: ctx.timeZone,
              items: a.calendar_ids.map((id) => ({ id })),
            },
          },
        );
        const out = Object.entries(j.calendars ?? {}).map(([id, c]) => {
          if (c.errors?.length) return `${id}: can't read (${c.errors[0]?.reason ?? "error"})`;
          const busy = (c.busy ?? []).map(
            (b) => `  busy ${formatDateTime(b.start, ctx.timeZone)} to ${formatDateTime(b.end, ctx.timeZone)}`,
          );
          return [`${id}: ${busy.length ? `${busy.length} busy block(s)` : "free the whole time"}`, ...busy].join("\n");
        });
        return ok(`Times in ${ctx.timeZone}.\n${out.join("\n")}`);
      },
    }),
    defineTool({
      name: "create_event",
      description:
        "Create an event on a calendar. It doesn't email or add any guests: to invite people, create the event and then call invite_attendees, which the owner approves separately. Add add_meet_link for a Google Meet link.",
      risk: "write",
      schema: {
        calendar_id: calendarId,
        title: z.string(),
        ...startEnd,
        description: z.string().optional(),
        location: z.string().optional(),
        add_meet_link: z.boolean().default(false),
      },
      title: (a) => `Create event "${a.title}" ${a.start} to ${a.end}`,
      async handler(a, ctx) {
        const body: Record<string, unknown> = {
          summary: a.title,
          description: a.description,
          location: a.location,
          start: eventTime(a.start, ctx.timeZone),
          end: eventTime(a.end, ctx.timeZone),
        };
        if (a.add_meet_link) {
          body.conferenceData = {
            createRequest: { requestId: crypto.randomUUID(), conferenceSolutionKey: { type: "hangoutsMeet" } },
          };
        }
        const e = await call<CalEvent>(ctx, `${calPath(a.calendar_id)}/events`, {
          method: "POST",
          body,
          params: { sendUpdates: "none", conferenceDataVersion: a.add_meet_link ? 1 : 0 },
        });
        return ok(`Created.\n${eventDetail(e, ctx.timeZone)}`);
      },
    }),
    defineTool({
      name: "update_event",
      description:
        "Change an event's title, time, location, or description. Only the fields you pass change. It never emails guests; to notify new people use invite_attendees.",
      risk: "write",
      schema: {
        event_id: z.string(),
        calendar_id: calendarId,
        title: z.string().optional(),
        start: startEnd.start.optional(),
        end: startEnd.end.optional(),
        description: z.string().optional(),
        location: z.string().optional(),
      },
      title: (a) => `Update event ${a.event_id}${a.title ? ` to "${a.title}"` : ""}${a.start ? ` starting ${a.start}` : ""}`,
      async handler(a, ctx) {
        const body: Record<string, unknown> = {};
        if (a.title !== undefined) body.summary = a.title;
        if (a.description !== undefined) body.description = a.description;
        if (a.location !== undefined) body.location = a.location;
        if (a.start) body.start = eventTime(a.start, ctx.timeZone);
        if (a.end) body.end = eventTime(a.end, ctx.timeZone);
        if (Object.keys(body).length === 0) return fail("Pass at least one field to change.");
        const e = await call<CalEvent>(ctx, eventPath(a.calendar_id, a.event_id), {
          method: "PATCH",
          body,
          params: { sendUpdates: "none" },
        });
        return ok(`Updated.\n${eventDetail(e, ctx.timeZone)}`);
      },
    }),
    defineTool({
      name: "invite_attendees",
      description:
        "Add guests to an existing event and email them an invitation. The owner approves each call. Existing guests stay.",
      risk: "sensitive",
      schema: {
        event_id: z.string(),
        calendar_id: calendarId,
        emails: z.array(z.string()).min(1).describe("Email addresses to invite."),
        event_title: z.string().optional().describe("The event's title, shown on the approval card."),
      },
      title: (a) => `Invite ${a.emails.join(", ")} to ${a.event_title ? `"${a.event_title}"` : `event ${a.event_id}`}`,
      async handler(a, ctx) {
        const cur = await call<CalEvent>(ctx, eventPath(a.calendar_id, a.event_id));
        const have = new Set((cur.attendees ?? []).map((x) => x.email.toLowerCase()));
        const added = a.emails.filter((m) => !have.has(m.toLowerCase()));
        if (added.length === 0) return ok("Everyone is already a guest. Nothing sent.");
        const e = await call<CalEvent>(ctx, eventPath(a.calendar_id, a.event_id), {
          method: "PATCH",
          body: { attendees: [...(cur.attendees ?? []).map(({ email }) => ({ email })), ...added.map((email) => ({ email }))] },
          params: { sendUpdates: "all" },
        });
        return ok(`Invited ${added.join(", ")}.\n${eventDetail(e, ctx.timeZone)}`);
      },
    }),
    defineTool({
      name: "delete_event",
      description:
        "Delete an event. Guests are not notified unless notify_attendees is true. The owner approves each call.",
      risk: "sensitive",
      schema: {
        event_id: z.string(),
        calendar_id: calendarId,
        event_title: z.string().optional().describe("The event's title, shown on the approval card."),
        notify_attendees: z.boolean().default(false).describe("Email guests about the cancellation."),
      },
      title: (a) =>
        `Delete ${a.event_title ? `"${a.event_title}"` : `event ${a.event_id}`}${a.notify_attendees ? " and notify guests" : ""}`,
      async handler(a, ctx) {
        await call(ctx, eventPath(a.calendar_id, a.event_id), {
          method: "DELETE",
          params: { sendUpdates: a.notify_attendees ? "all" : "none" },
        });
        return ok(`Deleted event ${a.event_id}.`);
      },
    }),
    defineTool({
      name: "respond_to_event",
      description: "Set the owner's own response to an invitation: accepted, declined, or tentative. Doesn't email the organizer.",
      risk: "write",
      schema: {
        event_id: z.string(),
        calendar_id: calendarId,
        response: z.enum(["accepted", "declined", "tentative"]),
        event_title: z.string().optional().describe("The event's title, shown on the approval card."),
      },
      title: (a) => `Respond "${a.response}" to ${a.event_title ? `"${a.event_title}"` : `event ${a.event_id}`}`,
      async handler(a, ctx) {
        const cur = await call<CalEvent>(ctx, eventPath(a.calendar_id, a.event_id));
        const attendees = cur.attendees ?? [];
        const me = attendees.find((x) => x.self);
        if (!me) return fail("The owner isn't a guest on this event, so there's no response to set.");
        me.responseStatus = a.response;
        await call(ctx, eventPath(a.calendar_id, a.event_id), {
          method: "PATCH",
          body: { attendees },
          params: { sendUpdates: "none" },
        });
        return ok(`Responded "${a.response}" to ${oneLine(cur.summary) || a.event_id}.`);
      },
    }),
  ],
};
