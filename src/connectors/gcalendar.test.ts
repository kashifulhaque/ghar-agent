import { describe, expect, test } from "bun:test";
import { gcalendar, toInstant } from "./gcalendar.ts";
import type { ConnectorContext } from "./types.ts";

interface Req {
  method: string;
  url: URL;
  body: any;
}
function fake(handler: (r: Req) => unknown) {
  const calls: Req[] = [];
  const ctx: ConnectorContext = {
    accessToken: async () => "tok",
    timeZone: "Asia/Kolkata",
    accountLabel: null,
    fetch: (async (input: any, init: any = {}) => {
      const req: Req = { method: init.method ?? "GET", url: new URL(String(input)), body: init.body ? JSON.parse(init.body) : undefined };
      calls.push(req);
      const out = handler(req);
      return out === null ? new Response(null, { status: 204 }) : new Response(JSON.stringify(out), { status: 200 });
    }) as unknown as typeof fetch,
  };
  return { ctx, calls };
}
const tool = (name: string) => {
  const t = gcalendar.tools.find((x) => x.name === name);
  if (!t) throw new Error(name);
  return t;
};

describe("gcalendar", () => {
  test("toInstant reads a naive time in the given zone", () => {
    expect(toInstant("2026-11-27T09:00:00", "Asia/Kolkata")).toBe("2026-11-27T03:30:00.000Z");
    expect(toInstant("2026-11-27T09:00:00+01:00", "Asia/Kolkata")).toBe("2026-11-27T09:00:00+01:00");
    expect(toInstant("2026-07-01T09:00:00", "America/New_York")).toBe("2026-07-01T13:00:00.000Z");
  });

  test("list_events queries the range and shows times in the owner's zone", async () => {
    const { ctx, calls } = fake(() => ({
      items: [
        { id: "e1", summary: "Standup", start: { dateTime: "2026-11-27T04:00:00Z" }, end: { dateTime: "2026-11-27T04:30:00Z" }, attendees: [{ email: "a@b.com" }] },
        { id: "e2", summary: "Holiday", start: { date: "2026-11-28" }, end: { date: "2026-11-29" } },
      ],
    }));
    const res = await tool("list_events").handler({ calendar_id: "primary", time_min: "2026-11-27T00:00:00", query: "x", max_results: 10 }, ctx);
    const u = calls[0]?.url;
    expect(u?.pathname).toBe("/calendar/v3/calendars/primary/events");
    expect(u?.searchParams.get("timeMin")).toBe("2026-11-26T18:30:00.000Z");
    expect(u?.searchParams.get("singleEvents")).toBe("true");
    expect(u?.searchParams.get("q")).toBe("x");
    expect(res.text).toContain("e1 | 2026-11-27 09:30 to 10:00 | Standup | 1 guest");
    expect(res.text).toContain("e2 | 2026-11-28 (all day) | Holiday");
  });

  test("create_event never notifies and sends no attendees", async () => {
    const { ctx, calls } = fake(() => ({ id: "n1", summary: "Dentist", start: { dateTime: "2026-12-01T10:00:00+05:30" }, end: { dateTime: "2026-12-01T11:00:00+05:30" } }));
    const res = await tool("create_event").handler(
      { calendar_id: "primary", title: "Dentist", start: "2026-12-01T10:00:00+05:30", end: "2026-12-01T11:00:00+05:30", add_meet_link: false },
      ctx,
    );
    expect(calls[0]?.method).toBe("POST");
    expect(calls[0]?.url.searchParams.get("sendUpdates")).toBe("none");
    expect(calls[0]?.body.summary).toBe("Dentist");
    expect(calls[0]?.body.attendees).toBeUndefined();
    expect(calls[0]?.body.start.timeZone).toBe("Asia/Kolkata");
    expect(res.text).toContain("Created.");
  });

  test("invite_attendees merges guests and sends updates", async () => {
    const { ctx, calls } = fake((r) =>
      r.method === "GET" ? { id: "e1", summary: "Sync", attendees: [{ email: "old@x.com" }] } : { id: "e1", summary: "Sync", attendees: [] },
    );
    const res = await tool("invite_attendees").handler({ event_id: "e1", calendar_id: "primary", emails: ["old@x.com", "new@x.com"] }, ctx);
    const patch = calls[1];
    expect(patch?.method).toBe("PATCH");
    expect(patch?.url.searchParams.get("sendUpdates")).toBe("all");
    expect(patch?.body.attendees).toEqual([{ email: "old@x.com" }, { email: "new@x.com" }]);
    expect(res.text).toContain("Invited new@x.com");
  });

  test("delete_event does not notify by default", async () => {
    const { ctx, calls } = fake(() => null);
    await tool("delete_event").handler({ event_id: "e1", calendar_id: "primary", notify_attendees: false }, ctx);
    expect(calls[0]?.method).toBe("DELETE");
    expect(calls[0]?.url.searchParams.get("sendUpdates")).toBe("none");
  });

  test("risks and titles", () => {
    const risk = Object.fromEntries(gcalendar.tools.map((t) => [t.name, t.risk]));
    expect(risk).toMatchObject({ create_event: "write", update_event: "write", respond_to_event: "write", invite_attendees: "sensitive", delete_event: "sensitive", list_events: "read" });
    expect(tool("invite_attendees").title?.({ event_id: "e1", emails: ["a@b.com"], event_title: "Sync" })).toBe('Invite a@b.com to "Sync"');
    expect(tool("create_event").title?.({ title: "Dentist", start: "2026-12-01T10:00:00", end: "2026-12-01T11:00:00" })).toContain("Dentist");
  });
});
